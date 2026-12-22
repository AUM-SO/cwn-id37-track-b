#!/usr/bin/env python3
"""VoiceOfCustomer · B13 · quality run on the hidden evaluation set (track B), run ON the rented machine in phase eval.

    echo eval > ~/hw/PHASE
    ai/serve/cluster.sh start c3                       # every replica serves "base" and "voc" (base + adapter)
    python3 ai/eval/run_eval.py --model base           # -> results/quality/baseline_predictions.jsonl
    python3 ai/eval/run_eval.py --model trained        # -> results/quality/predictions.jsonl
    python3 ai/eval/score.py                           # format check (K7 / K9) of both files

Rules (homework README "การวัดคุณภาพบนชุดวัดผลลับ", problem 02 sections 4 and 6):
  * every item of hidden_eval/manifest.csv (text <id>.txt, UTF-8, 3-500 characters) goes to NGINX
    http://127.0.0.1:8080/v1/chat/completions (never an upstream directly) in ORDER = sorted(ids,
    key=sha256(f"{NONCE}:{id}")) · 1 request per item · 4 requests at a time · no retry
  * request body = ai/common/prompt.build_request(text, model) (system prompt, temperature 0, max_tokens 16,
    logprobs + top_logprobs 1, stream false) - the same prompt for both runs:
        --model base    -> request model "base" (no adapter) -> baseline_predictions.jsonl, line model "baseline"
        --model trained -> request model "voc"  (adapter)    -> predictions.jsonl,          line model "trained"
  * raw = {text, logprobs (only the tokens of the "label" value), completion_tokens} and
    answer = {label, conf_pct} come from ai/common/answer.py (conf_pct = floor(exp(sum logprob) * 100))
  * an item that fails (HTTP not 200 · over 60 s · cannot connect · reply not parseable) gets "error" and
    "answer": null. It is NOT sent again and NOT dropped: it counts as a wrong answer.
  * request_id / x_upstream = the X-Request-Id / X-Upstream headers NGINX sent back, as received (never made up)
Line (README "schema ของ predictions.jsonl"):
    tag, id, model, request_id, x_upstream, t_send, t_recv, status, raw, answer, error
Lines are written in ORDER while the run goes (README: results are written to ~/hw/results/ during the run, and
the Live Training Dashboard panel 4 reads them). The output file is created once: when it already exists the
script stops (sending again would break "no retry"); --overwrite is only for a rehearsal that never touched the
real hidden set. Progress and the count per upstream are printed to stderr; the final summary is one JSON line on
stdout.

The API key (Bearer) comes from $AI_API_KEY / $API_KEY or /root/.hw-secrets/ai_key.env; it is never printed.
Standard library only.
"""
from __future__ import annotations

import argparse
import http.client
import json
import os
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
AI_DIR = HERE.parent
for p in (AI_DIR, AI_DIR / "loadgen"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))
from common.answer import answer_from_completion  # noqa: E402
from common.nonce import NONCE as DEFAULT_NONCE  # noqa: E402
from common.prompt import MAX_TEXT, build_request  # noqa: E402
from loadgen import (DEFAULT_URL, TIMEOUT_S, Target, check_phase, hw_home, iso_ms, load_items,  # noqa: E402
                     now_ms, preflight, read_api_key, resolve_tag, results_dir)

CONCURRENCY = 4
MIN_TEXT = 3
UPSTREAM_PORTS = (8001, 8002)               # vLLM GPU 0 / GPU 1: never called directly
API_MODEL = {"baseline": "base", "trained": "voc"}            # line "model" -> request "model"
OUT_NAME = {"baseline": "baseline_predictions.jsonl", "trained": "predictions.jsonl"}
MODEL_ALIAS = {"base": "baseline", "baseline": "baseline", "trained": "trained", "voc": "trained"}
PROGRESS_EVERY = 25


def empty_raw() -> dict:
    return {"text": None, "logprobs": [], "completion_tokens": None}


def make_record(tag: str, item_id: str, model: str, *, status: int, request_id: str | None,
                x_upstream: str | None, t_send_ms: int, t_recv_ms: int, body: bytes | None,
                error: str | None) -> dict:
    """one predictions.jsonl line. body = the reply bytes of an HTTP 200 inside the time limit, else None with
    `error` set. Pure function (no network): unit-tested in test_eval.py."""
    raw, answer = empty_raw(), None
    if error is None:
        parsed = answer_from_completion(body if body is not None else b"")
        raw, answer = parsed["raw"], parsed["answer"]
        if answer is None:
            if raw["text"] is None:
                error = "reply not parseable: no choices[0].message.content"
            elif not raw["logprobs"]:
                error = "reply not parseable: no JSON label or no logprobs for the label value"
            else:
                error = "reply not parseable"
    return {"tag": tag, "id": item_id, "model": model, "request_id": request_id or None,
            "x_upstream": x_upstream or None, "t_send": iso_ms(t_send_ms), "t_recv": iso_ms(t_recv_ms),
            "status": int(status), "raw": raw, "answer": answer if error is None else None, "error": error}


def request_bytes(text: str, model: str) -> bytes:
    """the system's non-streaming request (ai/common/prompt.py) for this run"""
    return json.dumps(build_request(text, API_MODEL[model]), ensure_ascii=False,
                      separators=(",", ":")).encode("utf-8")


def ask(target: Target, item, tag: str, model: str) -> dict:
    """one request on a fresh connection, no retry; 60 s counted to the end of the reply body"""
    body_out = request_bytes(item.text, model)
    status, rid, ups, err, body = 0, None, None, None, None
    t_recv = None
    t_send = now_ms()
    deadline = time.monotonic() + target.timeout_s
    conn = target.connect()
    try:
        conn.request("POST", target.path, body=body_out, headers={
            "Authorization": target.auth, "Content-Type": "application/json", "Accept": "application/json",
            "Content-Length": str(len(body_out))})
        resp = conn.getresponse()
        rid, ups = resp.getheader("X-Request-Id"), resp.getheader("X-Upstream")
        status = resp.status
        if conn.sock is not None:
            conn.sock.settimeout(max(0.001, deadline - time.monotonic()))
        data = resp.read()
        t_recv = now_ms()
        if time.monotonic() > deadline:
            status, err = 0, f"timeout: no complete answer within {target.timeout_s:g} s"
        elif status != 200:
            err = f"HTTP {status}: {data[:200].decode('utf-8', 'replace').strip()}"[:300]
        else:
            body = data
    except TimeoutError:
        status, err = 0, f"timeout: no complete answer within {target.timeout_s:g} s"
    except (OSError, http.client.HTTPException) as exc:
        status, err = 0, f"connection: {type(exc).__name__}: {exc}"[:300]
    finally:
        conn.close()
    return make_record(tag, item.id, model, status=status, request_id=rid, x_upstream=ups, t_send_ms=t_send,
                       t_recv_ms=t_recv if t_recv is not None else now_ms(), body=body, error=err)


def last_upstream(x_upstream: str | None) -> str:
    return (x_upstream or "-").split(",")[-1].strip() or "-"


def run_items(items: list, ask_one, out_f, concurrency: int = CONCURRENCY, log=None) -> dict:
    """send every item once (`ask_one(item) -> record`), `concurrency` at a time, taken strictly in list order
    (= ORDER); each line is written as soon as every earlier line is written. Returns counters."""
    results: dict[int, dict] = {}
    lock = threading.Lock()
    st = {"written": 0, "answered": 0, "errors": 0, "per_upstream": {}}
    total = len(items)

    def done(k: int, rec: dict) -> None:
        with lock:
            results[k] = rec
            st["answered"] += 1
            st["errors"] += rec["error"] is not None
            u = last_upstream(rec["x_upstream"])
            st["per_upstream"][u] = st["per_upstream"].get(u, 0) + 1
            while st["written"] in results:
                out_f.write(json.dumps(results.pop(st["written"]), ensure_ascii=False, separators=(",", ":")) + "\n")
                st["written"] += 1
            out_f.flush()
            if log and (st["answered"] % PROGRESS_EVERY == 0 or st["answered"] == total):
                log(f"{st['answered']}/{total} errors={st['errors']} "
                    f"per_upstream={json.dumps(dict(sorted(st['per_upstream'].items())))}")

    def job(k: int, item) -> None:
        try:
            rec = ask_one(item)
        except Exception as exc:                  # never lose a line because of a client bug
            t = now_ms()
            rec = make_record("", item.id, "", status=0, request_id=None, x_upstream=None, t_send_ms=t,
                              t_recv_ms=t, body=None, error=f"client: {type(exc).__name__}: {exc}"[:300])
            rec.update(getattr(ask_one, "fixed", {}))
        done(k, rec)

    with ThreadPoolExecutor(max_workers=concurrency) as pool:
        futs = [pool.submit(job, k, item) for k, item in enumerate(items)]
        for f in futs:
            f.result()
    st["per_upstream"] = dict(sorted(st["per_upstream"].items()))
    return st


def check_url(url: str) -> None:
    u = urlsplit(url)
    if u.port in UPSTREAM_PORTS:
        sys.exit(f"ERROR: {url} is an upstream (port {u.port}): every request must go through NGINX :8080")
    if url != DEFAULT_URL:
        print(f"WARNING: url {url} is not {DEFAULT_URL}: rehearsal only, not a graded run", file=sys.stderr)


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description="VoiceOfCustomer: hidden evaluation set through NGINX "
                                             "(4 at a time, ORDER, no retry)")
    ap.add_argument("--model", required=True, choices=sorted(MODEL_ALIAS),
                    help="base (= baseline, request model 'base') or trained (request model 'voc')")
    ap.add_argument("--nonce", default=os.environ.get("NONCE") or DEFAULT_NONCE)
    ap.add_argument("--tag", default=None, help="default: $STUDENT_TAG or hw-37b-<nonce6>")
    ap.add_argument("--hidden-dir", type=Path, default=Path(os.environ.get("HIDDEN_EVAL", hw_home() / "hidden_eval")))
    ap.add_argument("--manifest", type=Path, default=None, help="default: <hidden-dir>/manifest.csv")
    ap.add_argument("--url", default=DEFAULT_URL, help="NGINX endpoint (must stay 127.0.0.1:8080 for the real run)")
    ap.add_argument("--out", type=Path, default=None, help="default: results/quality/<baseline_>predictions.jsonl")
    ap.add_argument("--key-file", default=None, help="default: /root/.hw-secrets/ai_key.env")
    ap.add_argument("--timeout-s", type=float, default=TIMEOUT_S)
    ap.add_argument("--overwrite", action="store_true", help="replace an existing output file (rehearsal only)")
    ap.add_argument("--no-preflight", action="store_true", help="do not require /lb/health = 200 first")
    ap.add_argument("--no-verify-sha", action="store_true", help="skip the sha256 check against manifest.csv")
    args = ap.parse_args(argv)

    model = MODEL_ALIAS[args.model]
    check_url(args.url)
    if args.timeout_s != TIMEOUT_S:
        print(f"WARNING: timeout {args.timeout_s:g} s is not {TIMEOUT_S:g} s: rehearsal only", file=sys.stderr)
    check_phase("eval")
    tag = resolve_tag(args.tag, args.nonce)
    out = args.out or results_dir() / "quality" / OUT_NAME[model]
    if out.exists() and not args.overwrite:
        sys.exit(f"ERROR: {out} already exists: every item is sent once only, the file is never rewritten "
                 f"(--overwrite is for a rehearsal only)")
    if args.overwrite and out.exists():
        print(f"WARNING: --overwrite: replacing {out} (never do this with the real hidden set)", file=sys.stderr)
    manifest = args.manifest or args.hidden_dir / "manifest.csv"
    items = load_items(args.hidden_dir, manifest, args.nonce, verify_sha=not args.no_verify_sha,
                       model=API_MODEL[model])
    odd = [it.id for it in items if not MIN_TEXT <= len(it.text) <= MAX_TEXT]
    if odd:
        print(f"WARNING: {len(odd)} text(s) outside {MIN_TEXT}-{MAX_TEXT} characters (sent anyway, longer ones cut "
              f"to {MAX_TEXT} by prompt.build_request), e.g. {odd[:3]}", file=sys.stderr)
    target = Target(args.url, read_api_key(args.key_file), args.timeout_s)
    if not args.no_preflight:
        preflight(target)
    out.parent.mkdir(parents=True, exist_ok=True)

    t0 = time.monotonic()
    log = lambda m: print(f"[eval {model} {iso_ms(now_ms())}] {m}", file=sys.stderr, flush=True)  # noqa: E731
    log(f"{len(items)} items in ORDER (first {items[0].id}) · request model {API_MODEL[model]!r} · "
        f"{CONCURRENCY} at a time · -> {out}")

    def ask_one(item):
        return ask(target, item, tag, model)
    ask_one.fixed = {"tag": tag, "model": model}

    with out.open("w" if args.overwrite else "x", encoding="utf-8") as f:
        st = run_items(items, ask_one, f, CONCURRENCY, log)
        f.flush()
        os.fsync(f.fileno())

    rows = [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines() if line.strip()]
    if [r["id"] for r in rows] != [it.id for it in items]:
        sys.exit(f"ERROR: {out} is not one line per id in ORDER")
    print(json.dumps({"out": str(out), "model": model, "request_model": API_MODEL[model], "items": len(rows),
                      "answered": sum(r["answer"] is not None for r in rows), "errors": st["errors"],
                      "per_upstream": st["per_upstream"], "seconds": round(time.monotonic() - t0, 1)},
                     ensure_ascii=False))


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""SiteGate · B11 · quality run on the hidden evaluation set (track A), run ON the rented machine in phase eval.

    echo eval > ~/hw/PHASE
    export NONCE=...
    ai/serve/cluster.sh start c3 --model baseline && python3 ai/eval/run_eval.py --model baseline
    ai/serve/cluster.sh start c3 --model best     && python3 ai/eval/run_eval.py --model trained

Rules (homework README, "การวัดคุณภาพบนชุดวัดผลลับ"):
  * every item of hidden_eval/manifest.csv goes to NGINX http://127.0.0.1:8080/v1/detect (never an upstream
    directly) in ORDER = sorted(ids, key=sha256(f"{NONCE}:{id}")) · 1 request per item · 4 requests at a time
  * baseline -> results/quality/baseline_predictions.jsonl · trained -> results/quality/predictions.jsonl
    (both runs use the same imgsz and conf_threshold: the servers read them from train-config.json)
  * an item that fails (HTTP not 200 · over 60 s · answer cannot be parsed) gets "error" and "answer": null.
    It is NOT sent again and NOT dropped: it counts as a wrong answer.
  * one line per id, no duplicates, in ORDER; request_id / x_upstream are the X-Request-Id / X-Upstream headers
    NGINX sent back, as received
The output file is written once: if it already exists the script stops (re-sending would break "no retry");
--overwrite is only for a run that never reached the real hidden set.
Line: tag, id, model, request_id, x_upstream, t_send, t_recv, status, raw, answer, error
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

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "loadgen"))
from loadgen import (DEFAULT_URL, TIMEOUT_S, Target, check_phase, hw_home, iso_ms, load_items,  # noqa: E402
                     now_ms, preflight, read_api_key, resolve_tag, results_dir)

CONCURRENCY = 4
ANSWER_KEYS = ("P", "NH", "NM", "NV")
OUT_NAME = {"baseline": "baseline_predictions.jsonl", "trained": "predictions.jsonl"}


def parse_answer(body: bytes) -> tuple[dict | None, dict | None, str | None]:
    """(raw, answer, error) from the JSON the server sent"""
    try:
        doc = json.loads(body)
    except ValueError:
        return None, None, "answer is not JSON"
    raw, ans = doc.get("raw"), doc.get("answer")
    if not isinstance(raw, dict) or not isinstance(raw.get("boxes"), list):
        return None, None, "answer has no raw.boxes"
    if not isinstance(ans, dict) or set(ans) != set(ANSWER_KEYS) or \
            not all(isinstance(ans[k], int) and not isinstance(ans[k], bool) and ans[k] >= 0 for k in ANSWER_KEYS):
        return raw, None, f"answer does not match schema {{P, NH, NM, NV}}: {str(ans)[:120]}"
    thr = raw.get("conf_threshold")
    if not isinstance(thr, (int, float)) or not 0.10 <= thr <= 0.90:
        return raw, None, f"raw.conf_threshold out of range: {thr}"
    if any(not isinstance(b, dict) or not isinstance(b.get("conf"), (int, float)) or b["conf"] < 0.10
           for b in raw["boxes"]):
        return raw, None, "raw.boxes has a box without conf or with conf < 0.10"
    return raw, ans, None


def ask(target: Target, item, tag: str, model: str) -> dict:
    """one request, a fresh connection, no retry"""
    conn = target.connect()
    t_recv = None
    status, rid, ups, err, raw, ans = 0, None, None, None, None, None
    t_send = now_ms()
    deadline = time.monotonic() + target.timeout_s
    try:
        conn.request("POST", target.path, body=item.body, headers={
            "Authorization": target.auth, "Content-Type": item.content_type,
            "Content-Length": str(len(item.body)), "Accept": "application/json"})
        resp = conn.getresponse()
        rid, ups = resp.getheader("X-Request-Id"), resp.getheader("X-Upstream")
        body = resp.read()
        t_recv = now_ms()
        status = resp.status
        if time.monotonic() > deadline:
            status, err = 0, f"timeout: no complete answer within {target.timeout_s:g} s"
        elif status != 200:
            err = f"HTTP {status}: {body[:200].decode('utf-8', 'replace').strip()}"
        else:
            raw, ans, err = parse_answer(body)
    except (TimeoutError, OSError) as exc:
        status = 0
        err = (f"timeout: no complete answer within {target.timeout_s:g} s" if isinstance(exc, TimeoutError)
               else f"connection: {type(exc).__name__}: {exc}"[:300])
    except http.client.HTTPException as exc:
        status, err = 0, f"connection: {type(exc).__name__}: {exc}"[:300]
    finally:
        conn.close()
    return {"tag": tag, "id": item.id, "model": model, "request_id": rid or None, "x_upstream": ups or None,
            "t_send": iso_ms(t_send), "t_recv": iso_ms(t_recv if t_recv is not None else now_ms()),
            "status": status, "raw": raw if raw is not None else {}, "answer": ans if err is None else None,
            "error": err}


def main() -> None:
    ap = argparse.ArgumentParser(description="SiteGate: hidden evaluation set through NGINX (4 at a time, ORDER)")
    ap.add_argument("--model", required=True, choices=["baseline", "trained"],
                    help="which model the servers run now (cluster.sh start c3 --model baseline|best)")
    ap.add_argument("--nonce", default=os.environ.get("NONCE"))
    ap.add_argument("--tag", default=None)
    ap.add_argument("--hidden-dir", type=Path, default=Path(os.environ.get("HIDDEN_EVAL", hw_home() / "hidden_eval")))
    ap.add_argument("--manifest", type=Path, default=None, help="default: <hidden-dir>/manifest.csv")
    ap.add_argument("--url", default=DEFAULT_URL)
    ap.add_argument("--out", type=Path, default=None, help="default: results/quality/<baseline_>predictions.jsonl")
    ap.add_argument("--key-file", default=None)
    ap.add_argument("--overwrite", action="store_true", help="replace an existing output file (not for the real run)")
    ap.add_argument("--no-preflight", action="store_true")
    args = ap.parse_args()

    if not args.nonce:
        sys.exit("ERROR: NONCE is required (env NONCE or --nonce): ORDER comes from it")
    check_phase("eval")
    tag = resolve_tag(args.tag, args.nonce)
    out = args.out or results_dir() / "quality" / OUT_NAME[args.model]
    if out.exists() and out.stat().st_size and not args.overwrite:
        sys.exit(f"ERROR: {out} already exists: every item is sent once only (use --overwrite only for a dry run)")
    if args.url != DEFAULT_URL:
        print(f"WARNING: url {args.url} is not {DEFAULT_URL}: not a graded run", file=sys.stderr)
    items = load_items(args.hidden_dir, args.manifest or args.hidden_dir / "manifest.csv", args.nonce)
    target = Target(args.url, read_api_key(args.key_file), TIMEOUT_S)
    if not args.no_preflight:
        preflight(target)
    out.parent.mkdir(parents=True, exist_ok=True)

    # the 4 workers take items strictly in ORDER; lines are written in ORDER as soon as the prefix is complete
    results: dict[int, dict] = {}
    lock = threading.Lock()
    state = {"written": 0, "errors": 0}
    with out.open("w", encoding="utf-8") as f:
        def done(k: int, rec: dict) -> None:
            with lock:
                results[k] = rec
                state["errors"] += rec["error"] is not None
                while state["written"] in results:
                    f.write(json.dumps(results.pop(state["written"]), ensure_ascii=False, separators=(",", ":")) + "\n")
                    state["written"] += 1
                f.flush()
                print(f"\r[eval {args.model}] {state['written'] + len(results)}/{len(items)} errors={state['errors']}",
                      end="", file=sys.stderr, flush=True)

        with ThreadPoolExecutor(max_workers=CONCURRENCY) as pool:
            for k, item in enumerate(items):
                pool.submit(lambda k=k, item=item: done(k, ask(target, item, tag, args.model)))
        f.flush()
        os.fsync(f.fileno())
    print(file=sys.stderr)

    rows = [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines()]
    ups: dict[str, int] = {}
    for r in rows:
        last = (r["x_upstream"] or "-").split(",")[-1].strip()
        ups[last] = ups.get(last, 0) + 1
    assert [r["id"] for r in rows] == [i.id for i in items], "lines are not one per id in ORDER"
    print(json.dumps({"out": str(out), "model": args.model, "items": len(rows), "errors": state["errors"],
                      "per_upstream": dict(sorted(ups.items()))}, ensure_ascii=False))


if __name__ == "__main__":
    main()

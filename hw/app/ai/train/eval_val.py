#!/usr/bin/env python3
"""VoiceOfCustomer · B09 · M3 — measure the validation set (800) through NGINX: base and voc

    echo eval > ~/hw/PHASE
    ai/serve/cluster.sh start c3            # every replica serves "base" and "voc" (base + adapter)
    /root/hw/venv-train/bin/python ai/train/eval_val.py                 # base, then voc
    /root/hw/venv-train/bin/python ai/train/eval_val.py --score-only    # metrics again from the file only

Every validation text goes to http://127.0.0.1:8080/v1/chat/completions (NGINX, never an upstream directly),
1 request per item, 4 at a time, in ORDER (sha256(f"{NONCE}:{id}")), with the request body of
ai/common/prompt.py. Each reply is parsed by ai/common/answer.py and appended at once to
results/train/val_predictions.jsonl (schema of README "schema ของ predictions.jsonl"):
    tag · id · model ("baseline" for base, "trained" for voc) · request_id (X-Request-Id) · x_upstream (X-Upstream)
    t_send · t_recv · status · raw {text, logprobs, completion_tokens} · answer {label, conf_pct} | null
    truth {"label"} · error
Errors (HTTP not 200 · over 60 s · reply not parseable) keep answer = null and count as wrong. Nothing is sent
twice: ids already in the file for that model are skipped when the script is run again.

Metrics (problem 02 §6): macro_f1 (mean F1 over classes present in the truth, rounded once to 3 decimals) ·
recall_neg (3 decimals) · accuracy_pct (1 decimal). An answer that is null or not one of the 4 labels is a FN
of the truth class and a FP of no class. Written to results/train/val_metrics.json.

The API key: env AI_API_KEY, else API_KEY= in /root/.hw-secrets/ai_key.env (never printed).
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
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "common"))
sys.path.insert(0, str(HERE))
from answer import answer_from_completion  # noqa: E402
from nonce import order  # noqa: E402
from prompt import LABELS, build_request  # noqa: E402
from prepare_data import (check_phase, default_data_dir, default_results_dir, load_items,  # noqa: E402
                          resolve_tag, ts_utc)

API_MODEL = {"baseline": "base", "trained": "voc"}       # file value -> "model" of the request
TIMEOUT_S = 60.0


# ---------------------------------------------------------------- metrics (also used by train.py)
def round_half_up(x: float, nd: int) -> float:
    return float(Decimal(repr(x)).quantize(Decimal(1).scaleb(-nd), rounding=ROUND_HALF_UP))


def compute_metrics(truth: list[str], pred: list[str | None]) -> dict:
    """truth: labels · pred: predicted label or None. Returns unrounded + rounded metrics and per-class counts."""
    if len(truth) != len(pred):
        raise ValueError("truth and pred differ in length")
    m = len(truth)
    per = {c: {"tp": 0, "fp": 0, "fn": 0, "support": 0} for c in LABELS}
    correct = 0
    for t, p in zip(truth, pred):
        per[t]["support"] += 1
        if p == t:
            per[t]["tp"] += 1
            correct += 1
        else:
            per[t]["fn"] += 1
            if p in per:
                per[p]["fp"] += 1
    f1s = {}
    for c, d in per.items():
        den = 2 * d["tp"] + d["fp"] + d["fn"]
        d["f1"] = 2 * d["tp"] / den if den else 0.0
        if d["support"]:
            f1s[c] = d["f1"]
    macro = sum(f1s.values()) / len(f1s) if f1s else 0.0
    rneg = per["neg"]["tp"] / per["neg"]["support"] if per["neg"]["support"] else 0.0
    acc = 100.0 * correct / m if m else 0.0
    return {
        "n": m, "macro_f1_raw": macro, "macro_f1": round_half_up(macro, 3),
        "recall_neg_raw": rneg, "recall_neg": round_half_up(rneg, 3),
        "accuracy_pct_raw": acc, "accuracy_pct": round_half_up(acc, 1),
        "per_class": per,
    }


def pred_label(answer: dict | None) -> str | None:
    if not isinstance(answer, dict):
        return None
    lab = answer.get("label")
    return lab if lab in LABELS else None


def score_file(path: Path) -> dict:
    """{model: metrics} recomputed from val_predictions.jsonl (answer recomputed fields are not trusted)."""
    by: dict[str, dict[str, dict]] = {}
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        r = json.loads(line)
        by.setdefault(r["model"], {})[r["id"]] = r          # one line per id; a later duplicate would win
    out = {}
    for model, rows in by.items():
        rs = [rows[k] for k in sorted(rows)]
        out[model] = compute_metrics([r["truth"]["label"] for r in rs], [pred_label(r.get("answer")) for r in rs])
        out[model]["errors"] = sum(1 for r in rs if r.get("error"))
    return out


# ---------------------------------------------------------------- HTTP (one request per item, no retry)
def read_api_key(path: Path) -> str | None:
    if os.environ.get("AI_API_KEY"):
        return os.environ["AI_API_KEY"]
    try:
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.startswith("API_KEY="):
                return line.split("=", 1)[1].strip()
    except OSError:
        return None
    return None


def post_chat(url: str, body: dict, key: str | None, timeout: float = TIMEOUT_S) -> dict:
    """POST once. Returns status, headers of interest, parsed JSON (or None), error text, send/recv time."""
    u = urllib.parse.urlsplit(url)
    conn_cls = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
    path = (u.path.rstrip("/") or "") + "/v1/chat/completions"
    headers = {"Content-Type": "application/json"}
    if key:
        headers["Authorization"] = f"Bearer {key}"
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    res = {"status": 0, "request_id": None, "x_upstream": None, "body": None, "error": None}
    t_send = time.time()
    conn = None
    try:
        conn = conn_cls(u.hostname, u.port or (443 if u.scheme == "https" else 80), timeout=timeout)
        conn.request("POST", path, body=data, headers=headers)
        resp = conn.getresponse()
        raw = resp.read()
        res["status"] = resp.status
        res["request_id"] = resp.getheader("X-Request-Id")
        res["x_upstream"] = resp.getheader("X-Upstream")
        if time.time() - t_send > timeout:
            res["error"] = f"timeout > {timeout:.0f} s"
        elif resp.status != 200:
            res["error"] = f"HTTP {resp.status}: {raw[:200].decode('utf-8', 'replace')}"
        else:
            try:
                res["body"] = json.loads(raw)
            except ValueError:
                res["error"] = "reply is not JSON"
    except TimeoutError:
        res["error"] = f"timeout > {timeout:.0f} s"
    except OSError as e:
        res["error"] = f"connection: {type(e).__name__}: {e}"
    finally:
        if conn is not None:
            conn.close()
    res["t_send"], res["t_recv"] = t_send, time.time()
    return res


def make_record(tag: str, item: dict, model: str, res: dict) -> dict:
    """One val_predictions.jsonl line from one HTTP result."""
    raw = {"text": None, "logprobs": [], "completion_tokens": None}
    answer = None
    error = res.get("error")
    if error is None:
        parsed = answer_from_completion(res["body"])
        raw, answer = parsed["raw"], parsed["answer"]
        if answer is None:
            error = "answer not parseable (no JSON label or no logprobs)"
    return {
        "tag": tag, "id": item["id"], "model": model, "request_id": res.get("request_id"),
        "x_upstream": res.get("x_upstream"), "t_send": ts_utc(res["t_send"]), "t_recv": ts_utc(res["t_recv"]),
        "status": int(res.get("status") or 0), "raw": raw, "answer": answer,
        "truth": {"label": item["label"]}, "error": error,
    }


def done_ids(path: Path, model: str) -> set[str]:
    if not path.exists():
        return set()
    out = set()
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            r = json.loads(line)
            if r.get("model") == model:
                out.add(r["id"])
    return out


def run_model(model: str, items: list[dict], args, tag: str, key: str | None, sink, lock) -> tuple[int, int]:
    by_id = {it["id"]: it for it in items}
    skip = done_ids(args.out, model)
    todo = [i for i in order(list(by_id)) if i not in skip]
    if skip:
        print(f"[{model}] {len(skip)} ids already in {args.out.name} → not sent again · {len(todo)} to send",
              flush=True)
    n_err = 0
    n_done = 0

    def one(item_id: str) -> None:
        nonlocal n_err, n_done
        it = by_id[item_id]
        res = post_chat(args.url, build_request(it["text"], model=API_MODEL[model]), key, args.timeout)
        rec = make_record(tag, it, model, res)
        with lock:
            sink.write(json.dumps(rec, ensure_ascii=False) + "\n")
            sink.flush()
            n_done += 1
            n_err += rec["error"] is not None
            if n_done % 100 == 0 or n_done == len(todo):
                print(f"[{model}] {n_done}/{len(todo)} · errors {n_err}", flush=True)

    with ThreadPoolExecutor(max_workers=args.concurrency) as ex:
        list(ex.map(one, todo))
    return n_done, n_err


def print_metrics(scores: dict) -> None:
    print("model     n    macro_f1  recall_neg  accuracy_pct  errors")
    for model in ("baseline", "trained"):
        if model in scores:
            s = scores[model]
            print(f"{model:<9} {s['n']:<4} {s['macro_f1']:.3f}     {s['recall_neg']:.3f}       "
                  f"{s['accuracy_pct']:.1f}          {s['errors']}")
    if "baseline" in scores and "trained" in scores:
        d = scores["trained"]["macro_f1_raw"] - scores["baseline"]["macro_f1_raw"]
        print(f"trained - baseline macro_f1 = {d:+.3f}")


def main(argv: list[str] | None = None) -> None:
    res_dir = default_results_dir() / "train"
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url", default=os.environ.get("AI_URL", "http://127.0.0.1:8080"), help="NGINX (system 3)")
    ap.add_argument("--models", default="baseline,trained", help="baseline (= base) and/or trained (= voc), in order")
    ap.add_argument("--data-dir", type=Path, default=default_data_dir())
    ap.add_argument("--split", type=Path, default=res_dir / "split.json")
    ap.add_argument("--out", type=Path, default=res_dir / "val_predictions.jsonl")
    ap.add_argument("--metrics", type=Path, default=None, help="default <out dir>/val_metrics.json")
    ap.add_argument("--concurrency", type=int, default=4)
    ap.add_argument("--timeout", type=float, default=TIMEOUT_S)
    ap.add_argument("--key-file", type=Path, default=Path(os.environ.get("SECRETS_DIR", "/root/.hw-secrets"))
                    / "ai_key.env")
    ap.add_argument("--limit", type=int, default=0, help="first N validation items only (rehearsal, not for results)")
    ap.add_argument("--tag", default=None)
    ap.add_argument("--score-only", action="store_true")
    args = ap.parse_args(argv)
    metrics_path = args.metrics or args.out.parent / "val_metrics.json"

    if not args.score_only:
        check_phase("eval")
        tag = resolve_tag(args.tag)
        models = [m.strip() for m in args.models.split(",") if m.strip()]
        bad = [m for m in models if m not in API_MODEL]
        if bad:
            sys.exit(f"ERROR: --models {bad}: use baseline and/or trained")
        items = load_items(args.data_dir, args.split, "val")
        if args.limit:
            items = items[:args.limit]
            print(f"WARNING: --limit {args.limit}: rehearsal only", file=sys.stderr)
        key = read_api_key(args.key_file)
        if key is None:
            print("WARNING: no API key (AI_API_KEY or key file) · NGINX will answer 401", file=sys.stderr)
        args.out.parent.mkdir(parents=True, exist_ok=True)
        lock = threading.Lock()
        with args.out.open("a", encoding="utf-8") as sink:
            for model in models:
                t0 = time.time()
                n, n_err = run_model(model, items, args, tag, key, sink, lock)
                print(f"[{model}] sent {n} · errors {n_err} · {time.time() - t0:.1f} s", flush=True)

    scores = score_file(args.out)
    print_metrics(scores)
    metrics_path.write_text(json.dumps({"source": args.out.name, "ts_utc": ts_utc(), "metrics": scores},
                                       ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()

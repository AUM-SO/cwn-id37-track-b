#!/usr/bin/env python3
"""VoiceOfCustomer · B13 · check and score prediction files (track B, problem 02).

    python3 ai/eval/score.py                                    # results/quality/{baseline_,}predictions.jsonl
    python3 ai/eval/score.py --truth truth.jsonl                # + metrics when a truth file exists
    python3 ai/eval/score.py results/train/val_predictions.jsonl    # lines that carry "truth" (validation)

1. Format check of every file (what hw_checker K7 / K9 look at) - exit code 1 when any check fails:
   * every line one JSON object with exactly the fields of README "schema ของ predictions.jsonl"
     (tag, id, model, request_id, x_upstream, t_send, t_recv, status, raw, answer, error; + truth for validation)
   * one line per id of manifest.csv: no duplicate, nothing missing, nothing extra (manifest check skipped for
     val_predictions.jsonl, whose ids come from split.json)
   * tag = the tag of this problem · model = baseline / trained as the file name says
   * request_id = 32 lower-case hex · found in nginx_access.log exactly once (1 : 1) and used by one line of the
     checked files only · x_upstream = $upstream_addr of that log line · |t_recv - $msec| <= 2.0 s ·
     the log status = the line status
   * x_upstream: every address (comma separated during a retry) is 127.0.0.1:8001 or 127.0.0.1:8002
     (--any-host accepts any host with port 8001 / 8002: mock mode, where the upstreams are containers)
   * t_send / t_recv = UTC ISO 8601 with milliseconds, t_recv >= t_send · status integer
   * answer null <=> error set · answer set => status 200 · answer = {label (trimmed lower case), conf_pct 0-100}
   * raw = {text, logprobs [{token, logprob}], completion_tokens} · answer recomputed from raw with
     ai/common/answer.answer_from_raw gives exactly the same answer
   * conf_pct and the label logprobs are not one constant value over the answered lines
2. Metrics (problem 02 section 6, the same functions as ai/train/eval_val.py: compute_metrics, pred_label):
   macro_f1 (3 decimals) · recall_neg (3 decimals) · accuracy_pct (1 decimal) · answer null or a label outside
   pos/neu/neg/q = wrong (FN of the truth class, FP of no class). Needs the truth: a "truth" object on each line
   (val_predictions.jsonl) or --truth (jsonl {"id", "truth": {"label"}} or {"id", "label"}, or csv id,label).
   The hidden set's truth stays with the instructor: without it only step 1 runs.
   With both files: gain = macro_f1 trained - baseline · targets trained >= 0.450 and gain >= 0.030 (section 7).
Per-upstream counts (last address of X-Upstream) are printed too (dashboard panel 4).
Standard library only.
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
AI_DIR = HERE.parent
for p in (AI_DIR, AI_DIR / "train"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))
from common.answer import answer_from_raw  # noqa: E402
from common.nonce import STUDENT_TAG as DEFAULT_TAG  # noqa: E402
from eval_val import compute_metrics, pred_label  # noqa: E402

HEX32 = re.compile(r"^[0-9a-f]{32}$")
ISO_MS = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
ADDR = re.compile(r"^(?P<host>[^:\s]+):(?P<port>\d+)$")
UPSTREAM_PORTS = {"8001", "8002"}
FIELDS = ("tag", "id", "model", "request_id", "x_upstream", "t_send", "t_recv", "status", "raw", "answer", "error")
RAW_FIELDS = ("text", "logprobs", "completion_tokens")
MODEL_OF = {"baseline_predictions.jsonl": "baseline", "predictions.jsonl": "trained"}
MSEC_TOL_S = 2.0
TARGET_F1, TARGET_GAIN = 0.450, 0.030
MAX_PROBLEMS = 60


def hw_home() -> Path:
    return Path(os.environ.get("HW_HOME", Path.home() / "hw"))


def results_dir() -> Path:
    return Path(os.environ.get("HW_RESULTS", hw_home() / "results"))


def parse_iso_ms(s: str) -> int:
    dt = datetime.strptime(s, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
    return int(dt.timestamp()) * 1000 + dt.microsecond // 1000


def is_int(v) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def is_num(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


# ---------------------------------------------------------------- inputs
def load_truth(path: Path) -> dict[str, str]:
    """id -> truth label"""
    truth: dict[str, str] = {}
    if path.suffix.lower() == ".csv":
        with path.open(newline="", encoding="utf-8-sig") as f:
            for r in csv.DictReader(f):
                truth[r["id"].strip()] = (r.get("label") or r.get("truth") or "").strip().lower()
    else:
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.strip():
                r = json.loads(line)
                t = r.get("truth", r)
                truth[str(r["id"])] = (t["label"] if isinstance(t, dict) else t).strip().lower()
    return truth


def read_manifest_ids(path: Path) -> list[str]:
    with path.open(newline="", encoding="utf-8-sig") as f:
        return [r["id"].strip() for r in csv.DictReader(f)]


def parse_access_log(path: Path) -> dict[str, list[dict]] | None:
    """request_id -> every log line with it ($request_id|$msec|$upstream_addr|...|$status|...)"""
    if not path.exists():
        return None
    out: dict[str, list[dict]] = {}
    with path.open(encoding="utf-8", errors="replace") as f:
        for line in f:
            parts = line.rstrip("\n").split("|")
            if len(parts) < 6:
                continue
            try:
                msec = float(parts[1])
            except ValueError:
                msec = None
            out.setdefault(parts[0], []).append({"msec": msec, "upstream": parts[2], "status": parts[5]})
    return out


# ---------------------------------------------------------------- checks
def check_address(addr: str, any_host: bool) -> bool:
    m = ADDR.match(addr.strip())
    if not m or m.group("port") not in UPSTREAM_PORTS:
        return False
    return any_host or m.group("host") == "127.0.0.1"


def check_rows(rows: list[dict], name: str, *, manifest_ids: list[str] | None, tag: str | None,
               log: dict[str, list[dict]] | None, any_host: bool = False, seen_rids: dict | None = None) -> dict:
    """format check of one predictions file (already parsed). Returns the report (problems empty = OK)."""
    problems: list[str] = []
    warnings: list[str] = []

    def p(msg: str) -> None:
        if len(problems) < MAX_PROBLEMS:
            problems.append(msg)
        elif len(problems) == MAX_PROBLEMS:
            problems.append("... more problems not listed")

    expect_model = MODEL_OF.get(name)
    is_val = name.startswith("val_")
    ids = [r.get("id") for r in rows]
    dup = sorted({i for i in ids if ids.count(i) > 1}, key=str)
    if dup:
        p(f"duplicate ids ({len(dup)}): {dup[:5]}")
    if manifest_ids is not None:
        missing, extra = set(manifest_ids) - set(ids), set(ids) - set(manifest_ids)
        if missing:
            p(f"{len(missing)} id(s) of manifest.csv missing, e.g. {sorted(missing)[:3]}")
        if extra:
            p(f"{len(extra)} id(s) not in manifest.csv, e.g. {sorted(map(str, extra))[:3]}")
    if not rows:
        p("file has no line")

    per_upstream: dict[str, int] = {}
    confs: set[int] = set()
    lp_sums: set[float] = set()
    stats = {"answered": 0, "errors": 0, "rid_logged": 0, "rid_null": 0}
    for r in rows:
        rid = r.get("id")
        keys = set(r)
        allowed = set(FIELDS) | ({"truth"} if is_val else set())
        if set(FIELDS) - keys:
            p(f"{rid}: missing field(s) {sorted(set(FIELDS) - keys)}")
        if keys - allowed:
            p(f"{rid}: unknown field(s) {sorted(keys - allowed)}")
        if not isinstance(rid, str) or not rid:
            p(f"line with id {rid!r}: id must be a non-empty string")
        if tag and r.get("tag") != tag:
            p(f"{rid}: tag {r.get('tag')!r} != {tag!r}")
        if r.get("model") not in ("baseline", "trained"):
            p(f"{rid}: model {r.get('model')!r} is not baseline / trained")
        elif expect_model and r.get("model") != expect_model:
            p(f"{rid}: model {r.get('model')!r} != {expect_model!r} expected by the file name {name}")

        times = {}
        for k in ("t_send", "t_recv"):
            v = r.get(k)
            if not isinstance(v, str) or not ISO_MS.match(v):
                p(f"{rid}: {k} {v!r} is not UTC ISO 8601 with milliseconds")
            else:
                times[k] = parse_iso_ms(v)
        if len(times) == 2 and times["t_recv"] < times["t_send"]:
            p(f"{rid}: t_recv before t_send")
        status = r.get("status")
        if not is_int(status):
            p(f"{rid}: status {status!r} is not an integer")

        # request_id · access log 1:1 · x_upstream
        req = r.get("request_id")
        ups = r.get("x_upstream")
        if req is None:
            stats["rid_null"] += 1
            if is_int(status) and status != 0:
                p(f"{rid}: got HTTP {status} but no request_id (X-Request-Id)")
        elif not isinstance(req, str) or not HEX32.match(req):
            p(f"{rid}: request_id {req!r} is not 32 lower-case hex characters")
        else:
            if seen_rids is not None:
                if req in seen_rids:
                    p(f"{rid}: request_id {req} also used by {seen_rids[req]}")
                else:
                    seen_rids[req] = f"{name}:{rid}"
            if log is not None:
                hits = log.get(req, [])
                if len(hits) != 1:
                    p(f"{rid}: request_id {req} found {len(hits)} time(s) in nginx_access.log (must be 1)")
                else:
                    stats["rid_logged"] += 1
                    h = hits[0]
                    if ups is not None and h["upstream"] != ups:
                        p(f"{rid}: x_upstream {ups!r} != $upstream_addr {h['upstream']!r} of the log")
                    if "t_recv" in times and h["msec"] is not None and \
                            abs(times["t_recv"] / 1000 - h["msec"]) > MSEC_TOL_S:
                        p(f"{rid}: |t_recv - $msec| = {abs(times['t_recv'] / 1000 - h['msec']):.3f} s > {MSEC_TOL_S} s")
                    if is_int(status) and status != 0 and h["status"] != str(status):
                        p(f"{rid}: status {status} != {h['status']} in nginx_access.log")
        if ups is not None:
            if not isinstance(ups, str) or not ups.strip():
                p(f"{rid}: x_upstream {ups!r} is not a string")
            else:
                bad = [a for a in ups.split(",") if not check_address(a, any_host)]
                if bad:
                    want = "port 8001 / 8002" if any_host else "127.0.0.1:8001 / 127.0.0.1:8002"
                    p(f"{rid}: x_upstream {ups!r} has address(es) {bad} that are not {want}")
                last = ups.split(",")[-1].strip()
                per_upstream[last] = per_upstream.get(last, 0) + 1
        elif status == 200:
            p(f"{rid}: HTTP 200 but no x_upstream (X-Upstream)")

        # raw · answer · error
        raw, ans, err = r.get("raw"), r.get("answer"), r.get("error")
        if err is not None and (not isinstance(err, str) or not err):
            p(f"{rid}: error must be null or a non-empty string")
        if (ans is None) == (err is None):
            p(f"{rid}: exactly one of answer / error must be null (answer={'null' if ans is None else 'set'}, "
              f"error={'null' if err is None else 'set'})")
        if not isinstance(raw, dict):
            p(f"{rid}: raw is not an object")
            raw = {}
        else:
            if set(RAW_FIELDS) - set(raw):
                p(f"{rid}: raw misses {sorted(set(RAW_FIELDS) - set(raw))}")
            if raw.get("text") is not None and not isinstance(raw.get("text"), str):
                p(f"{rid}: raw.text is not a string")
            if raw.get("completion_tokens") is not None and not is_int(raw.get("completion_tokens")):
                p(f"{rid}: raw.completion_tokens is not an integer")
            lps = raw.get("logprobs")
            if not isinstance(lps, list) or not all(
                    isinstance(t, dict) and set(t) == {"token", "logprob"} and isinstance(t["token"], str)
                    and is_num(t["logprob"]) and t["logprob"] <= 0 for t in lps):
                p(f"{rid}: raw.logprobs must be a list of {{token, logprob <= 0}}")
        if ans is None:
            stats["errors"] += 1
            continue
        stats["answered"] += 1
        if status != 200:
            p(f"{rid}: answer set but status {status}")
        if not isinstance(ans, dict) or set(ans) != {"label", "conf_pct"}:
            p(f"{rid}: answer {ans!r} is not {{label, conf_pct}}")
            continue
        if not isinstance(ans["label"], str) or ans["label"] != ans["label"].strip().lower():
            p(f"{rid}: answer.label {ans['label']!r} is not trimmed lower case")
        if not is_int(ans["conf_pct"]) or not 0 <= ans["conf_pct"] <= 100:
            p(f"{rid}: answer.conf_pct {ans['conf_pct']!r} is not an integer 0-100")
        if not raw.get("logprobs"):
            p(f"{rid}: answer set but raw.logprobs is empty (no logprobs)")
            continue
        again = answer_from_raw(raw)
        if again != ans:
            p(f"{rid}: answer {ans} != answer recomputed from raw {again}")
            continue
        confs.add(ans["conf_pct"])
        try:
            lp_sums.add(round(sum(t["logprob"] for t in raw["logprobs"]), 9))
        except (TypeError, KeyError):
            pass

    if stats["answered"] >= 2:
        if len(confs) < 2:
            p(f"conf_pct is the same value {sorted(confs)} on every answered line")
        if len(lp_sums) < 2:
            p("the label logprobs are the same on every answered line")
    if stats["rid_null"]:
        warnings.append(f"{stats['rid_null']} line(s) without request_id (connection failed / timeout)")
    if log is None:
        warnings.append("nginx_access.log not found: request_id 1:1 / $upstream_addr / $msec not checked")
    return {"file": name, "model": expect_model or (rows[0].get("model") if rows else None), "lines": len(rows),
            "answered": stats["answered"], "errors": stats["errors"], "request_id_in_log": stats["rid_logged"],
            "per_upstream": dict(sorted(per_upstream.items())), "distinct_conf_pct": len(confs),
            "format_ok": not problems, "problems": problems, "warnings": warnings}


def read_rows(path: Path) -> tuple[list[dict], list[str]]:
    rows, problems = [], []
    for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            problems.append(f"line {n}: empty line")
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            problems.append(f"line {n}: not JSON")
            continue
        if isinstance(obj, dict):
            rows.append(obj)
        else:
            problems.append(f"line {n}: not a JSON object")
    return rows, problems


def metrics_for(rows: list[dict], truth: dict[str, str]) -> tuple[dict | None, int]:
    """eval_val.compute_metrics over the lines that have a truth; returns (metrics, lines without truth)"""
    t, pr, missing = [], [], 0
    for r in rows:
        lab = (r.get("truth") or {}).get("label") if isinstance(r.get("truth"), dict) else None
        lab = lab or truth.get(r.get("id"))
        if lab is None:
            missing += 1
            continue
        if lab not in ("pos", "neu", "neg", "q"):
            raise SystemExit(f"ERROR: truth of {r.get('id')} is {lab!r}, not pos / neu / neg / q")
        t.append(lab)
        pr.append(pred_label(r.get("answer")))
    if not t:
        return None, missing
    m = compute_metrics(t, pr)
    m["errors"] = sum(1 for r in rows if r.get("answer") is None)
    return m, missing


# ---------------------------------------------------------------- main
def main(argv: list[str] | None = None) -> int:
    res = results_dir()
    ap = argparse.ArgumentParser(description="VoiceOfCustomer: check (K7 / K9) + score predictions.jsonl files")
    ap.add_argument("files", nargs="*", type=Path)
    ap.add_argument("--manifest", type=Path, default=None,
                    help="default: results/quality/manifest.csv, else ~/hw/hidden_eval/manifest.csv")
    ap.add_argument("--truth", type=Path, default=None, help="jsonl {id, truth: {label}} | {id, label} or csv id,label")
    ap.add_argument("--tag", default=os.environ.get("STUDENT_TAG") or DEFAULT_TAG)
    ap.add_argument("--access-log", type=Path, default=res / "serving" / "nginx_access.log")
    ap.add_argument("--no-access-log", action="store_true", help="skip the nginx_access.log checks (counts as FAIL)")
    ap.add_argument("--any-host", action="store_true",
                    help="mock mode: accept any upstream host with port 8001 / 8002 (default 127.0.0.1 only)")
    ap.add_argument("--out", type=Path, default=None, help="also write the report as JSON here")
    args = ap.parse_args(argv)

    files = args.files or [res / "quality" / n for n in MODEL_OF if (res / "quality" / n).exists()]
    if not files:
        print("ERROR: no prediction file given or found in results/quality/", file=sys.stderr)
        return 2
    manifest = args.manifest
    if manifest is None:
        for cand in (res / "quality" / "manifest.csv", hw_home() / "hidden_eval" / "manifest.csv"):
            if cand.exists():
                manifest = cand
                break
    manifest_ids = read_manifest_ids(manifest) if manifest and manifest.exists() else None
    truth = load_truth(args.truth) if args.truth else {}
    log = None if args.no_access_log else parse_access_log(args.access_log)

    report: dict = {"tag": args.tag, "manifest": str(manifest) if manifest_ids is not None else None,
                    "access_log": str(args.access_log) if log is not None else None, "files": []}
    seen_rids: dict[str, str] = {}
    f1: dict[str, float] = {}
    ok = True
    for path in files:
        rows, read_problems = read_rows(path)
        use_manifest = None if path.name.startswith("val_") else manifest_ids
        rep = check_rows(rows, path.name, manifest_ids=use_manifest, tag=args.tag, log=log,
                         any_host=args.any_host, seen_rids=seen_rids)
        rep["file"] = str(path)
        rep["problems"] = read_problems + rep["problems"]
        if use_manifest is None and not path.name.startswith("val_"):
            rep["problems"].append("manifest.csv not found: completeness not checked (--manifest)")
        if log is None:
            rep["problems"].append("nginx_access.log not checked (K7): pass --access-log")
        rep["format_ok"] = not rep["problems"]
        m, missing = metrics_for(rows, truth)
        if m is not None:
            keep = ("n", "macro_f1", "recall_neg", "accuracy_pct", "errors", "macro_f1_raw")
            rep["metrics"] = {k: m[k] for k in keep}
            rep["metrics"]["per_class"] = {c: {k: d[k] for k in ("tp", "fp", "fn", "support")}
                                           for c, d in m["per_class"].items()}
            if missing:
                rep["warnings"].append(f"{missing} line(s) have no truth: metrics cover only the rest")
            f1[rep["model"]] = m["macro_f1"]
        ok &= rep["format_ok"]
        report["files"].append(rep)
        line = (f"{path.name}: model={rep['model']} lines={rep['lines']} answered={rep['answered']} "
                f"errors={rep['errors']} request_id_in_log={rep['request_id_in_log']} "
                f"per_upstream={json.dumps(rep['per_upstream'])} format={'OK' if rep['format_ok'] else 'FAIL'}")
        if m is not None:
            line += f" | macro_f1={m['macro_f1']:.3f} recall_neg={m['recall_neg']:.3f} accuracy_pct={m['accuracy_pct']:.1f}"
        print(line, file=sys.stderr)
        for prob in rep["problems"]:
            print(f"  - FAIL {prob}", file=sys.stderr)
        for w in rep["warnings"]:
            print(f"  - warn {w}", file=sys.stderr)
    if "baseline" in f1 and "trained" in f1:
        gain_milli = round(f1["trained"] * 1000) - round(f1["baseline"] * 1000)   # from the rounded values
        report["macro_f1_gain"] = gain_milli / 1000
        report["targets"] = {"trained_macro_f1_ge_0.450": round(f1["trained"] * 1000) >= round(TARGET_F1 * 1000),
                             "gain_ge_0.030": gain_milli >= round(TARGET_GAIN * 1000)}
        print(f"macro_f1 trained - baseline = {gain_milli / 1000:+.3f} · targets {report['targets']}", file=sys.stderr)
    report["format_ok"] = ok
    text = json.dumps(report, ensure_ascii=False, indent=2)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(text + "\n", encoding="utf-8")
    print(text)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())

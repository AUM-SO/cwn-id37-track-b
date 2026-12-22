#!/usr/bin/env python3
"""SiteGate · B11 · check and score prediction files (track A, problem 07).

    python3 ai/eval/score.py                                   # results/quality/{baseline_,}predictions.jsonl
    python3 ai/eval/score.py --truth truth.jsonl               # + metrics when a truth file exists
    python3 ai/eval/score.py results/train/val_predictions.jsonl   # lines that carry "truth" (validation)

1. Format check of every file (what hw_checker looks at): one line per id of manifest.csv, no duplicate, nothing
   missing, the right tag / model, request_id = 32 hex, t_send / t_recv ISO ms, status int, raw.boxes all with
   conf >= 0.10, raw.conf_threshold the same value on every line, answer = {P, NH, NM, NV} counted from the boxes with
   conf >= conf_threshold, error/answer consistent (answer null <=> error set), request_id found in nginx_access.log.
2. Metrics (problem 07 section 6, image level, answer null = predicted negative and status mismatch):
   recall / precision / f1_no_hardhat (3 decimals) · status_agreement (1 decimal) · f1 gain trained - baseline.
   Needs the truth: a "truth" object on each line (val_predictions.jsonl) or --truth (jsonl {"id", "truth"|P,NH,NM,NV}
   or csv id,P,NH,NM,NV). The hidden set's truth stays with the instructor: without it only step 1 runs.
The formulas are the ones of ai/train/eval_val.py (compute_metrics, status_of), so validation and hidden scores
are computed by the same code. Exit code 1 when a format check fails.
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "train"))
from eval_val import ANSWER_KEYS, CLASS_KEYS, compute_metrics  # noqa: E402

HEX32 = re.compile(r"^[0-9a-f]{32}$")
ISO_MS = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
UPSTREAM = re.compile(r"^127\.0\.0\.1:8[12]0[1-4]$")
MODEL_OF = {"baseline_predictions.jsonl": "baseline", "predictions.jsonl": "trained"}


def results_dir() -> Path:
    return Path(os.environ.get("HW_RESULTS", Path(os.environ.get("HW_HOME", Path.home() / "hw")) / "results"))


def load_truth(path: Path) -> dict[str, dict]:
    truth: dict[str, dict] = {}
    if path.suffix == ".csv":
        with path.open(newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                truth[r["id"]] = {k: int(r[k]) for k in ANSWER_KEYS}
    else:
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.strip():
                r = json.loads(line)
                t = r.get("truth") or r.get("answer") or r
                truth[r["id"]] = {k: int(t[k]) for k in ANSWER_KEYS}
    return truth


def access_log_ids(path: Path) -> set[str] | None:
    if not path.exists():
        return None
    with path.open(encoding="utf-8", errors="replace") as f:
        return {line.split("|", 1)[0] for line in f if "|" in line}


def check_file(path: Path, manifest_ids: list[str] | None, tag: str | None, log_ids: set[str] | None) -> dict:
    problems: list[str] = []
    rows = []
    for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            rows.append(json.loads(line))
        except ValueError:
            problems.append(f"line {n}: not JSON")
    p = lambda m: problems.append(m) if len(problems) < 50 else None  # noqa: E731
    model = MODEL_OF.get(path.name)
    ids = [r.get("id") for r in rows]
    if len(ids) != len(set(ids)):
        p(f"duplicate ids: {sorted({i for i in ids if ids.count(i) > 1})[:5]}")
    if manifest_ids is not None:
        missing, extra = set(manifest_ids) - set(ids), set(ids) - set(manifest_ids)
        if missing:
            p(f"{len(missing)} id(s) of manifest.csv missing, e.g. {sorted(missing)[:3]}")
        if extra:
            p(f"{len(extra)} id(s) not in manifest.csv, e.g. {sorted(extra)[:3]}")
    thresholds = set()
    per_upstream: dict[str, int] = {}
    not_logged = 0
    for r in rows:
        rid = r.get("id")
        if tag and r.get("tag") != tag:
            p(f"{rid}: tag {r.get('tag')!r} != {tag!r}")
        if model and r.get("model") != model:
            p(f"{rid}: model {r.get('model')!r} != {model!r} expected by the file name")
        for k in ("t_send", "t_recv"):
            if not isinstance(r.get(k), str) or not ISO_MS.match(r[k]):
                p(f"{rid}: {k} is not ISO 8601 with milliseconds")
        if not isinstance(r.get("status"), int):
            p(f"{rid}: status is not an integer")
        req = r.get("request_id")
        if req is not None and not HEX32.match(str(req)):
            p(f"{rid}: request_id {req!r} is not 32 hex characters")
        if r.get("status") and req is None:
            p(f"{rid}: got HTTP {r['status']} but no X-Request-Id")
        if req and log_ids is not None and req not in log_ids:
            not_logged += 1
        ups = r.get("x_upstream")
        if ups:
            last = ups.split(",")[-1].strip()
            if not all(UPSTREAM.match(u.strip()) for u in ups.split(",")):
                p(f"{rid}: x_upstream {ups!r} is not 127.0.0.1:81xx/82xx")
            per_upstream[last] = per_upstream.get(last, 0) + 1
        ans, err, raw = r.get("answer"), r.get("error"), r.get("raw") or {}
        if (ans is None) == (err is None):
            p(f"{rid}: answer and error must be exactly one of null / set")
        if ans is not None:
            if r.get("status") != 200:
                p(f"{rid}: answer set but status {r.get('status')}")
            if not isinstance(ans, dict) or set(ans) != set(ANSWER_KEYS):
                p(f"{rid}: answer keys {list(ans) if isinstance(ans, dict) else ans} != {list(ANSWER_KEYS)}")
                continue
            thr = raw.get("conf_threshold")
            boxes = raw.get("boxes")
            if not isinstance(thr, (int, float)) or not isinstance(boxes, list):
                p(f"{rid}: raw needs boxes and conf_threshold")
                continue
            thresholds.add(thr)
            if raw.get("imgsz") is None:
                p(f"{rid}: raw.imgsz missing")
            if any(b.get("conf", 0) < 0.10 for b in boxes):
                p(f"{rid}: raw.boxes has conf < 0.10")
            recount = {k: 0 for k in ANSWER_KEYS}
            for b in boxes:
                key = CLASS_KEYS.get(b.get("cls"))
                if key and b.get("conf", 0) >= thr:
                    recount[key] += 1
            if recount != {k: ans[k] for k in ANSWER_KEYS}:
                p(f"{rid}: answer {ans} != boxes with conf >= {thr}: {recount}")
    if len(thresholds) > 1:
        p(f"more than one conf_threshold in the file: {sorted(thresholds)}")
    if not_logged:
        p(f"{not_logged} request_id(s) not found in nginx_access.log")
    return {"file": str(path), "model": model or (rows[0].get("model") if rows else None), "lines": len(rows),
            "errors": sum(r.get("answer") is None for r in rows), "conf_threshold": sorted(thresholds),
            "per_upstream": dict(sorted(per_upstream.items())), "format_ok": not problems, "problems": problems,
            "_rows": rows}


def main() -> None:
    res = results_dir()
    ap = argparse.ArgumentParser(description="SiteGate: check + score predictions.jsonl files")
    ap.add_argument("files", nargs="*", type=Path)
    ap.add_argument("--manifest", type=Path, default=None,
                    help="default: results/quality/manifest.csv, else ~/hw/hidden_eval/manifest.csv")
    ap.add_argument("--truth", type=Path, default=None)
    ap.add_argument("--tag", default=os.environ.get("STUDENT_TAG"))
    ap.add_argument("--access-log", type=Path, default=res / "serving" / "nginx_access.log")
    ap.add_argument("--out", type=Path, default=None, help="also write the result as JSON here")
    args = ap.parse_args()

    files = args.files or [res / "quality" / n for n in MODEL_OF if (res / "quality" / n).exists()]
    if not files:
        sys.exit("ERROR: no prediction file given or found in results/quality/")
    manifest = args.manifest
    if manifest is None:
        for cand in (res / "quality" / "manifest.csv",
                     Path(os.environ.get("HW_HOME", Path.home() / "hw")) / "hidden_eval" / "manifest.csv"):
            if cand.exists():
                manifest = cand
                break
    manifest_ids = None
    if manifest and manifest.exists() and not any("val_" in f.name for f in files):
        with manifest.open(newline="", encoding="utf-8") as f:
            manifest_ids = [r["id"].strip() for r in csv.DictReader(f)]
    truth = load_truth(args.truth) if args.truth else {}
    log_ids = access_log_ids(args.access_log)

    out: dict = {"manifest": str(manifest) if manifest_ids is not None else None,
                 "access_log_checked": log_ids is not None, "files": []}
    f1 = {}
    for path in files:
        rep = check_file(path, manifest_ids, args.tag, log_ids)
        rows = rep.pop("_rows")
        by_model: dict[str, list] = {}
        for r in rows:
            t = r.get("truth") or truth.get(r.get("id"))
            if t is not None:
                by_model.setdefault(r.get("model") or "?", []).append({"answer": r.get("answer"), "truth": t})
        if by_model:
            rep["metrics"] = {m: compute_metrics(sel) for m, sel in by_model.items()}
            missing = len(rows) - sum(len(s) for s in by_model.values())
            if missing:
                rep["problems"].append(f"{missing} line(s) have no truth: metrics cover only the rest")
            for m, met in rep["metrics"].items():
                f1[m] = met["f1_no_hardhat"]
        out["files"].append(rep)
        print(f"{path.name}: lines={rep['lines']} errors={rep['errors']} format={'OK' if rep['format_ok'] else 'FAIL'}"
              + "".join(f" | {m}: f1_no_hardhat={x['f1_no_hardhat']} status_agreement={x['status_agreement']}"
                        for m, x in rep.get("metrics", {}).items()), file=sys.stderr)
        for prob in rep["problems"]:
            print(f"  - {prob}", file=sys.stderr)
    if "baseline" in f1 and "trained" in f1:
        out["f1_gain"] = round(f1["trained"] - f1["baseline"], 3)
        out["targets"] = {"trained_f1_ge_0.800": f1["trained"] * 1000 >= 800,
                          "gain_ge_0.050": round(out["f1_gain"] * 1000) >= 50}
    text = json.dumps(out, ensure_ascii=False, indent=2)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(text + "\n", encoding="utf-8")
    print(text)
    sys.exit(0 if all(f["format_ok"] for f in out["files"]) else 1)


if __name__ == "__main__":
    main()

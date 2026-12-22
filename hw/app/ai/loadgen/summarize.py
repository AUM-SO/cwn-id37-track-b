#!/usr/bin/env python3
"""SiteGate · B11 · results/serving/loadgen_raw.jsonl (+ failover_timeline.json) -> results/serving/summary.json

    python3 ai/loadgen/summarize.py            # after loadgen.py c1 / c2 / c3 and failover.py

Definitions (homework README "นิยามที่ hw_checker ใช้", computed from loadgen_raw.jsonl only):
  * counted requests of a level = t_start in [level_start + 10 s, level_start + 70 s)
  * error = status != 200 (also timeout / no connection = status 0) · error_rate_pct = errors / counted * 100
  * p95_ms = nearest-rank on counted successful requests: xs sorted, xs[ceil(0.95 * len(xs)) - 1],
    latency_ms = t_end - t_start from the millisecond timestamps of the file
  * throughput_rps = counted successful / 60
  * pass = p95_ms <= 500 and error rate < 1 % (compared in integers)
  * capacity = the largest n among the levels that ran and passed, using run 1 only (every run is still listed)
  * failover: errors of the requests whose t_start (seconds after t0_utc) is in [0, 30) · [30, 40) · [40, 90);
    a request that started before 30 s but had not ended when the upstreams were stopped (stop_utc) counts in
    [30, 40); pass = no error in [40, 90). The failover run used = run 1 of config "failover" (--failover-run).
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

SLO = {"p95_latency_ms": 500, "error_rate_pct_lt": 1}
WARMUP_MS, MEASURE_MS = 10_000, 60_000


def results_dir() -> Path:
    return Path(os.environ.get("HW_RESULTS", Path(os.environ.get("HW_HOME", Path.home() / "hw")) / "results"))


def ms(s: str | None) -> int | None:
    if not s:
        return None
    dt = datetime.strptime(s, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
    return int(dt.timestamp()) * 1000 + dt.microsecond // 1000


def nearest_rank(xs: list[int], q: float) -> int | None:
    if not xs:
        return None
    xs = sorted(xs)
    return xs[max(1, math.ceil(q * len(xs))) - 1]


def is_error(r: dict) -> bool:
    return r.get("status") != 200 or r.get("error") is not None or r.get("t_end") is None


def load(path: Path) -> list[dict]:
    rows = []
    with path.open(encoding="utf-8") as f:
        for n, line in enumerate(f, 1):
            if not line.strip():
                continue
            try:
                r = json.loads(line)
            except ValueError:
                print(f"WARNING: {path}:{n} is not JSON, skipped", file=sys.stderr)
                continue
            r["_ts"], r["_te"] = ms(r.get("t_start")), ms(r.get("t_end"))
            rows.append(r)
    return rows


def level_summary(recs: list[dict], slo_p95: float, slo_err: float) -> dict:
    ls = ms(recs[0]["level_start"])
    lo, hi = ls + WARMUP_MS, ls + WARMUP_MS + MEASURE_MS
    counted = [r for r in recs if r["_ts"] is not None and lo <= r["_ts"] < hi]
    ok = [r for r in counted if not is_error(r)]
    errors = len(counted) - len(ok)
    p95 = nearest_rank([r["_te"] - r["_ts"] for r in ok], 0.95)
    passed = bool(counted) and p95 is not None and p95 <= slo_p95 and errors * 100 < slo_err * len(counted)
    return {"n": recs[0]["n"], "run": recs[0]["run"], "level_start": recs[0]["level_start"],
            "requests": len(counted), "errors": errors,
            "error_rate_pct": round(errors * 100 / len(counted), 3) if counted else None,
            "p95_ms": p95, "throughput_rps": round(len(ok) / (MEASURE_MS / 1000), 3), "pass": passed,
            "sent_total": len(recs)}


def summarize_config(rows: list[dict], cfg: str, slo_p95: float, slo_err: float) -> dict:
    groups: dict[tuple, list] = defaultdict(list)
    for r in rows:
        if r.get("config") == cfg:
            groups[(r["n"], r["run"])].append(r)
    levels = [level_summary(g, slo_p95, slo_err) for _, g in sorted(groups.items(), key=lambda kv: ms(kv[1][0]["level_start"]))]
    first = [lv for lv in levels if lv["run"] == 1]
    capacity = max([lv["n"] for lv in first if lv["pass"]], default=0)
    return {"capacity": capacity, "levels": levels}


def summarize_failover(rows: list[dict], timeline: dict | None, run: int) -> dict | None:
    recs = [r for r in rows if r.get("config") == "failover" and r.get("run") == run]
    if not recs:
        return None
    t0 = ms(timeline["t0_utc"]) if timeline and timeline.get("t0_utc") else ms(recs[0]["level_start"])
    stop = ms(timeline["stop_utc"]) if timeline and timeline.get("stop_utc") else t0 + 30_000
    win = {"0_30": 0, "30_40": 0, "40_90": 0}
    sent = {"0_30": 0, "30_40": 0, "40_90": 0}
    for r in recs:
        s = (r["_ts"] - t0) / 1000
        if s < 0 or s >= 90:
            continue
        if s < 30:
            key = "30_40" if (r["_te"] is None or r["_te"] > stop) else "0_30"
        elif s < 40:
            key = "30_40"
        else:
            key = "40_90"
        sent[key] += 1
        win[key] += is_error(r)
    return {"n_users": recs[0]["n"], "run": run,
            "errors_0_30": win["0_30"], "errors_30_40": win["30_40"], "errors_40_90": win["40_90"],
            "requests_0_30": sent["0_30"], "requests_30_40": sent["30_40"], "requests_40_90": sent["40_90"],
            "pass": win["40_90"] == 0 and sent["40_90"] > 0}


def main() -> None:
    res = results_dir() / "serving"
    ap = argparse.ArgumentParser(description="SiteGate: loadgen_raw.jsonl -> summary.json (nearest-rank)")
    ap.add_argument("--raw", type=Path, default=res / "loadgen_raw.jsonl")
    ap.add_argument("--timeline", type=Path, default=res / "failover_timeline.json")
    ap.add_argument("--out", type=Path, default=res / "summary.json")
    ap.add_argument("--failover-run", type=int, default=1)
    ap.add_argument("--slo-p95-ms", type=float, default=SLO["p95_latency_ms"])
    ap.add_argument("--slo-error-pct", type=float, default=SLO["error_rate_pct_lt"])
    args = ap.parse_args()

    rows = load(args.raw)
    timeline = json.loads(args.timeline.read_text(encoding="utf-8")) if args.timeline.exists() else None
    out: dict = {"slo": {"p95_latency_ms": args.slo_p95_ms, "error_rate_pct_lt": args.slo_error_pct,
                         "percentile": "nearest-rank", "warmup_s": 10, "measure_s": 60}}
    tags = {r.get("tag") for r in rows}
    if len(tags) == 1:
        out["tag"] = tags.pop()
    for cfg in ("c1", "c2", "c3"):
        out[cfg] = summarize_config(rows, cfg, args.slo_p95_ms, args.slo_error_pct)
    fo = summarize_failover(rows, timeline, args.failover_run)
    if fo is not None:
        cap3 = out["c3"]["capacity"]
        fo["n_users_expected"] = max(1, math.floor(cap3 * 0.5))
        if fo["n_users"] != fo["n_users_expected"]:
            print(f"WARNING: failover ran {fo['n_users']} users, max(1, floor(c3 capacity {cap3} x 0.5)) = "
                  f"{fo['n_users_expected']}", file=sys.stderr)
    out["failover"] = fo
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    for cfg in ("c1", "c2", "c3"):
        lv = out[cfg]["levels"]
        print(f"{cfg}: capacity={out[cfg]['capacity']} levels=" +
              " ".join(f"{x['n']}{'' if x['run'] == 1 else '#' + str(x['run'])}:{'P' if x['pass'] else 'F'}" for x in lv),
              file=sys.stderr)
    if fo:
        print(f"failover: n={fo['n_users']} errors 0-30={fo['errors_0_30']} 30-40={fo['errors_30_40']} "
              f"40-90={fo['errors_40_90']} -> {'PASS' if fo['pass'] else 'FAIL'}", file=sys.stderr)
    print(f"-> {args.out}", file=sys.stderr)


if __name__ == "__main__":
    main()

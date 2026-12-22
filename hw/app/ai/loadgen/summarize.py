#!/usr/bin/env python3
"""VoiceOfCustomer · B14 · results/serving/loadgen_raw.jsonl (+ failover_timeline.json) -> results/serving/summary.json

    python3 ai/loadgen/summarize.py            # after loadgen.py c1 / c2 / c3 and failover.py (run_load_failover.sh)

Definitions (homework README "การวัด Serving" · "นิยามที่ hw_checker ใช้", track B; problem 02 section 8), computed
from loadgen_raw.jsonl only (loadgen_levels.jsonl is read just for the windows of a shortened rehearsal):
  * counted requests of a level = t_start in [level_start + 10 s, level_start + 70 s) (may end after that window)
  * error = status != 200 (timeout / no connection = status 0) · an "error" text · t_end or t_first missing ·
            stream_broken (stream ended before "data: [DONE]") · completion_tokens missing or < 2
    error_rate_pct = counted errors / counted * 100
  * per successful request: ttft_ms = t_first - t_start ·
    speed_tps = (completion_tokens - 1) / max((t_end - t_first) in s, 0.001)   (integer milliseconds of the file)
  * nearest-rank on the counted successful requests: xs sorted, p(q) = xs[ceil(q * len(xs)) - 1]
    ttft_p95_ms = p(0.95) of ttft_ms · speed_p5_tps = p(0.05) of speed_tps
  * throughput_rps = counted successful / 60 · tokens_per_s = sum of completion_tokens of counted successful / 60
  * pass = ttft_p95_ms <= 2000 AND speed_p5_tps >= 15.0 AND error rate < 1 % (errors * 100 < 1 * counted: no rounding)
  * capacity of a configuration = the largest n among the levels of run 1 that passed (0 when none passed).
    Every run of a level is listed; a repeated level (run 2, 3 ...) never changes the capacity.
  * failover (config "failover", run 1 unless --failover-run): second 0 = t0_utc of failover_timeline.json
    (= level_start of that run). Requests by t_start in [0, 30) · [30, 40) · [40, 90) s; a request that started
    before second 30 but had not ended when the upstream was stopped (t_end null or t_end > stop_utc) belongs to
    [30, 40). errors_* and stream_broken_* per window; pass = errors_40_90 == 0.

Output keys (README "รูปแบบของไฟล์ผล"): slo · tag · c1 / c2 / c3 {capacity, levels[n, run, requests, error_rate_pct,
throughput_rps, pass, ttft_p95_ms, speed_p5_tps, tokens_per_s, + errors, stream_broken, level_start, sent_total]} ·
failover {n_users, errors_0_30, errors_30_40, errors_40_90, pass, stream_broken_0_30, stream_broken_30_40,
stream_broken_40_90, + requests_* , run, t0_utc, stop_utc, n_users_expected}.
Standard library only (also used by failover.py and test_summarize.py).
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

SLO_TTFT_P95_MS = 2000          # problem 02 section 8
SLO_SPEED_P5_TPS = 15.0
SLO_ERROR_PCT = 1.0
WARMUP_S, MEASURE_S = 10.0, 60.0
FAILOVER_KILL_S, FAILOVER_SETTLE_S, FAILOVER_END_S = 30, 40, 90
CONFIGS = ("c1", "c2", "c3")
WINDOWS = ("0_30", "30_40", "40_90")


def results_dir() -> Path:
    return Path(os.environ.get("HW_RESULTS", Path(os.environ.get("HW_HOME", Path.home() / "hw")) / "results"))


# ---------------------------------------------------------------- parsing
def ms(s: str | None) -> int | None:
    """UTC ISO 8601 with milliseconds ("2026-12-20T08:15:30.123Z") -> integer milliseconds since the epoch"""
    if not s:
        return None
    try:
        dt = datetime.strptime(s, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
    except ValueError:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp()) * 1000 + dt.microsecond // 1000


def iso(t: int | None) -> str | None:
    if t is None:
        return None
    return datetime.fromtimestamp(t // 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S") + f".{t % 1000:03d}Z"


def prepare(r: dict) -> dict:
    """adds the integer milliseconds _ts / _tf / _te (from t_start / t_first / t_end) to one raw record"""
    r["_ts"], r["_tf"], r["_te"] = ms(r.get("t_start")), ms(r.get("t_first")), ms(r.get("t_end"))
    return r


def load(path: Path) -> list[dict]:
    rows = []
    if not path.exists():
        return rows
    with path.open(encoding="utf-8") as f:
        for n, line in enumerate(f, 1):
            if not line.strip():
                continue
            try:
                r = json.loads(line)
            except ValueError:
                print(f"WARNING: {path}:{n} is not JSON, skipped", file=sys.stderr)
                continue
            try:
                rows.append(prepare(r))
            except (TypeError, ValueError) as exc:
                print(f"WARNING: {path}:{n} has a bad time ({exc}), skipped", file=sys.stderr)
    return rows


def load_levels(path: Path) -> dict[tuple, dict]:
    """(config, n, run) -> line of loadgen_levels.jsonl (warmup_s / measure_s of that level)"""
    out: dict[tuple, dict] = {}
    if not path.exists():
        return out
    with path.open(encoding="utf-8") as f:
        for line in f:
            try:
                r = json.loads(line)
                out[(r["config"], int(r["n"]), int(r["run"]))] = r
            except (ValueError, KeyError, TypeError):
                continue
    return out


# ---------------------------------------------------------------- per request
def nearest_rank(xs: list, q: float):
    if not xs:
        return None
    xs = sorted(xs)
    return xs[max(1, math.ceil(q * len(xs))) - 1]


def is_error(r: dict) -> bool:
    ct = r.get("completion_tokens")
    return (r.get("status") != 200 or r.get("error") is not None or r.get("_te") is None or r.get("_tf") is None
            or bool(r.get("stream_broken")) or not isinstance(ct, int) or isinstance(ct, bool) or ct < 2)


def ttft_ms(r: dict) -> int:
    return r["_tf"] - r["_ts"]


def speed_tps(r: dict) -> float:
    return (r["completion_tokens"] - 1) / max((r["_te"] - r["_tf"]) / 1000, 0.001)


# ---------------------------------------------------------------- capacity levels
def level_summary(recs: list[dict], warmup_s: float = WARMUP_S, measure_s: float = MEASURE_S,
                  slo_ttft: float = SLO_TTFT_P95_MS, slo_speed: float = SLO_SPEED_P5_TPS,
                  slo_err: float = SLO_ERROR_PCT) -> dict:
    first = recs[0]
    ls = ms(first["level_start"])
    lo = ls + round(warmup_s * 1000)
    hi = lo + round(measure_s * 1000)
    counted = [r for r in recs if r["_ts"] is not None and lo <= r["_ts"] < hi]
    ok = [r for r in counted if not is_error(r)]
    errors = len(counted) - len(ok)
    ttft = nearest_rank([ttft_ms(r) for r in ok], 0.95)
    speed = nearest_rank([speed_tps(r) for r in ok], 0.05)
    passed = (bool(counted) and ttft is not None and ttft <= slo_ttft and speed is not None and speed >= slo_speed
              and errors * 100 < slo_err * len(counted))
    out = {"n": first["n"], "run": first["run"], "level_start": first["level_start"],
           "requests": len(counted), "errors": errors,
           "error_rate_pct": round(errors * 100 / len(counted), 3) if counted else None,
           "ttft_p95_ms": ttft, "speed_p5_tps": round(speed, 3) if speed is not None else None,
           "tokens_per_s": round(sum(r["completion_tokens"] for r in ok) / measure_s, 3),
           "throughput_rps": round(len(ok) / measure_s, 3),
           "stream_broken": sum(1 for r in counted if r.get("stream_broken")),
           "pass": passed, "sent_total": len(recs)}
    if (warmup_s, measure_s) != (WARMUP_S, MEASURE_S):
        out["warmup_s"], out["measure_s"] = warmup_s, measure_s
    return out


def summarize_config(rows: list[dict], cfg: str, slo_ttft: float = SLO_TTFT_P95_MS,
                     slo_speed: float = SLO_SPEED_P5_TPS, slo_err: float = SLO_ERROR_PCT,
                     levels_meta: dict | None = None) -> dict:
    groups: dict[tuple, list] = defaultdict(list)
    for r in rows:
        if r.get("config") == cfg:
            groups[(int(r["n"]), int(r.get("run") or 1))].append(r)
    levels = []
    for (n, run), g in sorted(groups.items(), key=lambda kv: (ms(kv[1][0]["level_start"]), kv[0])):
        meta = (levels_meta or {}).get((cfg, n, run), {})
        levels.append(level_summary(g, float(meta.get("warmup_s", WARMUP_S)), float(meta.get("measure_s", MEASURE_S)),
                                    slo_ttft, slo_speed, slo_err))
    first = [lv for lv in levels if lv["run"] == 1]
    capacity = max([lv["n"] for lv in first if lv["pass"]], default=0)
    return {"capacity": capacity, "levels": levels}


# ---------------------------------------------------------------- failover
def failover_window(r: dict, t0: int, stop: int | None) -> str | None:
    """window key of one failover request, None when t_start is outside [0, 90) s"""
    s = r["_ts"] - t0
    if s < 0 or s >= FAILOVER_END_S * 1000:
        return None
    if s < FAILOVER_KILL_S * 1000:
        if stop is not None and (r["_te"] is None or r["_te"] > stop):
            return "30_40"                      # started before 30 s, not ended when the upstream was stopped
        return "0_30"
    return "30_40" if s < FAILOVER_SETTLE_S * 1000 else "40_90"


def failover_counts(recs: list[dict], t0: int, stop: int | None) -> dict:
    req = dict.fromkeys(WINDOWS, 0)
    err = dict.fromkeys(WINDOWS, 0)
    brk = dict.fromkeys(WINDOWS, 0)
    for r in recs:
        if r.get("_ts") is None:
            continue
        key = failover_window(r, t0, stop)
        if key is None:
            continue
        req[key] += 1
        err[key] += is_error(r)
        brk[key] += bool(r.get("stream_broken"))
    out = {}
    for w in WINDOWS:
        out[f"errors_{w}"] = err[w]
    for w in WINDOWS:
        out[f"stream_broken_{w}"] = brk[w]
    for w in WINDOWS:
        out[f"requests_{w}"] = req[w]
    return out


def summarize_failover(rows: list[dict], timeline: dict | None, run: int | None = None) -> dict | None:
    fo = [r for r in rows if r.get("config") == "failover"]
    if not fo:
        return None
    runs = sorted({int(r.get("run") or 1) for r in fo})
    use = run if run is not None else runs[0]           # hw_checker uses the first run
    recs = [r for r in fo if int(r.get("run") or 1) == use]
    if not recs:
        print(f"WARNING: no failover record with run {use} (runs in the file: {runs})", file=sys.stderr)
        return None
    t0 = ms(recs[0]["level_start"])
    stop = None
    if timeline and timeline.get("t0_utc") and ms(timeline["t0_utc"]) == t0:
        stop = ms(timeline.get("stop_utc"))
        if stop is None:
            print("WARNING: failover_timeline.json has no stop_utc: the kill did not happen", file=sys.stderr)
    else:
        print(f"WARNING: failover_timeline.json does not belong to failover run {use} (t0 {iso(t0)}): "
              f"stop time unknown, requests in flight at second 30 are not moved to [30, 40)", file=sys.stderr)
    out = {"n_users": int(recs[0]["n"]), "run": use, "runs_in_file": runs, "t0_utc": iso(t0), "stop_utc": iso(stop),
           "stop_offset_s": round((stop - t0) / 1000, 3) if stop is not None else None}
    out.update(failover_counts(recs, t0, stop))
    out["pass"] = out["errors_40_90"] == 0
    if out["requests_40_90"] == 0:
        print("WARNING: failover has no request that started in [40, 90) s: the test did not really run", file=sys.stderr)
    return out


# ---------------------------------------------------------------- main
def build_summary(rows: list[dict], timeline: dict | None, levels_meta: dict | None = None,
                  failover_run: int | None = None, slo_ttft: float = SLO_TTFT_P95_MS,
                  slo_speed: float = SLO_SPEED_P5_TPS, slo_err: float = SLO_ERROR_PCT) -> dict:
    out: dict = {"slo": {"ttft_p95_ms_le": slo_ttft, "speed_p5_tps_ge": slo_speed, "error_rate_pct_lt": slo_err,
                         "percentile": "nearest-rank", "warmup_s": WARMUP_S, "measure_s": MEASURE_S,
                         "max_tokens": 16, "capacity_uses_run": 1}}
    tags = sorted({str(r.get("tag")) for r in rows})
    out["tag"] = tags[0] if len(tags) == 1 else tags
    if len(tags) > 1:
        print(f"WARNING: loadgen_raw.jsonl has more than one tag: {tags}", file=sys.stderr)
    for cfg in CONFIGS:
        out[cfg] = summarize_config(rows, cfg, slo_ttft, slo_speed, slo_err, levels_meta)
    fo = summarize_failover(rows, timeline, failover_run)
    if fo is not None:
        cap3 = out["c3"]["capacity"]
        fo["n_users_expected"] = max(1, math.floor(cap3 * 0.5))
        if fo["n_users"] != fo["n_users_expected"]:
            print(f"WARNING: failover ran {fo['n_users']} users, max(1, floor(c3 capacity {cap3} x 0.5)) = "
                  f"{fo['n_users_expected']}", file=sys.stderr)
    out["failover"] = fo
    return out


def main() -> None:
    res = results_dir() / "serving"
    ap = argparse.ArgumentParser(description="VoiceOfCustomer: loadgen_raw.jsonl -> summary.json (track B, nearest-rank)")
    ap.add_argument("--raw", type=Path, default=res / "loadgen_raw.jsonl")
    ap.add_argument("--levels", type=Path, default=None, help="default: <raw dir>/loadgen_levels.jsonl")
    ap.add_argument("--timeline", type=Path, default=None, help="default: <raw dir>/failover_timeline.json")
    ap.add_argument("--out", type=Path, default=None, help="default: <raw dir>/summary.json")
    ap.add_argument("--failover-run", type=int, default=None, help="default: the first run (what hw_checker uses)")
    ap.add_argument("--slo-ttft-p95-ms", type=float, default=SLO_TTFT_P95_MS)
    ap.add_argument("--slo-speed-p5-tps", type=float, default=SLO_SPEED_P5_TPS)
    ap.add_argument("--slo-error-pct", type=float, default=SLO_ERROR_PCT)
    args = ap.parse_args()
    d = args.raw.parent
    levels_path = args.levels or d / "loadgen_levels.jsonl"
    timeline_path = args.timeline or d / "failover_timeline.json"
    out_path = args.out or d / "summary.json"

    if not args.raw.exists():
        sys.exit(f"ERROR: {args.raw} not found: run loadgen.py first")
    rows = load(args.raw)
    timeline = json.loads(timeline_path.read_text(encoding="utf-8")) if timeline_path.exists() else None
    meta = load_levels(levels_path)
    short = sorted({k for k, v in meta.items() if (float(v.get("warmup_s", WARMUP_S)), float(v.get("measure_s", MEASURE_S)))
                    != (WARMUP_S, MEASURE_S)})
    if short:
        print(f"WARNING: shortened rehearsal levels (not the fixed protocol): {short}", file=sys.stderr)
    out = build_summary(rows, timeline, meta, args.failover_run, args.slo_ttft_p95_ms, args.slo_speed_p5_tps,
                        args.slo_error_pct)
    # cross-check against the statistics loadgen.py computed while it ran (same definitions)
    for cfg in CONFIGS:
        for lv in out[cfg]["levels"]:
            m = meta.get((cfg, lv["n"], lv["run"]))
            if m and (m.get("requests"), m.get("errors"), m.get("ttft_p95_ms")) != (lv["requests"], lv["errors"], lv["ttft_p95_ms"]):
                print(f"WARNING: {cfg} n={lv['n']} run={lv['run']}: loadgen_levels.jsonl says requests={m.get('requests')} "
                      f"errors={m.get('errors')} ttft_p95={m.get('ttft_p95_ms')}, raw gives {lv['requests']} / "
                      f"{lv['errors']} / {lv['ttft_p95_ms']} (the raw file is what counts)", file=sys.stderr)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    for cfg in CONFIGS:
        lv = out[cfg]["levels"]
        print(f"{cfg}: capacity={out[cfg]['capacity']} levels=" +
              " ".join(f"{x['n']}{'' if x['run'] == 1 else '#' + str(x['run'])}:{'P' if x['pass'] else 'F'}" for x in lv),
              file=sys.stderr)
    fo = out["failover"]
    if fo:
        print(f"failover: n={fo['n_users']} (expected {fo['n_users_expected']}) run={fo['run']} errors "
              f"0-30={fo['errors_0_30']} 30-40={fo['errors_30_40']} 40-90={fo['errors_40_90']} · stream_broken "
              f"{fo['stream_broken_0_30']}/{fo['stream_broken_30_40']}/{fo['stream_broken_40_90']} -> "
              f"{'PASS' if fo['pass'] else 'FAIL'}", file=sys.stderr)
    print(f"-> {out_path}", file=sys.stderr)


if __name__ == "__main__":
    main()

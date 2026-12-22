#!/usr/bin/env python3
"""SiteGate · B11 · failover test of configuration c3 (track A), run ON the rented machine after the c3 capacity run.

    echo failover > ~/hw/PHASE
    ai/serve/cluster.sh start c3                       # all 8 servers up
    python3 ai/loadgen/failover.py                     # N_f from the c3 capacity in loadgen_raw.jsonl
    python3 ai/loadgen/summarize.py

Protocol (homework README, "Failover"):
  * N_f = max(1, floor(capacity of c3 x 0.5)) closed-loop users (think time 0, ORDER[(u + j) % len] like loadgen),
    90 s, no warm-up; second 0 = t0 = when the users start
  * at second 30 (+-2 s): "cluster.sh kill-gpu1" SIGKILLs every server of GPU 1 (127.0.0.1:8201-8204) at once.
    NGINX and GPU 0 keep running; nothing is restarted before second 90.
  * after second 90 (and after the last request ended) the system is brought back with "cluster.sh start c3"
    (--no-restart skips it: restart_utc = null)
  * every request -> loadgen_raw.jsonl with config "failover", n = N_f, level_start = t0
  * pass = no error among the requests that started in [40, 90) s
Writes results/serving/failover_timeline.json:
  tag, t0_utc, stop_utc (KILLED_UTC printed by cluster.sh just before the kill), restart_utc, stopped_upstreams,
  n_users, plus run, the error count of each window and the nginx_error.log lines about the GPU 1 upstreams
  in [stop - 1 s, stop + 10 s] (evidence the README asks for).
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import subprocess
import sys
import threading
import time
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from loadgen import (DEFAULT_URL, TIMEOUT_S, RawWriter, Target, check_phase, hw_home, is_error,  # noqa: E402
                     iso_ms, load_items, next_run, now_ms, parse_iso_ms, preflight, read_api_key,
                     resolve_tag, results_dir, run_closed_loop)
from summarize import load as load_raw, summarize_config  # noqa: E402

DURATION_S = 90
KILL_AT_S = 30
CLUSTER_SH = HERE.parent / "serve" / "cluster.sh"
NGINX_ERR_TIME = re.compile(r"^(\d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2}) ")


def c3_capacity(raw: Path) -> int:
    if not raw.exists():
        sys.exit(f"ERROR: {raw} not found: run loadgen.py --config c3 first, or give --n-users")
    cfg = summarize_config(load_raw(raw), "c3", 500, 1)
    if not cfg["levels"]:
        sys.exit("ERROR: no c3 level in loadgen_raw.jsonl: run loadgen.py --config c3 first, or give --n-users")
    return cfg["capacity"]


def nginx_error_evidence(path: Path, stop_ms: int, ports: list[str]) -> list[str]:
    """error_log lines about the stopped upstreams within [stop - 1 s, stop + 10 s] (error_log has 1 s precision,
    in the machine's local time zone)"""
    if not path.exists() or not ports:
        return []
    pat = re.compile(r"127\.0\.0\.1:(" + "|".join(re.escape(p) for p in ports) + r")\b")
    hits = []
    with path.open(encoding="utf-8", errors="replace") as f:
        for line in f:
            m = NGINX_ERR_TIME.match(line)
            if not m or not pat.search(line):
                continue
            t = datetime.strptime(m.group(1), "%Y/%m/%d %H:%M:%S").timestamp() * 1000   # local time
            if stop_ms - 1000 <= t <= stop_ms + 11000:
                hits.append(line.rstrip()[:400])
    return hits[:20]


def main() -> None:
    res = results_dir() / "serving"
    ap = argparse.ArgumentParser(description="SiteGate failover test: c3, N_f users, kill GPU 1 at second 30")
    ap.add_argument("--nonce", default=os.environ.get("NONCE"))
    ap.add_argument("--tag", default=None)
    ap.add_argument("--n-users", type=int, default=None, help="default: max(1, floor(c3 capacity x 0.5))")
    ap.add_argument("--hidden-dir", type=Path, default=Path(os.environ.get("HIDDEN_EVAL", hw_home() / "hidden_eval")))
    ap.add_argument("--manifest", type=Path, default=None)
    ap.add_argument("--url", default=DEFAULT_URL)
    ap.add_argument("--raw", type=Path, default=res / "loadgen_raw.jsonl")
    ap.add_argument("--timeline", type=Path, default=res / "failover_timeline.json")
    ap.add_argument("--nginx-error-log", type=Path, default=res / "nginx_error.log")
    ap.add_argument("--cluster", default=os.environ.get("CLUSTER_SH", str(CLUSTER_SH)),
                    help="cluster.sh (kill-gpu1 / start c3); a test can point this to a stand-in")
    ap.add_argument("--duration-s", type=float, default=DURATION_S)
    ap.add_argument("--kill-at-s", type=float, default=KILL_AT_S)
    ap.add_argument("--no-restart", action="store_true", help="do not run 'cluster.sh start c3' after second 90")
    ap.add_argument("--key-file", default=None)
    args = ap.parse_args()

    if not args.nonce:
        sys.exit("ERROR: NONCE is required (env NONCE or --nonce)")
    check_phase("failover")
    tag = resolve_tag(args.tag, args.nonce)
    n_users = args.n_users
    if n_users is None:
        cap = c3_capacity(args.raw)
        n_users = max(1, math.floor(cap * 0.5))
        print(f"[failover] c3 capacity = {cap} -> N_f = {n_users}", file=sys.stderr)
    items = load_items(args.hidden_dir, args.manifest or args.hidden_dir / "manifest.csv", args.nonce)
    target = Target(args.url, read_api_key(args.key_file), TIMEOUT_S)
    preflight(target)

    run = next_run(args.raw, "failover", n_users)
    writer = RawWriter(args.raw)
    t0 = now_ms() + 300
    stop_at = t0 + int(args.duration_s * 1000)
    base = {"tag": tag, "config": "failover", "n": n_users, "run": run, "level_start": iso_ms(t0)}
    kill: dict = {"stop_ms": None, "ports": [], "output": None}
    live = {"0_30": [0, 0], "30_40": [0, 0], "40_90": [0, 0]}
    lock = threading.Lock()

    def on_record(rec: dict) -> None:
        s = (rec["_t_start_ms"] - t0) / 1000
        key = "0_30" if s < 30 else "30_40" if s < 40 else "40_90"
        with lock:
            live[key][0] += 1
            live[key][1] += is_error(rec)

    def killer() -> None:
        while (wait := t0 + int(args.kill_at_s * 1000) - now_ms()) > 0:
            time.sleep(min(wait, 20) / 1000)
        t_call = now_ms()
        p = subprocess.run(["bash", args.cluster, "kill-gpu1"], capture_output=True, text=True)
        kill["output"] = (p.stdout + p.stderr).strip()[-2000:]
        m = re.search(r"KILLED_UTC=(\S+)\s+KILLED_PORTS=(\S+)", p.stdout)
        if p.returncode == 0 and m:
            kill["stop_ms"] = parse_iso_ms(m.group(1))
            kill["ports"] = [x for x in m.group(2).split(",") if x]
        else:
            kill["stop_ms"] = None
            print(f"\n[failover] ERROR: kill-gpu1 failed (exit {p.returncode}, called at {iso_ms(t_call)}):\n"
                  f"{kill['output']}", file=sys.stderr)

    def ticker() -> None:
        while now_ms() < stop_at:
            time.sleep(5)
            with lock:
                txt = " ".join(f"[{k}] {v[1]}/{v[0]}" for k, v in live.items())
            print(f"[failover {iso_ms(now_ms())}] t={(now_ms() - t0) / 1000:5.1f}s errors/requests {txt}",
                  file=sys.stderr, flush=True)

    print(f"[failover] n_users={n_users} run={run} t0={iso_ms(t0)} kill at +{args.kill_at_s:g}s "
          f"duration {args.duration_s:g}s -> {args.raw}", file=sys.stderr, flush=True)
    th_kill = threading.Thread(target=killer, daemon=True)
    th_tick = threading.Thread(target=ticker, daemon=True)
    th_kill.start()
    th_tick.start()
    run_closed_loop(target, items, n_users, t0, stop_at, base, writer, on_record=on_record)
    th_kill.join()
    writer.close()

    restart_ms = None
    if not args.no_restart:
        print("[failover] second 90 passed: cluster.sh start c3 ...", file=sys.stderr, flush=True)
        p = subprocess.run(["bash", args.cluster, "start", "c3"], capture_output=True, text=True)
        if p.returncode == 0:
            restart_ms = now_ms()
        else:
            print(f"[failover] WARNING: restart failed (exit {p.returncode}):\n{(p.stdout + p.stderr)[-1500:]}",
                  file=sys.stderr)

    stop_ms = kill["stop_ms"]
    evidence = nginx_error_evidence(args.nginx_error_log, stop_ms, kill["ports"]) if stop_ms else []
    timeline = {
        "tag": tag,
        "t0_utc": iso_ms(t0),
        "stop_utc": iso_ms(stop_ms),
        "restart_utc": iso_ms(restart_ms),
        "stopped_upstreams": [f"127.0.0.1:{p}" for p in kill["ports"]],
        "n_users": n_users,
        "run": run,
        "duration_s": args.duration_s,
        "stop_offset_s": round((stop_ms - t0) / 1000, 3) if stop_ms else None,
        "windows": {k: {"requests": v[0], "errors": v[1]} for k, v in live.items()},
        "nginx_error_log_lines": evidence,
    }
    args.timeline.parent.mkdir(parents=True, exist_ok=True)
    args.timeline.write_text(json.dumps(timeline, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    ok_time = stop_ms is not None and abs((stop_ms - t0) / 1000 - KILL_AT_S) <= 2
    print(f"[failover] stop at +{timeline['stop_offset_s']}s ({'within' if ok_time else 'OUTSIDE'} 30 +- 2 s) · "
          f"nginx_error.log lines about GPU 1 within 10 s: {len(evidence)} · errors in [40, 90): "
          f"{live['40_90'][1]} (pass needs 0; summarize.py gives the official windows) -> {args.timeline}",
          file=sys.stderr)


if __name__ == "__main__":
    main()

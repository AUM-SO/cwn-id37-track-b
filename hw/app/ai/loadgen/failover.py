#!/usr/bin/env python3
"""VoiceOfCustomer · B14 · failover test of configuration c3 (track B), run ON the rented machine after the c3 capacity run.

    echo failover > ~/hw/PHASE
    ai/serve/cluster.sh start c3                       # both replicas up: 8001 (GPU 0) + 8002 (GPU 1) behind NGINX :8080
    python3 ai/loadgen/failover.py                     # N_f from the c3 capacity in loadgen_raw.jsonl
    python3 ai/loadgen/summarize.py

Protocol (homework README "การวัด Serving" -> "Failover", track B):
  * N_f = max(1, floor(capacity of c3 x 0.5)) closed-loop streaming users, exactly like loadgen.py (think time 0,
    request j of user u = ORDER[(u + j) % len], same body, timeout 60 s to the last chunk), 90 s, NO warm-up;
    second 0 = t0 = the instant every user starts
  * at second 30 (+-2 s): "cluster.sh kill-gpu1" SIGKILLs the replica 127.0.0.1:8002 and the EngineCore of GPU 1 at
    once. NGINX and GPU 0 (8001) keep running; nothing is restarted before second 90.
  * after second 90 and after the last request ended, "cluster.sh start c3" brings the system back
    (--no-restart skips it: restart_utc = null)
  * every request -> loadgen_raw.jsonl with config "failover", n = N_f, run, level_start = t0
  * counting (summarize.py is the official one): errors and stream_broken of the requests by t_start in [0, 30) ·
    [30, 40) · [40, 90) s; started before 30 s but not ended at stop_utc -> [30, 40). pass = no error in [40, 90).
Writes results/serving/failover_timeline.json:
  tag, t0_utc, stop_utc (KILLED_UTC printed by cluster.sh at the kill), restart_utc (when "start c3" was called after
  second 90), stopped_upstreams (["127.0.0.1:8002"]), n_users, plus run, the windows and the nginx_error.log lines
  about the stopped upstream within [stop - 1 s, stop + 10 s] (evidence the README asks for, K11).

cluster.sh prints one line "KILLED_GPU=1 KILLED_UTC=<iso ms> KILLED_PORTS=<ports>". The ports may be one value, a
comma separated or a space separated list, quoted or not: parse_kill_output() accepts every form (tested in
test_summarize.py).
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
from loadgen import (DEFAULT_NONCE, DEFAULT_URL, TIMEOUT_S, RawWriter, Target, check_phase, hw_home,  # noqa: E402
                     iso_ms, load_items, next_run, now_ms, parse_iso_ms, prepare_workers, preflight, read_api_key,
                     resolve_tag, results_dir, run_closed_loop)
import summarize  # noqa: E402

DURATION_S = 90
KILL_AT_S = 30
KILL_TOLERANCE_S = 2
CLUSTER_SH = HERE.parent / "serve" / "cluster.sh"
NGINX_ERR_TIME = re.compile(r"^(\d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2}) ")
KILL_LINE = re.compile(r"KILLED_UTC=(\S+)\s+KILLED_PORTS=(?:\"([^\"]*)\"|'([^']*)'|([^\r\n]*))")


def parse_ports(value: str) -> list[str]:
    """'8002' · '8002,8003' · '8002 8003' · '"8002, 8003"' -> ['8002', '8003'] (order kept, duplicates dropped)"""
    out: list[str] = []
    for p in re.split(r"[\s,]+", value.strip().strip("\"'")):
        p = p.strip()
        if not p:
            continue
        if not p.isdigit():
            raise ValueError(f"not a port number: {p!r}")
        if p not in out:
            out.append(p)
    return out


def parse_kill_output(stdout: str) -> tuple[str, list[str]] | None:
    """(KILLED_UTC, [ports]) from the LAST "KILLED_UTC=... KILLED_PORTS=..." line of cluster.sh kill-gpu1,
    None when there is no such line. KILLED_PORTS may be quoted and comma or space separated."""
    found = None
    for line in stdout.splitlines():
        m = KILL_LINE.search(line)
        if m:
            quoted = m.group(2) if m.group(2) is not None else m.group(3)
            if quoted is not None:
                found = (m.group(1), parse_ports(quoted))
            else:                               # unquoted: the port numbers up to the first other word
                ports = []
                for tok in re.split(r"[\s,]+", m.group(4).strip()):
                    if not tok.isdigit():
                        break
                    ports.append(tok)
                found = (m.group(1), parse_ports(",".join(ports)))
    return found


def c3_capacity(raw: Path) -> int:
    if not raw.exists():
        sys.exit(f"ERROR: {raw} not found: run loadgen.py --config c3 first, or give --n-users")
    levels = summarize.load_levels(raw.parent / "loadgen_levels.jsonl")
    cfg = summarize.summarize_config(summarize.load(raw), "c3", levels_meta=levels)
    if not cfg["levels"]:
        sys.exit("ERROR: no c3 level in loadgen_raw.jsonl: run loadgen.py --config c3 first, or give --n-users")
    return cfg["capacity"]


def n_users_from_capacity(cap: int) -> int:
    return max(1, math.floor(cap * 0.5))


def nginx_error_evidence(path: Path, stop_ms: int, ports: list[str]) -> list[str]:
    """error_log lines about the stopped upstreams within [stop - 1 s, stop + 10 s] (error_log has 1 s precision and
    uses the machine's local time zone)"""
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
    ap = argparse.ArgumentParser(description="VoiceOfCustomer failover test (track B): c3, N_f streaming users, "
                                             "kill GPU 1 (8002) at second 30")
    ap.add_argument("--nonce", default=os.environ.get("NONCE") or DEFAULT_NONCE)
    ap.add_argument("--tag", default=None, help="default: $STUDENT_TAG or hw-37b-<nonce6>")
    ap.add_argument("--n-users", type=int, default=None, help="default: max(1, floor(c3 capacity x 0.5))")
    ap.add_argument("--hidden-dir", type=Path, default=Path(os.environ.get("HIDDEN_EVAL", hw_home() / "hidden_eval")))
    ap.add_argument("--manifest", type=Path, default=None)
    ap.add_argument("--url", default=DEFAULT_URL)
    ap.add_argument("--raw", type=Path, default=res / "loadgen_raw.jsonl")
    ap.add_argument("--timeline", type=Path, default=None, help="default: <raw dir>/failover_timeline.json")
    ap.add_argument("--nginx-error-log", type=Path, default=None, help="default: <raw dir>/nginx_error.log")
    ap.add_argument("--cluster", default=os.environ.get("CLUSTER_SH", str(CLUSTER_SH)),
                    help="cluster.sh (kill-gpu1 / start c3); a rehearsal can point this to a stand-in")
    ap.add_argument("--duration-s", type=float, default=DURATION_S, help="rehearsal only")
    ap.add_argument("--kill-at-s", type=float, default=KILL_AT_S, help="rehearsal only")
    ap.add_argument("--no-restart", action="store_true", help="do not run 'cluster.sh start c3' after second 90")
    ap.add_argument("--procs", type=int, default=None)
    ap.add_argument("--key-file", default=None)
    ap.add_argument("--no-preflight", action="store_true")
    ap.add_argument("--no-verify-sha", action="store_true")
    args = ap.parse_args()
    timeline_path = args.timeline or args.raw.parent / "failover_timeline.json"
    err_log = args.nginx_error_log or args.raw.parent / "nginx_error.log"
    if (args.duration_s, args.kill_at_s) != (DURATION_S, KILL_AT_S):
        print("WARNING: --duration-s / --kill-at-s differ from the protocol (90 s, kill at 30 s): rehearsal only",
              file=sys.stderr)

    check_phase("failover")
    tag = resolve_tag(args.tag, args.nonce)
    n_users = args.n_users
    if n_users is None:
        cap = c3_capacity(args.raw)
        n_users = n_users_from_capacity(cap)
        print(f"[failover] c3 capacity = {cap} -> N_f = max(1, floor({cap} x 0.5)) = {n_users}", file=sys.stderr)
    if n_users < 1:
        sys.exit("ERROR: --n-users must be >= 1")
    items = load_items(args.hidden_dir, args.manifest or args.hidden_dir / "manifest.csv", args.nonce,
                       verify_sha=not args.no_verify_sha)
    target = Target(args.url, read_api_key(args.key_file), TIMEOUT_S)
    if not args.no_preflight:
        preflight(target)

    run = next_run(args.raw, "failover", n_users)
    procs = prepare_workers(n_users, args.procs)       # before t0: starting the workers must not delay second 0
    writer = RawWriter(args.raw)
    t0 = now_ms() + 300
    stop_at = t0 + round(args.duration_s * 1000)
    kill_due = t0 + round(args.kill_at_s * 1000)
    base = {"tag": tag, "config": "failover", "n": n_users, "run": run, "level_start": iso_ms(t0)}
    kill: dict = {"stop_ms": None, "ports": [], "output": None, "called_ms": None}
    live = {w: [0, 0, 0] for w in summarize.WINDOWS}     # requests, errors, stream_broken (by t_start only)
    lock = threading.Lock()

    def on_record(rec: dict) -> None:
        s = (rec["_t_start_ms"] - t0) / 1000
        key = "0_30" if s < 30 else "30_40" if s < 40 else "40_90"
        r = summarize.prepare(dict(rec))
        with lock:
            live[key][0] += 1
            live[key][1] += summarize.is_error(r)
            live[key][2] += bool(rec.get("stream_broken"))

    def killer() -> None:
        while (wait := kill_due - now_ms()) > 0:
            time.sleep(min(wait, 20) / 1000)
        kill["called_ms"] = now_ms()
        p = subprocess.run(["bash", args.cluster, "kill-gpu1"], capture_output=True, text=True)
        kill["output"] = (p.stdout + p.stderr).strip()[-2000:]
        parsed = parse_kill_output(p.stdout)
        if p.returncode == 0 and parsed:
            kill["stop_ms"] = parse_iso_ms(parsed[0])
            kill["ports"] = parsed[1]
        else:
            print(f"\n[failover] ERROR: kill-gpu1 failed (exit {p.returncode}, called at {iso_ms(kill['called_ms'])}):\n"
                  f"{kill['output']}", file=sys.stderr)

    def ticker() -> None:
        while now_ms() < stop_at:
            time.sleep(5)
            with lock:
                txt = " ".join(f"[{k}] {v[1]}/{v[0]} broken {v[2]}" for k, v in live.items())
            print(f"[failover {iso_ms(now_ms())}] t={(now_ms() - t0) / 1000:5.1f}s errors/requests {txt}",
                  file=sys.stderr, flush=True)

    print(f"[failover] tag={tag} n_users={n_users} ({procs} proc) run={run} t0={iso_ms(t0)} kill at "
          f"+{args.kill_at_s:g}s duration {args.duration_s:g}s -> {args.raw}", file=sys.stderr, flush=True)
    th_kill = threading.Thread(target=killer, daemon=True)
    th_tick = threading.Thread(target=ticker, daemon=True)
    th_kill.start()
    th_tick.start()
    try:
        records = run_closed_loop(target, items, n_users, t0, stop_at, base, writer, on_record=on_record,
                                  procs=args.procs)
    finally:
        th_kill.join()
        writer.close()

    restart_ms = None
    if not args.no_restart:
        restart_ms = now_ms()                          # second 90 has passed and every request has ended
        print(f"[failover] {iso_ms(restart_ms)}: cluster.sh start c3 ...", file=sys.stderr, flush=True)
        p = subprocess.run(["bash", args.cluster, "start", "c3"], capture_output=True, text=True)
        if p.returncode != 0:
            print(f"[failover] WARNING: restart failed (exit {p.returncode}):\n{(p.stdout + p.stderr)[-1500:]}",
                  file=sys.stderr)

    stop_ms = kill["stop_ms"]
    recs = [summarize.prepare({k: v for k, v in r.items() if not k.startswith("_")}) for r in records]
    windows = summarize.failover_counts(recs, t0, stop_ms)
    evidence = nginx_error_evidence(err_log, stop_ms, kill["ports"]) if stop_ms else []
    timeline = {
        "tag": tag,
        "t0_utc": iso_ms(t0),
        "stop_utc": iso_ms(stop_ms),
        "restart_utc": iso_ms(restart_ms),
        "stopped_upstreams": [f"127.0.0.1:{p}" for p in kill["ports"]],
        "n_users": n_users,
        "run": run,
        "duration_s": args.duration_s,
        "kill_called_utc": iso_ms(kill["called_ms"]),
        "stop_offset_s": round((stop_ms - t0) / 1000, 3) if stop_ms else None,
        "windows": windows,
        "pass": windows["errors_40_90"] == 0 if stop_ms else False,
        "nginx_error_log_lines": evidence,
    }
    timeline_path.parent.mkdir(parents=True, exist_ok=True)
    timeline_path.write_text(json.dumps(timeline, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    ok_time = stop_ms is not None and abs((stop_ms - t0) / 1000 - args.kill_at_s) <= KILL_TOLERANCE_S
    print(f"[failover] stop at +{timeline['stop_offset_s']}s ({'within' if ok_time else 'OUTSIDE'} "
          f"{args.kill_at_s:g} +- {KILL_TOLERANCE_S} s) · "
          f"stopped {timeline['stopped_upstreams']} · nginx_error.log lines about them within 10 s: {len(evidence)} · "
          f"errors 0-30/30-40/40-90 = {windows['errors_0_30']}/{windows['errors_30_40']}/{windows['errors_40_90']} · "
          f"stream_broken {windows['stream_broken_0_30']}/{windows['stream_broken_30_40']}/"
          f"{windows['stream_broken_40_90']} -> {'PASS' if timeline['pass'] else 'FAIL'} -> {timeline_path}",
          file=sys.stderr)
    if not evidence and stop_ms:
        print(f"[failover] WARNING: no line about {kill['ports']} in {err_log} within 10 s of the stop "
              f"(K11 needs one)", file=sys.stderr)


if __name__ == "__main__":
    main()

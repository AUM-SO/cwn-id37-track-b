#!/usr/bin/env python3
"""SiteGate · B11 · loadgen: capacity of serving configuration c1 / c2 / c3 (track A), run ON the rented machine.

    echo load > ~/hw/PHASE
    export NONCE=...                                   # tag = hw-37a-<nonce6> (or STUDENT_TAG)
    ai/serve/cluster.sh start c3
    python3 ai/loadgen/loadgen.py --config c3          # c1 / c2 the same way, after "cluster.sh start c1|c2"

Protocol (homework README, "การวัด Serving", fixed):
  * every request goes to NGINX http://127.0.0.1:8080/v1/detect (never to an upstream directly), 1 image per request
  * closed loop, think time 0: user u sends, waits for the answer, then immediately sends the next one.
    Request j of user u (both start at 0) carries ORDER[(u + j) % len(ORDER)],
    ORDER = sorted(ids of manifest.csv, key=sha256(f"{NONCE}:{id}"))
  * levels N = 1, 2, 4, 8, 16, 32, 48, 64, 96, 128, 192, 256 in this order. Each level = warm-up 10 s (not counted)
    + measure 60 s. Run from the first level; stop when 2 levels IN A ROW fail the SLO, or after the last level.
  * timeout 60 s per request · error = HTTP not 200 · timeout · cannot connect. Only when a request could not
    even connect (NGINX itself down) does the user pause 0.1 s before the next one, so the file is not flooded.
    Before the first level NGINX /lb/health must answer 200 (--no-preflight skips this check).
  * counted requests of a level = t_start in [level_start + 10 s, level_start + 70 s) (may end after that window)
  * SLO of problem 07: p95 (nearest-rank, counted successful requests) of latency_ms <= 500 AND error rate < 1 %
  * capacity = the largest N that ran and passed (0 when none passed)

Output: one JSON line per request (warm-up and errors included), APPENDED to results/serving/loadgen_raw.jsonl:
  tag, config, n, run, user, item_id, level_start, t_start, t_first, t_end, latency_ms, status, request_id,
  x_upstream, error
  * request_id / x_upstream = the X-Request-Id / X-Upstream headers NGINX sent back, as received (null when none came)
  * times are UTC ISO 8601 with milliseconds; latency_ms = t_end - t_start computed from those same millisecond
    values, so the numbers here, in summarize.py and in hw_checker are the same
  * status = HTTP code, 0 when the connection failed or the request timed out
  * run = 1 + the highest run already in the file for the same (config, n): repeating a level never overwrites,
    and hw_checker uses run 1
A level summary is printed to stderr after each level; ai/loadgen/summarize.py builds summary.json from the file.

The API key (Bearer) comes from $AI_API_KEY / $API_KEY or /root/.hw-secrets/ai_key.env (written by cluster.sh); it
is never printed or written anywhere. Only the Python standard library is used (threads + http.client keep-alive).
failover.py imports load_items() / run_closed_loop() / RawWriter from this file.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import http.client
import json
import math
import mimetypes
import os
import socket
import sys
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

LEVELS_A = [1, 2, 4, 8, 16, 32, 48, 64, 96, 128, 192, 256]
WARMUP_S = 10.0
MEASURE_S = 60.0
TIMEOUT_S = 60.0
SLO_P95_MS = 500            # problem 07: p95 latency_ms <= 500
SLO_ERROR_PCT = 1           # error rate < 1 %
DEFAULT_URL = "http://127.0.0.1:8080/v1/detect"
TAG_PREFIX = "hw-37a-"
CONNECT_BACKOFF_S = 0.1     # pause after a request that could not even connect (NGINX down), see run_closed_loop
IMAGE_EXT = (".jpg", ".jpeg", ".png", ".JPG", ".JPEG", ".PNG")


def hw_home() -> Path:
    return Path(os.environ.get("HW_HOME", Path.home() / "hw"))


def results_dir() -> Path:
    return Path(os.environ.get("HW_RESULTS", hw_home() / "results"))


# ---------------------------------------------------------------- time
def now_ms() -> int:
    """wall clock in integer milliseconds: every timestamp and every latency is computed from these values"""
    return time.time_ns() // 1_000_000


def iso_ms(ms: int | None) -> str | None:
    if ms is None:
        return None
    return datetime.fromtimestamp(ms // 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S") + f".{ms % 1000:03d}Z"


def parse_iso_ms(s: str) -> int:
    dt = datetime.strptime(s, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
    return int(dt.timestamp()) * 1000 + dt.microsecond // 1000


# ---------------------------------------------------------------- nonce · tag · key · phase
def make_order(ids: list[str], nonce: str) -> list[str]:
    return sorted(ids, key=lambda i: hashlib.sha256(f"{nonce}:{i}".encode()).hexdigest())


def resolve_tag(tag: str | None, nonce: str) -> str:
    tag = (tag or os.environ.get("STUDENT_TAG") or "").strip()
    if not tag or "NONCE6" in tag:
        tag = TAG_PREFIX + nonce[:6]
    if not tag.endswith("-" + nonce[:6]):
        sys.exit(f"ERROR: tag {tag!r} does not end with nonce6 {nonce[:6]!r}")
    return tag


def read_api_key(path: str | None) -> str:
    key = os.environ.get("AI_API_KEY") or os.environ.get("API_KEY") or ""
    if not key:
        p = Path(path or os.environ.get("SECRETS_DIR", "/root/.hw-secrets") + "/ai_key.env")
        try:
            for line in p.read_text(encoding="utf-8").splitlines():
                if line.startswith("API_KEY="):
                    key = line.split("=", 1)[1].strip()
                    break
        except OSError:
            pass
    if not key:
        sys.exit("ERROR: no API key: set AI_API_KEY, or run cluster.sh start first (it writes /root/.hw-secrets/ai_key.env)")
    return key


def check_phase(expected: str) -> None:
    p = hw_home() / "PHASE"
    if p.exists():
        cur = p.read_text(encoding="utf-8").strip()
        if cur != expected:
            print(f"WARNING: {p} = {cur!r}, this run belongs to phase {expected!r} (echo {expected} > {p})",
                  file=sys.stderr)


# ---------------------------------------------------------------- items (hidden_eval/ + manifest.csv)
class Item:
    __slots__ = ("id", "body", "content_type")

    def __init__(self, item_id: str, body: bytes, content_type: str):
        self.id, self.body, self.content_type = item_id, body, content_type


def _find_image(hidden_dir: Path, item_id: str) -> Path:
    p = hidden_dir / item_id
    if p.is_file():
        return p
    for ext in IMAGE_EXT:
        q = hidden_dir / (item_id + ext)
        if q.is_file():
            return q
    hits = [q for q in hidden_dir.glob(item_id + ".*") if q.is_file() and q.name != "manifest.csv"]
    if len(hits) == 1:
        return hits[0]
    raise SystemExit(f"ERROR: image of id {item_id!r} not found in {hidden_dir}")


def _multipart(item_id: str, path: Path, data: bytes) -> tuple[bytes, str]:
    """the multipart body is built once per item: during the load the client only writes bytes"""
    boundary = "----sitegate" + uuid.uuid4().hex
    ctype = mimetypes.guess_type(path.name)[0]
    if ctype not in ("image/jpeg", "image/png"):
        ctype = "image/png" if data[:8] == b"\x89PNG\r\n\x1a\n" else "image/jpeg"
    ext = ".png" if ctype == "image/png" else ".jpg"
    head = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{item_id}{ext}\"\r\n"
            f"Content-Type: {ctype}\r\n\r\n").encode()
    return head + data + f"\r\n--{boundary}--\r\n".encode(), f"multipart/form-data; boundary={boundary}"


def load_items(hidden_dir: Path, manifest: Path, nonce: str, verify_sha: bool = True) -> list[Item]:
    """items in ORDER (index k of the returned list = ORDER[k])"""
    with manifest.open(newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    if not rows or "id" not in rows[0]:
        raise SystemExit(f"ERROR: {manifest} has no 'id' column")
    sha = {r["id"].strip(): (r.get("sha256") or "").strip().lower() for r in rows}
    if len(sha) != len(rows):
        raise SystemExit(f"ERROR: {manifest} has duplicate ids")
    items = []
    for item_id in make_order(list(sha), nonce):
        path = _find_image(hidden_dir, item_id)
        data = path.read_bytes()
        if verify_sha and sha[item_id] and hashlib.sha256(data).hexdigest() != sha[item_id]:
            raise SystemExit(f"ERROR: sha256 of {path} does not match manifest.csv")
        body, ctype = _multipart(item_id, path, data)
        items.append(Item(item_id, body, ctype))
    return items


# ---------------------------------------------------------------- output
class RawWriter:
    """append-only loadgen_raw.jsonl, one line per request, shared by every user thread"""

    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.path = path
        self.lock = threading.Lock()
        self.f = path.open("a", encoding="utf-8")

    def write(self, rec: dict) -> None:
        line = json.dumps(rec, ensure_ascii=False, separators=(",", ":")) + "\n"
        with self.lock:
            self.f.write(line)

    def flush(self) -> None:
        with self.lock:
            self.f.flush()
            os.fsync(self.f.fileno())

    def close(self) -> None:
        self.flush()
        self.f.close()


def next_run(path: Path, config: str, n: int) -> int:
    best = 0
    if path.exists():
        with path.open(encoding="utf-8") as f:
            for line in f:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if r.get("config") == config and r.get("n") == n:
                    best = max(best, int(r.get("run") or 0))
    return best + 1


# ---------------------------------------------------------------- one request
class Target:
    def __init__(self, url: str, api_key: str, timeout_s: float):
        u = urlsplit(url)
        if u.scheme != "http" or not u.hostname:
            raise SystemExit(f"ERROR: url must be http://host:port/path, got {url!r}")
        self.host, self.port = u.hostname, u.port or 80
        self.path = u.path or "/"
        self.auth = f"Bearer {api_key}"
        self.timeout_s = timeout_s

    def connect(self) -> http.client.HTTPConnection:
        return _NoDelayConnection(self.host, self.port, timeout=self.timeout_s)


class _NoDelayConnection(http.client.HTTPConnection):
    """TCP_NODELAY: no Nagle / delayed-ACK pause (~40 ms) added to the latency being measured"""

    def connect(self):
        super().connect()
        self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)


def send_one(target: Target, conn: http.client.HTTPConnection | None, item: Item):
    """POST one image. Returns (fields of the record, connection to reuse or None).
    t_first = the status line and headers have arrived (first bytes of the answer)."""
    if conn is None:
        conn = target.connect()
    t_start = now_ms()
    deadline = time.monotonic() + target.timeout_s
    t_first = t_end = None
    status, rid, ups, err = 0, None, None, None
    body = b""
    try:
        conn.request("POST", target.path, body=item.body, headers={
            "Authorization": target.auth, "Content-Type": item.content_type,
            "Content-Length": str(len(item.body)), "Accept": "application/json"})
        resp = conn.getresponse()
        t_first = now_ms()
        rid = resp.getheader("X-Request-Id")
        ups = resp.getheader("X-Upstream")
        body = resp.read()
        t_end = now_ms()
        status = resp.status
        if time.monotonic() > deadline:
            status, err = 0, f"timeout: no complete answer within {target.timeout_s:g} s"
        elif status != 200:
            err = f"HTTP {status}: {body[:200].decode('utf-8', 'replace').strip()}"
        if resp.will_close or err:
            conn.close()
            conn = None
    except (socket.timeout, TimeoutError):
        status, err, t_end = 0, f"timeout: no complete answer within {target.timeout_s:g} s", None
        conn.close()
        conn = None
    except (OSError, http.client.HTTPException) as exc:
        status, err, t_end = 0, f"connection: {type(exc).__name__}: {exc}"[:300], None
        conn.close()
        conn = None
    return {
        "t_start": t_start, "t_first": t_first, "t_end": t_end, "status": status,
        "request_id": rid or None, "x_upstream": ups or None, "error": err,
    }, conn


def preflight(target: Target) -> None:
    """NGINX must answer /lb/health before a level starts, otherwise every request of the level would be an error"""
    conn = http.client.HTTPConnection(target.host, target.port, timeout=5)
    try:
        conn.request("GET", "/lb/health")
        code = conn.getresponse().status
    except (OSError, http.client.HTTPException) as exc:
        raise SystemExit(f"ERROR: NGINX at {target.host}:{target.port} does not answer ({exc}); run cluster.sh start first")
    finally:
        conn.close()
    if code != 200:
        raise SystemExit(f"ERROR: {target.host}:{target.port}/lb/health = {code}; run cluster.sh start first")


# ---------------------------------------------------------------- closed loop of N users
def run_closed_loop(target: Target, items: list[Item], n: int, start_ms: int, stop_ms: int, base: dict,
                    writer: RawWriter, on_record=None) -> list[dict]:
    """N user threads from start_ms (wall clock, ms) until stop_ms: a user starts a new request only while
    now < stop_ms; requests already sent are waited for (up to the timeout). Every request -> one record.
    base = fields put on every record (tag, config, n, run, level_start)."""
    records: list[dict] = []
    rec_lock = threading.Lock()
    L = len(items)

    def user(u: int) -> None:
        conn = None
        j = 0
        while (wait := start_ms - now_ms()) > 0:
            time.sleep(min(wait, 50) / 1000)
        try:
            while now_ms() < stop_ms:
                item = items[(u + j) % L]
                res, conn = send_one(target, conn, item)
                rec = dict(base)
                rec.update(user=u, item_id=item.id, t_start=iso_ms(res["t_start"]), t_first=iso_ms(res["t_first"]),
                           t_end=iso_ms(res["t_end"]),
                           latency_ms=(res["t_end"] - res["t_start"]) if res["t_end"] is not None else None,
                           status=res["status"], request_id=res["request_id"], x_upstream=res["x_upstream"],
                           error=res["error"])
                rec["_t_start_ms"] = res["t_start"]
                writer.write({k: v for k, v in rec.items() if not k.startswith("_")})
                with rec_lock:
                    records.append(rec)
                if on_record:
                    on_record(rec)
                j += 1
                if res["status"] == 0 and res["t_first"] is None and res["error"].startswith("connection"):
                    time.sleep(CONNECT_BACKOFF_S)    # NGINX itself unreachable: do not spin thousands of lines/s
        finally:
            if conn is not None:
                conn.close()

    threads = [threading.Thread(target=user, args=(u,), name=f"user-{u}", daemon=True) for u in range(n)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    writer.flush()
    return records


# ---------------------------------------------------------------- statistics (same definitions as hw_checker)
def nearest_rank(xs: list[float], q: float) -> float | None:
    if not xs:
        return None
    xs = sorted(xs)
    return xs[max(1, math.ceil(q * len(xs))) - 1]


def is_error(rec: dict) -> bool:
    return rec.get("status") != 200 or rec.get("error") is not None or rec.get("t_end") is None


def level_stats(records: list[dict], level_start_ms: int, warmup_s: float = WARMUP_S, measure_s: float = MEASURE_S,
                slo_p95_ms: float = SLO_P95_MS, slo_error_pct: float = SLO_ERROR_PCT) -> dict:
    lo = level_start_ms + int(warmup_s * 1000)
    hi = lo + int(measure_s * 1000)
    counted = [r for r in records if lo <= r["_t_start_ms"] < hi]
    ok = [r for r in counted if not is_error(r)]
    errors = len(counted) - len(ok)
    p95 = nearest_rank([r["latency_ms"] for r in ok], 0.95)
    err_pct = errors * 100.0 / len(counted) if counted else 100.0
    # compare in integers: p95 <= SLO and errors / counted < 1 %  <=>  errors * 100 < pct * counted
    passed = bool(counted) and p95 is not None and p95 <= slo_p95_ms and errors * 100 < slo_error_pct * len(counted)
    return {"requests": len(counted), "ok": len(ok), "errors": errors, "error_rate_pct": round(err_pct, 3),
            "p95_ms": p95, "throughput_rps": round(len(ok) / measure_s, 3), "pass": passed,
            "upstreams": sorted({(r["x_upstream"] or "").split(",")[-1].strip() for r in ok if r["x_upstream"]})}


# ---------------------------------------------------------------- main
def parse_levels(s: str) -> list[int]:
    levels = [int(x) for x in s.split(",") if x.strip()]
    if not levels or any(n < 1 for n in levels):
        raise argparse.ArgumentTypeError("levels must be positive integers, e.g. 1,2,4")
    return levels


def main() -> None:
    res = results_dir()
    ap = argparse.ArgumentParser(description="SiteGate loadgen (track A): closed-loop capacity test through NGINX")
    ap.add_argument("--config", required=True, choices=["c1", "c2", "c3"], help="serving configuration under test")
    ap.add_argument("--nonce", default=os.environ.get("NONCE"))
    ap.add_argument("--tag", default=None, help="default: $STUDENT_TAG or hw-37a-<nonce6>")
    ap.add_argument("--hidden-dir", type=Path, default=Path(os.environ.get("HIDDEN_EVAL", hw_home() / "hidden_eval")))
    ap.add_argument("--manifest", type=Path, default=None, help="default: <hidden-dir>/manifest.csv")
    ap.add_argument("--url", default=DEFAULT_URL, help="NGINX endpoint (must stay 127.0.0.1:8080 for the real run)")
    ap.add_argument("--out", type=Path, default=res / "serving" / "loadgen_raw.jsonl")
    ap.add_argument("--levels", type=parse_levels, default=LEVELS_A)
    ap.add_argument("--warmup-s", type=float, default=WARMUP_S)
    ap.add_argument("--measure-s", type=float, default=MEASURE_S)
    ap.add_argument("--timeout-s", type=float, default=TIMEOUT_S)
    ap.add_argument("--slo-p95-ms", type=float, default=SLO_P95_MS)
    ap.add_argument("--slo-error-pct", type=float, default=SLO_ERROR_PCT)
    ap.add_argument("--stop-after-fails", type=int, default=2, help="stop after this many failed levels in a row")
    ap.add_argument("--key-file", default=None, help="default: /root/.hw-secrets/ai_key.env")
    ap.add_argument("--no-preflight", action="store_true", help="do not require /lb/health = 200 before starting")
    ap.add_argument("--no-verify-sha", action="store_true", help="skip the sha256 check against manifest.csv")
    args = ap.parse_args()

    if not args.nonce:
        sys.exit("ERROR: NONCE is required (env NONCE or --nonce): ORDER comes from it")
    protocol = (args.levels == LEVELS_A and args.warmup_s == WARMUP_S and args.measure_s == MEASURE_S
                and args.timeout_s == TIMEOUT_S and args.url == DEFAULT_URL)
    if not protocol:
        print("WARNING: levels / durations / timeout / url differ from the fixed protocol: not a graded run",
              file=sys.stderr)
    check_phase("load")
    tag = resolve_tag(args.tag, args.nonce)
    items = load_items(args.hidden_dir, args.manifest or args.hidden_dir / "manifest.csv", args.nonce,
                       verify_sha=not args.no_verify_sha)
    target = Target(args.url, read_api_key(args.key_file), args.timeout_s)
    if not args.no_preflight:
        preflight(target)
    writer = RawWriter(args.out)
    log = lambda m: print(f"[loadgen {iso_ms(now_ms())}] {m}", file=sys.stderr, flush=True)  # noqa: E731
    log(f"{args.config}: {len(items)} items in ORDER (first {items[0].id}) · levels {args.levels} · "
        f"warm-up {args.warmup_s:g}s + measure {args.measure_s:g}s · SLO p95 <= {args.slo_p95_ms:g} ms and "
        f"errors < {args.slo_error_pct:g}% · -> {args.out}")

    capacity, fails_in_row, done = 0, 0, []
    try:
        for n in args.levels:
            run = next_run(args.out, args.config, n)
            level_start = now_ms() + 200            # every user thread starts from the same instant
            stop = level_start + int((args.warmup_s + args.measure_s) * 1000)
            base = {"tag": tag, "config": args.config, "n": n, "run": run, "level_start": iso_ms(level_start)}
            log(f"level n={n} run={run} start {iso_ms(level_start)}")
            recs = run_closed_loop(target, items, n, level_start, stop, base, writer)
            st = level_stats(recs, level_start, args.warmup_s, args.measure_s, args.slo_p95_ms, args.slo_error_pct)
            done.append({"n": n, "run": run, **st})
            log(f"level n={n} run={run}: counted={st['requests']} errors={st['errors']} "
                f"({st['error_rate_pct']}%) p95={st['p95_ms']} ms rps={st['throughput_rps']} "
                f"upstreams={len(st['upstreams'])} -> {'PASS' if st['pass'] else 'FAIL'}")
            if st["pass"]:
                capacity, fails_in_row = max(capacity, n), 0
            else:
                fails_in_row += 1
                if fails_in_row >= args.stop_after_fails:
                    log(f"stop: {fails_in_row} levels in a row failed the SLO")
                    break
    except KeyboardInterrupt:
        log("interrupted: the current level is incomplete in the file (it keeps its run number)")
    finally:
        writer.close()
    log(f"{args.config}: capacity = {capacity} · levels run: {[d['n'] for d in done]}")
    print(json.dumps({"config": args.config, "capacity": capacity,
                      "levels": [{k: v for k, v in d.items() if k != "upstreams"} for d in done]}, ensure_ascii=False))


if __name__ == "__main__":
    main()

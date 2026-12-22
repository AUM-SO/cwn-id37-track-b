#!/usr/bin/env python3
"""VoiceOfCustomer · B11 · loadgen (track B): capacity of serving configuration c1 / c2 / c3, run ON the rented machine.

    echo load > ~/hw/PHASE
    ai/serve/cluster.sh start c3
    python3 ai/loadgen/loadgen.py --config c3          # c1 / c2 the same way, after "cluster.sh start c1|c2"
    python3 ai/loadgen/summarize.py                    # recomputes every level from loadgen_raw.jsonl

Protocol (homework README "การวัด Serving", track B, fixed; problem 02 section 8):
  * every request goes to NGINX http://127.0.0.1:8080/v1/chat/completions (never to an upstream directly).
    Body = the real request of the system (ai/common/prompt.py: system prompt, user text cut to 500 characters,
    temperature 0, max_tokens 16, logprobs + top_logprobs 1) with model "voc" (--model base for the baseline),
    plus "stream": true and "stream_options": {"include_usage": true}
  * closed loop, think time 0: user u sends, reads the stream to the end, then immediately sends the next one.
    Request j of user u (both start at 0) carries ORDER[(u + j) % len(ORDER)],
    ORDER = sorted(ids of manifest.csv, key=sha256(f"{NONCE}:{id}")) (ai/common/nonce.py)
  * levels N = 1, 2, 4, 8, 16, 32, 64, 128, 256, 512 in this order. Each level = warm-up 10 s (not counted)
    + measure 60 s. Run from the first level; stop when 2 levels IN A ROW fail the SLO, or after the last level.
  * timeout 60 s per request, counted to the last chunk.
    error = HTTP not 200 · timeout · cannot connect · stream ended before "data: [DONE]" (stream_broken) ·
            usage.completion_tokens missing or < 2 · an SSE error event · no chunk with non-empty content
  * t_first = the first chunk whose choices[0].delta.content is non-empty (the opening chunk with role and
    content "" does not count) · t_end = when "data: [DONE]" arrived (null when the request never ended:
    timeout / no connection)
  * per request: ttft_ms = t_first - t_start · speed_tps = (completion_tokens - 1) / max((t_end - t_first) s, 0.001)
  * counted requests of a level = t_start in [level_start + 10 s, level_start + 70 s) (may end after that window)
  * SLO of problem 02: p95 ttft_ms <= 2000 AND p5 speed_tps >= 15.0 AND error rate < 1 %
    (nearest-rank on counted successful requests: xs sorted, xs[ceil(q * len(xs)) - 1])
  * capacity = the largest N that ran and passed (0 when none passed)
  --warmup / --measure / --levels shorten a run: for rehearsal only (a warning is printed, not a graded run).

Output: one JSON line per request (warm-up and errors included), APPENDED to results/serving/loadgen_raw.jsonl:
  tag, config, n, run, user, item_id, level_start, t_start, t_first, t_end, status, request_id, x_upstream,
  completion_tokens, stream_broken, error
  * request_id / x_upstream = the X-Request-Id / X-Upstream headers NGINX sent back, as received (null when none came;
    during failover NGINX may report several addresses separated by commas: kept as is)
  * times are UTC ISO 8601 with milliseconds, taken as integer milliseconds: summarize.py / hw_checker recompute
    ttft_ms and speed_tps from exactly these values
  * status = HTTP code, 0 when the connection failed or the request timed out; a stream_broken request keeps 200
  * completion_tokens = usage.completion_tokens of the final usage chunk (null when it never came)
  * stream_broken = true when a 200 stream had started and ended (closed / reset / bad chunk) before [DONE]
  * run = 1 + the highest run already in the file for the same (config, n): repeating a level never overwrites,
    and hw_checker uses run 1
One more line per level goes to results/serving/loadgen_levels.jsonl (config, n, run, level_start, warmup_s,
measure_s and the statistics computed here) so summarize.py can be checked against it and knows the windows of a
shortened rehearsal. A level summary is printed to stderr; the final result is one JSON line on stdout.

Client capacity (the load generator must not be the brake at 512 users): the users are split over worker
processes (--procs, default about 1 per 64 users), each one asyncio loop with keep-alive HTTP/1.1 connections
(standard library only, uvloop is used when installed). RLIMIT_NOFILE is raised to the hard limit and checked
before the run; each level reports the worst event-loop lag and CPU share of the workers and warns when the
client may have limited the result.

The API key (Bearer) comes from $AI_API_KEY / $API_KEY or /root/.hw-secrets/ai_key.env (written by cluster.sh); it
is never printed or written anywhere.

Used by failover.py: load_items() · prepare_workers() · run_closed_loop() · RawWriter · is_error() · next_run() ·
Target · preflight() and the time / tag / key helpers. Call prepare_workers(n) BEFORE choosing the start instant
given to run_closed_loop(), so starting the worker processes does not delay second 0.
"""
from __future__ import annotations

import argparse
import asyncio
import atexit
import csv
import hashlib
import http.client
import json
import math
import multiprocessing as mp
import os
import queue
import socket
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
AI_DIR = HERE.parent
if str(AI_DIR) not in sys.path:
    sys.path.insert(0, str(AI_DIR))
from common.nonce import NONCE as DEFAULT_NONCE  # noqa: E402
from common.nonce import order as nonce_order  # noqa: E402
from common.prompt import MAX_TOKENS, build_request  # noqa: E402

LEVELS_B = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512]
WARMUP_S = 10.0
MEASURE_S = 60.0
TIMEOUT_S = 60.0
SLO_TTFT_P95_MS = 2000.0     # problem 02: p95 ttft_ms <= 2000
SLO_SPEED_P5_TPS = 15.0      # problem 02: p5 speed_tps >= 15.0
SLO_ERROR_PCT = 1.0          # error rate < 1 %
DEFAULT_URL = "http://127.0.0.1:8080/v1/chat/completions"
DEFAULT_MODEL = "voc"        # served names: "base" (no adapter) and "voc" (trained adapter)
TAG_PREFIX = "hw-37b-"
CONNECT_BACKOFF_S = 0.1      # pause after a request that could not even connect (NGINX down)
USERS_PER_PROC = 64          # default split of the users over worker processes
FD_MARGIN = 64
LAG_WARN_MS = 100.0          # event-loop lag of a worker above this = the client may have been the brake
CPU_WARN_PCT = 85.0
TEXT_EXT = (".txt", ".TXT")


def hw_home() -> Path:
    return Path(os.environ.get("HW_HOME", Path.home() / "hw"))


def results_dir() -> Path:
    return Path(os.environ.get("HW_RESULTS", hw_home() / "results"))


# ---------------------------------------------------------------- time
def now_ms() -> int:
    """wall clock in integer milliseconds: every timestamp, ttft and speed is computed from these values"""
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
    return nonce_order(ids, nonce)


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
                name, _, value = line.partition("=")
                if name.strip() in ("API_KEY", "AI_API_KEY") and value.strip():
                    key = value.strip().strip('"').strip("'")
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


# ---------------------------------------------------------------- items (hidden_eval/<id>.txt + manifest.csv)
class Item:
    """one hidden-set text. body = the streaming request (JSON bytes) sent by loadgen / failover;
    text is kept so run_eval.py can build its own (non-streaming) request from the same item."""
    __slots__ = ("id", "text", "body")

    def __init__(self, item_id: str, text: str, body: bytes):
        self.id, self.text, self.body = item_id, text, body


def stream_body(text: str, model: str = DEFAULT_MODEL) -> bytes:
    """the system's request (ai/common/prompt.py) made streaming, with usage in the final chunk"""
    req = build_request(text, model)
    req["stream"] = True
    req["stream_options"] = {"include_usage": True}
    return json.dumps(req, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _find_text(hidden_dir: Path, item_id: str) -> Path:
    for p in [hidden_dir / item_id] + [hidden_dir / (item_id + ext) for ext in TEXT_EXT]:
        if p.is_file():
            return p
    hits = [q for q in hidden_dir.glob(item_id + ".*") if q.is_file() and q.name != "manifest.csv"]
    if len(hits) == 1:
        return hits[0]
    raise SystemExit(f"ERROR: text of id {item_id!r} not found in {hidden_dir}")


def load_items(hidden_dir: Path, manifest: Path, nonce: str, verify_sha: bool = True,
               model: str = DEFAULT_MODEL) -> list[Item]:
    """items in ORDER (index k of the returned list = ORDER[k]). sha256 of manifest.csv may be of the file bytes
    or of the UTF-8 text after trimming leading/trailing white space: either matches."""
    with manifest.open(newline="", encoding="utf-8-sig") as f:
        rows = list(csv.DictReader(f))
    if not rows or "id" not in rows[0]:
        raise SystemExit(f"ERROR: {manifest} has no 'id' column")
    sha = {r["id"].strip(): (r.get("sha256") or "").strip().lower() for r in rows}
    if len(sha) != len(rows):
        raise SystemExit(f"ERROR: {manifest} has duplicate ids")
    items = []
    for item_id in make_order(list(sha), nonce):
        path = _find_text(hidden_dir, item_id)
        data = path.read_bytes()
        try:
            text = data.decode("utf-8-sig").strip()
        except UnicodeDecodeError:
            raise SystemExit(f"ERROR: {path} is not UTF-8 text")
        if verify_sha and sha[item_id] and sha[item_id] not in (hashlib.sha256(data).hexdigest(),
                                                                hashlib.sha256(text.encode("utf-8")).hexdigest()):
            raise SystemExit(f"ERROR: sha256 of {path} does not match manifest.csv")
        if not text:
            raise SystemExit(f"ERROR: {path} is empty")
        items.append(Item(item_id, text, stream_body(text, model)))
    return items


# ---------------------------------------------------------------- output
class RawWriter:
    """append-only loadgen_raw.jsonl, one line per request (written by the parent process only)"""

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
            if not self.f.closed:
                self.f.flush()
                os.fsync(self.f.fileno())

    def close(self) -> None:
        self.flush()
        with self.lock:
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


# ---------------------------------------------------------------- target
class Target:
    """NGINX endpoint. host / port / path / auth are also used by run_eval.py through connect() (http.client)."""

    def __init__(self, url: str, api_key: str, timeout_s: float = TIMEOUT_S):
        u = urlsplit(url)
        if u.scheme != "http" or not u.hostname:
            raise SystemExit(f"ERROR: url must be http://host:port/path, got {url!r}")
        self.host, self.port = u.hostname, u.port or 80
        self.path = u.path or "/"
        self.auth = f"Bearer {api_key}"
        self.timeout_s = timeout_s

    def connect(self) -> http.client.HTTPConnection:
        return _NoDelayConnection(self.host, self.port, timeout=self.timeout_s)

    def spec(self) -> dict:
        """picklable description handed to the worker processes"""
        return {"host": self.host, "port": self.port, "path": self.path, "auth": self.auth,
                "timeout_s": self.timeout_s}


class _NoDelayConnection(http.client.HTTPConnection):
    """TCP_NODELAY: no Nagle / delayed-ACK pause (~40 ms) added to what is measured"""

    def connect(self):
        super().connect()
        self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)


def preflight(target: Target) -> None:
    """NGINX must answer /lb/health (no key, no upstream) before a level starts"""
    conn = http.client.HTTPConnection(target.host, target.port, timeout=5)
    try:
        conn.request("GET", "/lb/health")
        resp = conn.getresponse()
        resp.read()
        code = resp.status
    except (OSError, http.client.HTTPException) as exc:
        raise SystemExit(f"ERROR: NGINX at {target.host}:{target.port} does not answer ({exc}); run cluster.sh start first")
    finally:
        conn.close()
    if code != 200:
        raise SystemExit(f"ERROR: {target.host}:{target.port}/lb/health = {code}; run cluster.sh start first")


# ---------------------------------------------------------------- open files (ulimit -n)
def raise_nofile(need: int = 0) -> tuple[int, int]:
    """soft RLIMIT_NOFILE -> hard limit (or at least `need`). Returns (soft, hard) after the change."""
    try:
        import resource
    except ImportError:          # not Linux: nothing to do
        return (1 << 20, 1 << 20)
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    want = hard if hard != resource.RLIM_INFINITY else max(soft, need, 65536)
    if soft != resource.RLIM_INFINITY and soft < want:
        try:
            resource.setrlimit(resource.RLIMIT_NOFILE, (want, hard))
        except (ValueError, OSError):
            pass
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    inf = resource.RLIM_INFINITY
    return (1 << 30 if soft == inf else soft, 1 << 30 if hard == inf else hard)


def default_procs(n_users: int) -> int:
    cores = os.cpu_count() or 2
    return max(1, min(n_users, math.ceil(n_users / USERS_PER_PROC), max(1, cores - 1), 16))


def plan_procs(n_users: int, procs: int | None = None) -> int:
    """number of worker processes for n users: default / --procs, raised when one process would need more open
    files than ulimit -n allows (1 socket per user + margin)"""
    p = max(1, min(n_users, procs or default_procs(n_users)))
    soft, _ = raise_nofile()
    while p < n_users and math.ceil(n_users / p) + FD_MARGIN > soft:
        p += 1
    if math.ceil(n_users / p) + FD_MARGIN > soft:
        raise SystemExit(f"ERROR: ulimit -n = {soft} is too low even for 1 user per process; run 'ulimit -n 65536'")
    return p


# ---------------------------------------------------------------- one streamed request (worker side, asyncio)
class _StreamEnd(Exception):
    """the response body ended in a way that is not a clean end (bad chunk framing)"""


async def _read_head(reader: asyncio.StreamReader) -> tuple[int, dict]:
    line = await reader.readline()
    if not line:
        raise ConnectionError("connection closed before the status line")
    parts = line.decode("latin-1").split(None, 2)
    if len(parts) < 2 or not parts[0].startswith("HTTP/"):
        raise ConnectionError(f"bad status line {line[:60]!r}")
    status = int(parts[1])
    headers: dict[str, str] = {}
    while True:
        h = await reader.readline()
        if not h:
            raise ConnectionError("connection closed inside the headers")
        if h in (b"\r\n", b"\n"):
            break
        k, _, v = h.decode("latin-1").partition(":")
        k = k.strip().lower()
        headers[k] = headers[k] + ", " + v.strip() if k in headers else v.strip()
    return status, headers


async def _body_pieces(reader: asyncio.StreamReader, headers: dict, state: dict):
    """yields the decoded body bytes; on a clean end sets state["clean"] = True (and "reusable" when the
    connection can carry the next request). Broken framing / reset raise."""
    te = headers.get("transfer-encoding", "").lower()
    keep = "close" not in headers.get("connection", "").lower()
    if "chunked" in te:
        while True:
            size_line = await reader.readline()
            if not size_line:
                raise _StreamEnd("connection closed inside the chunked body")
            try:
                size = int(size_line.split(b";", 1)[0].strip(), 16)
            except ValueError:
                raise _StreamEnd(f"bad chunk size line {size_line[:40]!r}")
            if size == 0:
                while True:                              # trailers until the empty line
                    t = await reader.readline()
                    if not t:
                        raise _StreamEnd("connection closed inside the chunk trailer")
                    if t in (b"\r\n", b"\n"):
                        break
                state["clean"], state["reusable"] = True, keep
                return
            data = await reader.readexactly(size)
            crlf = await reader.readline()
            if crlf not in (b"\r\n", b"\n"):
                raise _StreamEnd("bad chunk terminator")
            yield data
    elif "content-length" in headers:
        left = int(headers["content-length"])
        while left > 0:
            data = await reader.read(min(left, 65536))
            if not data:
                raise _StreamEnd(f"connection closed with {left} body bytes missing")
            left -= len(data)
            yield data
        state["clean"], state["reusable"] = True, keep
    else:                                                # body delimited by the connection close
        while True:
            data = await reader.read(65536)
            if not data:
                break
            yield data
        state["clean"], state["reusable"] = True, False


async def _exchange(spec: dict, conn, wire: bytes, st: dict):
    """send one request on conn (opened when None) and read the SSE stream. Fills st; returns the connection to
    reuse or None. Raises nothing except asyncio.CancelledError / TimeoutError from the caller's timeout."""
    if conn is None:
        try:
            reader, writer = await asyncio.open_connection(spec["host"], spec["port"], limit=1 << 20)
        except OSError as exc:
            st["error"], st["no_connect"] = f"connection: {type(exc).__name__}: {exc}"[:300], True
            return None
        sock = writer.get_extra_info("socket")
        if sock is not None:
            try:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass
        conn = (reader, writer)
    reader, writer = conn
    st["_writer"] = writer
    try:
        writer.write(wire)
        await writer.drain()
        status, headers = await _read_head(reader)
    except (OSError, ConnectionError, asyncio.IncompleteReadError, ValueError) as exc:
        st["error"] = f"connection: {type(exc).__name__}: {exc}"[:300]
        writer.close()
        return None
    st["status"] = status
    st["request_id"] = headers.get("x-request-id") or None
    st["x_upstream"] = headers.get("x-upstream") or None
    body_state: dict = {"clean": False, "reusable": False}

    if status != 200:
        buf = bytearray()
        try:
            async for piece in _body_pieces(reader, headers, body_state):
                if len(buf) < 4096:
                    buf += piece
        except (OSError, ConnectionError, asyncio.IncompleteReadError, _StreamEnd):
            pass
        st["t_end"] = now_ms()
        st["error"] = f"HTTP {status}: {bytes(buf[:200]).decode('utf-8', 'replace').strip()}"[:300]
        if body_state["reusable"]:
            return conn
        writer.close()
        return None

    done = False
    event_error = None
    pending = b""
    broken_reason = None
    try:
        async for piece in _body_pieces(reader, headers, body_state):
            if done:
                continue                                  # drain to the end of the body (connection reuse)
            pending += piece
            while not done:
                nl = pending.find(b"\n")
                if nl < 0:
                    break
                line, pending = pending[:nl].strip(), pending[nl + 1:]
                if not line.startswith(b"data:"):
                    continue                              # blank separator / comment / event: lines
                data = line[5:].strip()
                if data == b"[DONE]":
                    done = True
                    st["t_end"] = now_ms()
                    break
                try:
                    ev = json.loads(data)
                except ValueError:
                    event_error = event_error or f"SSE data is not JSON: {data[:80]!r}"
                    continue
                if not isinstance(ev, dict):
                    continue
                if ev.get("error") is not None:
                    event_error = event_error or f"SSE error event: {str(ev.get('error'))[:200]}"
                ch = ev.get("choices")
                if st["t_first"] is None and ch and isinstance(ch[0], dict):
                    content = (ch[0].get("delta") or {}).get("content")
                    if isinstance(content, str) and content:
                        st["t_first"] = now_ms()
                u = ev.get("usage")
                if isinstance(u, dict) and isinstance(u.get("completion_tokens"), int):
                    st["completion_tokens"] = u["completion_tokens"]
    except (OSError, ConnectionError, asyncio.IncompleteReadError, _StreamEnd) as exc:
        if not done:
            broken_reason = f"{type(exc).__name__}: {exc}"
    if not done:
        st["t_end"] = now_ms()                            # the stream did end, only too early
        st["stream_broken"] = True
        st["error"] = f"stream_broken: ended before [DONE] ({broken_reason or 'body ended'})"[:300]
    elif event_error:
        st["error"] = event_error[:300]
    elif st["completion_tokens"] is None:
        st["error"] = "no usage.completion_tokens in the stream"
    elif st["completion_tokens"] < 2:
        st["error"] = f"completion_tokens = {st['completion_tokens']} < 2"
    elif st["t_first"] is None:
        st["error"] = "no chunk with non-empty content"
    if done and body_state["reusable"]:
        return conn
    writer.close()
    return None


async def send_stream(spec: dict, conn, wire: bytes):
    """one request with the 60 s timeout counted to the last chunk. Returns (fields, connection to reuse or None)."""
    st = {"t_start": now_ms(), "t_first": None, "t_end": None, "status": 0, "request_id": None,
          "x_upstream": None, "completion_tokens": None, "stream_broken": False, "error": None, "no_connect": False}
    try:
        conn = await asyncio.wait_for(_exchange(spec, conn, wire, st), spec["timeout_s"])
    except (asyncio.TimeoutError, TimeoutError):
        w = st.get("_writer")
        if w is not None:
            w.close()
        conn = None
        st.update(status=0, t_end=None, stream_broken=False,
                  error=f"timeout: no complete answer within {spec['timeout_s']:g} s")
    except Exception as exc:                              # never lose a record because of a client bug
        w = st.get("_writer")
        if w is not None:
            w.close()
        conn = None
        st["error"] = st["error"] or f"client: {type(exc).__name__}: {exc}"[:300]
        if st["status"] == 200 and st["t_end"] is None:
            st["t_end"], st["stream_broken"] = now_ms(), True
    st.pop("_writer", None)
    return st, conn


def _wire(spec: dict, body: bytes) -> bytes:
    head = (f"POST {spec['path']} HTTP/1.1\r\nHost: {spec['host']}:{spec['port']}\r\n"
            f"Authorization: {spec['auth']}\r\nContent-Type: application/json\r\nAccept: text/event-stream\r\n"
            f"Content-Length: {len(body)}\r\n\r\n")
    return head.encode("latin-1") + body


# ---------------------------------------------------------------- worker process: N/P users in one asyncio loop
async def _worker_level(idx: int, users: list[int], items: list[tuple[str, bytes]], spec: dict,
                        start_ms: int, stop_ms: int, level_id: int, out_q) -> dict:
    wires = [(iid, _wire(spec, body)) for iid, body in items]
    L = len(wires)
    batch: list[tuple] = []
    lags: list[float] = []
    finished = asyncio.Event()

    async def user(u: int) -> None:
        conn = None
        j = 0
        while (wait := start_ms - now_ms()) > 0:
            await asyncio.sleep(min(wait, 50) / 1000)
        try:
            while now_ms() < stop_ms:
                iid, wire = wires[(u + j) % L]
                st, conn = await send_stream(spec, conn, wire)
                batch.append((u, iid, st["t_start"], st["t_first"], st["t_end"], st["status"], st["request_id"],
                              st["x_upstream"], st["completion_tokens"], st["stream_broken"], st["error"]))
                j += 1
                if st["no_connect"]:
                    await asyncio.sleep(CONNECT_BACKOFF_S)   # NGINX itself unreachable: do not spin
        finally:
            if conn is not None:
                conn[1].close()

    async def flusher() -> None:
        while not finished.is_set():
            try:
                await asyncio.wait_for(finished.wait(), 0.25)
            except (asyncio.TimeoutError, TimeoutError):
                pass
            if batch:
                out = batch[:]
                batch.clear()
                out_q.put(("recs", idx, level_id, out))

    async def lag_probe() -> None:
        while not finished.is_set():
            t = time.perf_counter()
            await asyncio.sleep(0.1)
            lags.append((time.perf_counter() - t - 0.1) * 1000)

    cpu0, wall0 = time.process_time(), time.perf_counter()
    side = [asyncio.create_task(flusher()), asyncio.create_task(lag_probe())]
    await asyncio.gather(*(user(u) for u in users))
    finished.set()
    await asyncio.gather(*side)
    if batch:
        out_q.put(("recs", idx, level_id, batch[:]))
        batch.clear()
    wall = max(time.perf_counter() - wall0, 1e-6)
    lags.sort()
    return {"users": len(users), "cpu_pct": round((time.process_time() - cpu0) * 100 / wall, 1),
            "lag_max_ms": round(lags[-1], 1) if lags else 0.0,
            "lag_p99_ms": round(lags[max(1, math.ceil(0.99 * len(lags))) - 1], 1) if lags else 0.0}


def _worker_entry(idx: int, cmd_q, out_q) -> None:
    raise_nofile()
    try:
        import uvloop                                    # optional, faster event loop
        uvloop.install()
    except Exception:
        pass
    out_q.put(("ready", idx, None, None))
    while True:
        cmd = cmd_q.get()
        if cmd is None:
            return
        level_id, users, items, spec, start_ms, stop_ms = cmd
        try:
            stats = asyncio.run(_worker_level(idx, users, items, spec, start_ms, stop_ms, level_id, out_q))
            out_q.put(("done", idx, level_id, stats))
        except BaseException as exc:                     # report, keep the worker alive for the next level
            out_q.put(("done", idx, level_id, {"users": len(users), "error": f"{type(exc).__name__}: {exc}"}))


class _Pool:
    def __init__(self):
        self.ctx = mp.get_context("spawn")
        self.out_q = self.ctx.Queue()
        self.workers: list[tuple] = []                   # (process, cmd_q)
        self.level_id = 0

    def ensure(self, k: int) -> None:
        new = []
        while len(self.workers) < k:
            idx = len(self.workers)
            cq = self.ctx.Queue()
            p = self.ctx.Process(target=_worker_entry, args=(idx, cq, self.out_q), name=f"loadgen-w{idx}",
                                 daemon=True)
            p.start()
            self.workers.append((p, cq))
            new.append(idx)
        waiting = set(new)
        deadline = time.monotonic() + 60
        while waiting:
            try:
                kind, idx, _, _ = self.out_q.get(timeout=max(0.1, deadline - time.monotonic()))
            except queue.Empty:
                raise SystemExit(f"ERROR: loadgen worker processes {sorted(waiting)} did not start within 60 s")
            if kind == "ready":
                waiting.discard(idx)

    def close(self) -> None:
        for p, cq in self.workers:
            try:
                cq.put(None)
            except Exception:
                pass
        for p, _ in self.workers:
            p.join(timeout=3)
            if p.is_alive():
                p.terminate()
        self.workers = []


_POOL: _Pool | None = None


def _pool() -> _Pool:
    global _POOL
    if _POOL is None:
        _POOL = _Pool()
        atexit.register(_POOL.close)
    return _POOL


def prepare_workers(n_users: int, procs: int | None = None) -> int:
    """start (once) the worker processes needed for n users; call before choosing start_ms of run_closed_loop"""
    p = plan_procs(n_users, procs)
    _pool().ensure(p)
    return p


LAST_CLIENT_STATS: list[dict] = []                       # worker stats of the last run_closed_loop()


def run_closed_loop(target: Target, items: list[Item], n: int, start_ms: int, stop_ms: int, base: dict,
                    writer: RawWriter, on_record=None, procs: int | None = None) -> list[dict]:
    """N closed-loop users from start_ms (wall clock, ms) until stop_ms: a user starts a new request only while
    now < stop_ms; requests already sent are read to their end (up to the timeout). Every request -> one line of
    `writer` (base fields + the request fields) and one returned record, which also carries the integer
    milliseconds _t_start_ms / _t_first_ms / _t_end_ms. on_record(rec) is called in this process for every
    record as it arrives (about every 0.25 s)."""
    p = prepare_workers(n, procs)
    pool = _pool()
    if now_ms() > start_ms:
        print(f"WARNING: users start {now_ms() - start_ms} ms after the planned instant "
              f"(call prepare_workers() before choosing it)", file=sys.stderr)
    pool.level_id += 1
    level_id = pool.level_id
    spec = target.spec()
    payload = [(it.id, it.body) for it in items]
    for w in range(p):
        users = list(range(w, n, p))
        pool.workers[w][1].put((level_id, users, payload, spec, start_ms, stop_ms))

    records: list[dict] = []
    stats: dict[int, dict] = {}
    last_flush = time.monotonic()
    hard_deadline = time.monotonic() + (stop_ms - now_ms()) / 1000 + target.timeout_s + 60
    while len(stats) < p:
        try:
            kind, idx, lid, data = pool.out_q.get(timeout=1.0)
        except queue.Empty:
            dead = [i for i in range(p) if i not in stats and not pool.workers[i][0].is_alive()]
            if dead or time.monotonic() > hard_deadline:
                print(f"ERROR: loadgen workers {dead or 'timeout'} did not finish the level", file=sys.stderr)
                break
            continue
        if lid != level_id:
            continue
        if kind == "done":
            stats[idx] = data
            continue
        for (u, iid, ts, tf, te, status, rid, ups, ct, broken, err) in data:
            rec = dict(base)
            rec.update(user=u, item_id=iid, t_start=iso_ms(ts), t_first=iso_ms(tf), t_end=iso_ms(te),
                       status=status, request_id=rid, x_upstream=ups, completion_tokens=ct,
                       stream_broken=broken, error=err)
            writer.write(rec)
            rec["_t_start_ms"], rec["_t_first_ms"], rec["_t_end_ms"] = ts, tf, te
            records.append(rec)
            if on_record:
                on_record(rec)
        if time.monotonic() - last_flush > 2:
            writer.flush()
            last_flush = time.monotonic()
    writer.flush()
    LAST_CLIENT_STATS[:] = [stats.get(i, {"error": "no report"}) for i in range(p)]
    return records


# ---------------------------------------------------------------- statistics (same definitions as hw_checker)
def nearest_rank(xs: list[float], q: float) -> float | None:
    if not xs:
        return None
    xs = sorted(xs)
    return xs[max(1, math.ceil(q * len(xs))) - 1]


def is_error(rec: dict) -> bool:
    ct = rec.get("completion_tokens")
    return (rec.get("status") != 200 or rec.get("error") is not None or rec.get("t_end") is None
            or rec.get("t_first") is None or bool(rec.get("stream_broken")) or not isinstance(ct, int) or ct < 2)


def ttft_ms(rec: dict) -> int:
    return rec["_t_first_ms"] - rec["_t_start_ms"]


def speed_tps(rec: dict) -> float:
    return (rec["completion_tokens"] - 1) / max((rec["_t_end_ms"] - rec["_t_first_ms"]) / 1000, 0.001)


def level_stats(records: list[dict], level_start_ms: int, warmup_s: float = WARMUP_S, measure_s: float = MEASURE_S,
                slo_ttft_p95_ms: float = SLO_TTFT_P95_MS, slo_speed_p5_tps: float = SLO_SPEED_P5_TPS,
                slo_error_pct: float = SLO_ERROR_PCT) -> dict:
    lo = level_start_ms + round(warmup_s * 1000)
    hi = lo + round(measure_s * 1000)
    counted = [r for r in records if lo <= r["_t_start_ms"] < hi]
    ok = [r for r in counted if not is_error(r)]
    errors = len(counted) - len(ok)
    ttft_p95 = nearest_rank([ttft_ms(r) for r in ok], 0.95)
    speed_p5 = nearest_rank([speed_tps(r) for r in ok], 0.05)
    tokens = sum(r["completion_tokens"] for r in ok)
    passed = (bool(counted) and ttft_p95 is not None and ttft_p95 <= slo_ttft_p95_ms
              and speed_p5 is not None and speed_p5 >= slo_speed_p5_tps
              and errors * 100 < slo_error_pct * len(counted))          # errors / counted < pct %, no rounding
    return {"requests": len(counted), "errors": errors,
            "error_rate_pct": round(errors * 100 / len(counted), 3) if counted else None,
            "ttft_p95_ms": ttft_p95, "speed_p5_tps": round(speed_p5, 3) if speed_p5 is not None else None,
            "throughput_rps": round(len(ok) / measure_s, 3), "tokens_per_s": round(tokens / measure_s, 3),
            "stream_broken": sum(1 for r in counted if r.get("stream_broken")), "pass": passed,
            "sent_total": len(records),
            "upstreams": sorted({(r["x_upstream"] or "").split(",")[-1].strip() for r in ok if r["x_upstream"]})}


def client_note(stats: list[dict]) -> tuple[str, bool]:
    """one line about the load generator itself, and whether it may have been the brake"""
    errs = [s["error"] for s in stats if s.get("error")]
    lag = max((s.get("lag_max_ms", 0.0) for s in stats), default=0.0)
    p99 = max((s.get("lag_p99_ms", 0.0) for s in stats), default=0.0)
    cpu = max((s.get("cpu_pct", 0.0) for s in stats), default=0.0)
    busy = bool(errs) or p99 > LAG_WARN_MS or cpu > CPU_WARN_PCT
    txt = f"client: {len(stats)} proc, loop lag p99 {p99:g} ms max {lag:g} ms, cpu max {cpu:g}%/proc"
    if errs:
        txt += f", worker errors: {errs[:2]}"
    return txt, busy


# ---------------------------------------------------------------- main
def parse_levels(s: str) -> list[int]:
    try:
        levels = [int(x) for x in s.split(",") if x.strip()]
    except ValueError:
        raise argparse.ArgumentTypeError("levels must be integers, e.g. 1,2,4")
    if not levels or any(n < 1 for n in levels):
        raise argparse.ArgumentTypeError("levels must be positive integers, e.g. 1,2,4")
    return levels


def main() -> None:
    res = results_dir()
    ap = argparse.ArgumentParser(description="VoiceOfCustomer loadgen (track B): closed-loop SSE capacity test via NGINX")
    ap.add_argument("--config", required=True, choices=["c1", "c2", "c3"], help="serving configuration under test")
    ap.add_argument("--model", default=DEFAULT_MODEL, choices=["voc", "base"],
                    help="served model name (default voc = the trained adapter)")
    ap.add_argument("--nonce", default=os.environ.get("NONCE") or DEFAULT_NONCE)
    ap.add_argument("--tag", default=None, help="default: $STUDENT_TAG or hw-37b-<nonce6>")
    ap.add_argument("--hidden-dir", type=Path, default=Path(os.environ.get("HIDDEN_EVAL", hw_home() / "hidden_eval")))
    ap.add_argument("--manifest", type=Path, default=None, help="default: <hidden-dir>/manifest.csv")
    ap.add_argument("--url", default=DEFAULT_URL, help="NGINX endpoint (must stay 127.0.0.1:8080 for the real run)")
    ap.add_argument("--out", type=Path, default=res / "serving" / "loadgen_raw.jsonl")
    ap.add_argument("--levels-out", type=Path, default=None, help="default: <out dir>/loadgen_levels.jsonl")
    ap.add_argument("--levels", type=parse_levels, default=LEVELS_B, help="rehearsal only, e.g. 1,2,4")
    ap.add_argument("--warmup", "--warmup-s", dest="warmup", type=float, default=WARMUP_S, help="rehearsal only")
    ap.add_argument("--measure", "--measure-s", dest="measure", type=float, default=MEASURE_S, help="rehearsal only")
    ap.add_argument("--timeout-s", type=float, default=TIMEOUT_S)
    ap.add_argument("--slo-ttft-p95-ms", type=float, default=SLO_TTFT_P95_MS)
    ap.add_argument("--slo-speed-p5-tps", type=float, default=SLO_SPEED_P5_TPS)
    ap.add_argument("--slo-error-pct", type=float, default=SLO_ERROR_PCT)
    ap.add_argument("--stop-after-fails", type=int, default=2, help="stop after this many failed levels in a row")
    ap.add_argument("--procs", type=int, default=None, help=f"worker processes (default ~1 per {USERS_PER_PROC} users)")
    ap.add_argument("--key-file", default=None, help="default: /root/.hw-secrets/ai_key.env")
    ap.add_argument("--no-preflight", action="store_true", help="do not require /lb/health = 200 before starting")
    ap.add_argument("--no-verify-sha", action="store_true", help="skip the sha256 check against manifest.csv")
    args = ap.parse_args()

    protocol = (args.levels == LEVELS_B and args.warmup == WARMUP_S and args.measure == MEASURE_S
                and args.timeout_s == TIMEOUT_S and args.url == DEFAULT_URL and args.model == DEFAULT_MODEL
                and args.slo_ttft_p95_ms == SLO_TTFT_P95_MS and args.slo_speed_p5_tps == SLO_SPEED_P5_TPS
                and args.slo_error_pct == SLO_ERROR_PCT)
    if not protocol:
        print("WARNING: levels / durations / timeout / url / model / SLO differ from the fixed protocol: "
              "rehearsal only, not a graded run", file=sys.stderr)
    if args.warmup < 0 or args.measure <= 0:
        sys.exit("ERROR: --warmup must be >= 0 and --measure > 0")
    check_phase("load")
    tag = resolve_tag(args.tag, args.nonce)
    items = load_items(args.hidden_dir, args.manifest or args.hidden_dir / "manifest.csv", args.nonce,
                       verify_sha=not args.no_verify_sha, model=args.model)
    target = Target(args.url, read_api_key(args.key_file), args.timeout_s)
    if not args.no_preflight:
        preflight(target)
    levels_out = args.levels_out or args.out.parent / "loadgen_levels.jsonl"
    log = lambda m: print(f"[loadgen {iso_ms(now_ms())}] {m}", file=sys.stderr, flush=True)  # noqa: E731

    soft, hard = raise_nofile()
    procs_max = prepare_workers(max(args.levels), args.procs)   # every worker started before the first level
    log(f"{args.config}: model {args.model} · {len(items)} items in ORDER (first {items[0].id}) · levels {args.levels} · "
        f"warm-up {args.warmup:g}s + measure {args.measure:g}s · max_tokens {MAX_TOKENS} · SLO ttft p95 <= "
        f"{args.slo_ttft_p95_ms:g} ms, speed p5 >= {args.slo_speed_p5_tps:g} tok/s, errors < {args.slo_error_pct:g}% · "
        f"ulimit -n {soft}/{hard} · up to {procs_max} worker proc · -> {args.out}")

    writer = RawWriter(args.out)
    capacity, fails_in_row, done = 0, 0, []
    try:
        for n in args.levels:
            run = next_run(args.out, args.config, n)
            p = prepare_workers(n, args.procs)
            level_start = now_ms() + 300            # every user of every worker starts from the same instant
            stop = level_start + round((args.warmup + args.measure) * 1000)
            base = {"tag": tag, "config": args.config, "n": n, "run": run, "level_start": iso_ms(level_start)}
            log(f"level n={n} run={run} start {iso_ms(level_start)} ({p} proc)")
            recs = run_closed_loop(target, items, n, level_start, stop, base, writer, procs=args.procs)
            st = level_stats(recs, level_start, args.warmup, args.measure, args.slo_ttft_p95_ms,
                             args.slo_speed_p5_tps, args.slo_error_pct)
            note, busy = client_note(LAST_CLIENT_STATS)
            row = {"config": args.config, "n": n, "run": run, "level_start": iso_ms(level_start),
                   "warmup_s": args.warmup, "measure_s": args.measure, "model": args.model,
                   **{k: v for k, v in st.items() if k != "upstreams"}, "upstreams": st["upstreams"],
                   "client": LAST_CLIENT_STATS[:], "client_may_limit": busy}
            levels_out.parent.mkdir(parents=True, exist_ok=True)
            with levels_out.open("a", encoding="utf-8") as f:
                f.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")
            done.append(row)
            log(f"level n={n} run={run}: counted={st['requests']} errors={st['errors']} ({st['error_rate_pct']}%) "
                f"stream_broken={st['stream_broken']} ttft_p95={st['ttft_p95_ms']} ms speed_p5={st['speed_p5_tps']} "
                f"tok/s rps={st['throughput_rps']} tok/s_total={st['tokens_per_s']} upstreams={st['upstreams']} "
                f"-> {'PASS' if st['pass'] else 'FAIL'} · {note}")
            if busy:
                log("WARNING: the load generator itself was busy in this level (lag / cpu / worker error): "
                    "rerun with more --procs before trusting a FAIL here")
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
        if _POOL is not None:
            _POOL.close()
    log(f"{args.config}: capacity = {capacity} · levels run: {[d['n'] for d in done]}")
    keep = ("n", "run", "requests", "errors", "error_rate_pct", "ttft_p95_ms", "speed_p5_tps", "throughput_rps",
            "tokens_per_s", "stream_broken", "pass")
    print(json.dumps({"config": args.config, "capacity": capacity,
                      "levels": [{k: d[k] for k in keep} for d in done]}, ensure_ascii=False))


if __name__ == "__main__":
    main()

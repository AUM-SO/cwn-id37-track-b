#!/usr/bin/env python3
"""VoiceOfCustomer · B14 · Live Training Dashboard - data server (track B · Qwen3-4B-Instruct-2507 QLoRA).
Runs ON the rented machine and is reached only through an SSH tunnel (homework README, evidence step 4).

    # rented machine
    python3 dashboard/server.py                                # 127.0.0.1:8765 only (never open to the internet)
    # our machine
    ssh -N -L 8765:127.0.0.1:8765 -p <port> root@<host> &
    node dashboard/capture.js --phase train --state ~/.vast_state.json      # frames every 20 s, uploaded back here

GET  /              index.html (+ app.js, style.css)  ·  1280 x 720, 4 panels + corner
GET  /api/state     JSON for the 4 panels + the corner:
     utc · nonce · tag · phase (~/hw/PHASE) · evidence_sha (short sha of the last commit in ~/evidence)
     gpus   nvidia-smi of every GPU: util %, memory used / total MiB (read at most every 2 s; the page asks every 2 s)
     train  train-log.csv (step, train_loss; bucket means, <= 400 points) + val-log.csv (step, epoch, val_loss,
            val_metric = macro_f1) + the last train-log row (ts_utc, step, epoch, loss, lr, gpu_mem_mb)
     eval   baseline_predictions.jsonl and predictions.jsonl: answered / total (rows of manifest.csv), errors
            (error set or answer null), answers per upstream (last address of X-Upstream), labels of answer
PUT  /upload/<phase>_<NNNN>.jpg   timelapse frame from capture.js (through the same tunnel) -> written atomically to
     ~/evidence/evidence/live/timelapse/frames/ (where recorder.py hashes it). Only train_/eval_NNNN.jpg, JPEG data,
     <= 2 MB. The same name again with the same bytes = 200 (a retry); with other bytes = 409 (never overwritten).
     Answer: {"name", "bytes", "sha256", "received_utc"}.

--demo [DIR]  writes example files (train-log.csv, val-log.csv, manifest.csv, both predictions files, PHASE) to DIR
              (default: a new temporary folder), reads them instead of ~/hw and shows made-up GPU values. The page
              then says DEMO DATA in the corner: for the layout test and capture.js --rehearse, never for evidence.
Only the Python standard library is used. Nothing here reads or returns the API key.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
STATIC = {"/": ("index.html", "text/html; charset=utf-8"), "/index.html": ("index.html", "text/html; charset=utf-8"),
          "/app.js": ("app.js", "text/javascript; charset=utf-8"), "/style.css": ("style.css", "text/css; charset=utf-8")}
MAX_POINTS = 400
MAX_UPLOAD = 2 * 1024 * 1024
FRAME_NAME = re.compile(r"^(train|eval)_\d{4}\.jpg$")
LABELS = ("pos", "neu", "neg", "q")


def default_nonce() -> tuple[str | None, str | None]:
    """(NONCE, STUDENT_TAG) from the environment, else ai/common/nonce.py of this repository"""
    nonce, tag = os.environ.get("NONCE"), os.environ.get("STUDENT_TAG")
    if not nonce:
        try:
            sys.path.insert(0, str(HERE.parent / "ai"))
            from common import nonce as nmod          # noqa: E402
            nonce, tag = nmod.NONCE, tag or nmod.STUDENT_TAG
        except Exception:
            pass
    return nonce, tag


class Cfg:
    hw = Path(os.environ.get("HW_HOME", Path.home() / "hw"))
    res = Path(os.environ.get("HW_RESULTS", hw / "results"))
    evidence = Path(os.environ.get("EVIDENCE_DIR", Path.home() / "evidence"))
    frames = evidence / "evidence" / "live" / "timelapse" / "frames"
    demo = False
    t_start = time.time()


_gpu_cache = {"t": 0.0, "v": []}
_gpu_lock = threading.Lock()
_upload_lock = threading.Lock()


def utc_now() -> str:
    t = time.time_ns() // 1_000_000
    return datetime.fromtimestamp(t // 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S") + f".{t % 1000:03d}Z"


def demo_gpus() -> list[dict]:
    t = time.time() - Cfg.t_start
    out = []
    for i, ph in ((0, 0.0), (1, 1.7)):
        util = max(0.0, min(100.0, 78 + 18 * math.sin(t / 9 + ph)))
        out.append({"index": i, "name": "NVIDIA GeForce RTX 4090 (demo)", "util": round(util),
                    "mem_used": 17800 + 900 * i + round(300 * math.sin(t / 13 + ph)), "mem_total": 24564})
    return out


def gpus() -> list[dict]:
    if Cfg.demo:
        return demo_gpus()
    with _gpu_lock:
        if time.time() - _gpu_cache["t"] < 2:
            return _gpu_cache["v"]
        out = []
        try:
            p = subprocess.run(["nvidia-smi", "--query-gpu=index,name,utilization.gpu,memory.used,memory.total",
                                "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=5)
            for line in p.stdout.strip().splitlines():
                i, name, util, used, total = [x.strip() for x in line.split(",")]
                out.append({"index": int(i), "name": name, "util": float(util), "mem_used": float(used),
                            "mem_total": float(total)})
        except (OSError, ValueError, subprocess.SubprocessError):
            out = []
        _gpu_cache.update(t=time.time(), v=out)
        return out


def read_csv(path: Path) -> list[dict]:
    try:
        with path.open(newline="", encoding="utf-8") as f:
            return list(csv.DictReader(f))
    except OSError:
        return []


def fnum(x):
    try:
        v = float(x)
        return v if v == v else None
    except (TypeError, ValueError):
        return None


def train_state() -> dict:
    tl = read_csv(Cfg.res / "train" / "train-log.csv")
    vl = read_csv(Cfg.res / "train" / "val-log.csv")
    stride = max(1, -(-len(tl) // MAX_POINTS))
    pts = []
    for k in range(0, len(tl), stride):              # mean of each bucket: the curve keeps its shape
        chunk = [fnum(r.get("train_loss")) for r in tl[k:k + stride]]
        chunk = [c for c in chunk if c is not None]
        if chunk:
            pts.append([fnum(tl[min(k + stride, len(tl)) - 1].get("step")), sum(chunk) / len(chunk)])
    last = tl[-1] if tl else {}
    return {"train": pts, "rows": len(tl),
            "val": [[fnum(r.get("step")), fnum(r.get("epoch")), fnum(r.get("val_loss")), fnum(r.get("val_metric"))]
                    for r in vl],
            "last": {"ts_utc": last.get("ts_utc"), "step": fnum(last.get("step")), "epoch": fnum(last.get("epoch")),
                     "lr": fnum(last.get("lr")), "train_loss": fnum(last.get("train_loss")),
                     "gpu_mem_mb": fnum(last.get("gpu_mem_mb"))}}


def manifest_total() -> int | None:
    for p in (Cfg.res / "quality" / "manifest.csv", Cfg.hw / "hidden_eval" / "manifest.csv"):
        rows = read_csv(p)
        if rows:
            return len(rows)
    return None


def eval_state() -> dict:
    out: dict = {"total": manifest_total()}
    for key, name in (("baseline", "baseline_predictions.jsonl"), ("trained", "predictions.jsonl")):
        done = errors = 0
        ups: dict[str, int] = {}
        labels = dict.fromkeys(LABELS + ("other",), 0)
        last = None
        try:
            with (Cfg.res / "quality" / name).open(encoding="utf-8") as f:
                for line in f:
                    try:
                        r = json.loads(line)
                    except ValueError:
                        continue
                    done += 1
                    ans = r.get("answer")
                    if r.get("error") is not None or ans is None:
                        errors += 1
                    elif isinstance(ans, dict):
                        lab = ans.get("label")
                        labels[lab if lab in LABELS else "other"] += 1
                    u = (r.get("x_upstream") or "-").split(",")[-1].strip()
                    ups[u] = ups.get(u, 0) + 1
                    last = r.get("t_recv") or last
            out[key] = {"done": done, "errors": errors, "per_upstream": dict(sorted(ups.items())),
                        "labels": labels, "last_t_recv": last}
        except OSError:
            out[key] = None
    return out


def evidence_sha() -> str | None:
    if Cfg.demo:
        return "demo000"
    try:
        p = subprocess.run(["git", "-C", str(Cfg.evidence), "log", "-1", "--format=%h"],
                           capture_output=True, text=True, timeout=5)
        return p.stdout.strip() or None
    except (OSError, subprocess.SubprocessError):
        return None


def state(nonce: str | None, tag: str | None) -> dict:
    try:
        phase = (Cfg.hw / "PHASE").read_text(encoding="utf-8").strip()
    except OSError:
        phase = None
    return {"utc": utc_now(), "nonce": nonce, "tag": tag, "phase": phase, "evidence_sha": evidence_sha(),
            "demo": Cfg.demo, "gpus": gpus(), "train": train_state(), "eval": eval_state()}


def save_frame(name: str, data: bytes) -> tuple[int, dict]:
    """atomic write of one timelapse frame; (http code, answer)"""
    if not FRAME_NAME.match(name):
        return 400, {"error": "name must be train_NNNN.jpg or eval_NNNN.jpg"}
    if not data.startswith(b"\xff\xd8"):
        return 400, {"error": "not JPEG data"}
    sha = hashlib.sha256(data).hexdigest()
    dest = Cfg.frames / name
    with _upload_lock:
        Cfg.frames.mkdir(parents=True, exist_ok=True)
        if dest.exists():
            old = hashlib.sha256(dest.read_bytes()).hexdigest()
            if old != sha:
                return 409, {"error": f"{name} already exists with other bytes (never overwritten)", "sha256": old}
        else:
            # written outside evidence/live first so recorder.py never sees a half-written frame
            inc = Cfg.hw / ".frames-incoming"
            inc.mkdir(parents=True, exist_ok=True)
            fd, tmp = tempfile.mkstemp(prefix=name + ".", dir=inc)
            with os.fdopen(fd, "wb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
            try:
                os.replace(tmp, dest)
            except OSError:                       # another file system: copy then rename inside the frames folder
                part = Cfg.frames / f".{name}.part"
                shutil.move(tmp, part)
                os.replace(part, dest)
    return 200, {"name": name, "bytes": len(data), "sha256": sha, "received_utc": utc_now()}


def make_handler(nonce, tag):
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def _send(self, code: int, body: bytes, ctype: str) -> None:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _json(self, code: int, obj: dict) -> None:
            self._send(code, json.dumps(obj, ensure_ascii=False).encode(), "application/json")

        def do_GET(self):
            path = self.path.split("?", 1)[0]
            if path == "/api/state":
                return self._json(200, state(nonce, tag))
            if path in STATIC:
                name, ctype = STATIC[path]
                return self._send(200, (HERE / name).read_bytes(), ctype)
            self._send(404, b"not found", "text/plain")

        def do_PUT(self):
            path = self.path.split("?", 1)[0]
            if not path.startswith("/upload/"):
                return self._send(404, b"not found", "text/plain")
            try:
                n = int(self.headers.get("Content-Length") or -1)
            except ValueError:
                n = -1
            if n < 0 or n > MAX_UPLOAD:
                self.close_connection = True
                return self._json(413 if n > MAX_UPLOAD else 411, {"error": f"Content-Length 0..{MAX_UPLOAD} required"})
            data = self.rfile.read(n)
            code, ans = save_frame(path[len("/upload/"):], data)
            if code == 200:
                print(f"[dashboard {ans['received_utc']}] frame {ans['name']} {ans['bytes'] // 1024} KB -> {Cfg.frames}",
                      flush=True)
            self._json(code, ans)

    return H


# ---------------------------------------------------------------- demo files (layout test / rehearsal only)
def write_demo(root: Path, tag: str) -> None:
    import random
    rnd = random.Random(7)
    tr, q = root / "results" / "train", root / "results" / "quality"
    tr.mkdir(parents=True, exist_ok=True)
    q.mkdir(parents=True, exist_ok=True)
    (root / "PHASE").write_text("train\n", encoding="utf-8")
    t0 = datetime(2026, 12, 22, 9, 0, 0, tzinfo=timezone.utc).timestamp()
    iso = lambda s: datetime.fromtimestamp(t0 + s, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: E731
    steps_per_epoch, steps = 250, 610
    with (tr / "train-log.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["tag", "ts_utc", "step", "epoch", "train_loss", "lr", "gpu_mem_mb"])
        for s in range(1, steps + 1):
            loss = 0.12 + 1.9 * math.exp(-s / 45) + 0.05 * math.exp(-s / 400) + rnd.gauss(0, 0.025)
            lr = 2e-4 * min(1.0, s / 30) * (0.5 + 0.5 * math.cos(math.pi * s / (3 * steps_per_epoch)))
            w.writerow([tag, iso(4.1 * s), s, f"{s / steps_per_epoch:.4f}", f"{max(0.02, loss):.6f}", f"{lr:.3e}",
                        17200 + rnd.randint(0, 600)])
    with (tr / "val-log.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["tag", "ts_utc", "epoch", "step", "val_loss", "val_metric"])
        for e, (vl, f1) in enumerate(((0.214, 0.612), (0.171, 0.684)), 1):
            w.writerow([tag, iso(4.1 * e * steps_per_epoch + 60), e, e * steps_per_epoch, vl, f1])
    total = 200
    ids = [hashlib.sha256(f"demo:{i}".encode()).hexdigest()[:10] for i in range(total)]
    with (q / "manifest.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["id", "sha256"])
        for i in ids:
            w.writerow([i, hashlib.sha256(i.encode()).hexdigest()])
    for name, model, n, errs in (("baseline_predictions.jsonl", "baseline", total, {37}),
                                 ("predictions.jsonl", "trained", 150, set())):
        with (q / name).open("w", encoding="utf-8") as f:
            for k in range(n):
                up = "127.0.0.1:8001" if k % 2 == 0 else "127.0.0.1:8002"
                lab = rnd.choice(LABELS) if model == "baseline" else LABELS[(k * 7) % 4]
                err = "timeout: no complete answer within 60 s" if k in errs else None
                f.write(json.dumps({"tag": tag, "id": ids[k], "model": model, "request_id": "%032x" % k,
                                    "x_upstream": up, "t_send": iso(3000 + k)[:-1] + ".000Z",
                                    "t_recv": iso(3000 + k)[:-1] + ".180Z", "status": 0 if err else 200,
                                    "raw": {}, "answer": None if err else {"label": lab, "conf_pct": 90},
                                    "error": err}) + "\n")


def main() -> None:
    nonce0, tag0 = default_nonce()
    ap = argparse.ArgumentParser(description="VoiceOfCustomer Live Training Dashboard server (rented machine)")
    ap.add_argument("--host", default="127.0.0.1", help="keep 127.0.0.1: the page is reached via SSH tunnel")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--nonce", default=nonce0)
    ap.add_argument("--tag", default=tag0)
    ap.add_argument("--hw-home", type=Path, default=None, help="default: $HW_HOME or ~/hw")
    ap.add_argument("--frames-dir", type=Path, default=None,
                    help="where uploaded frames go (default: ~/evidence/evidence/live/timelapse/frames)")
    ap.add_argument("--demo", nargs="?", const="", default=None, metavar="DIR",
                    help="example files + made-up GPU values (layout test / capture.js --rehearse only)")
    args = ap.parse_args()
    tag = args.tag if args.tag and "NONCE6" not in args.tag else (f"hw-37b-{args.nonce[:6]}" if args.nonce else None)
    if args.demo is not None:
        root = Path(args.demo) if args.demo else Path(tempfile.mkdtemp(prefix="voc-dash-demo-"))
        write_demo(root, tag or "demo")
        Cfg.demo, Cfg.hw, Cfg.res = True, root, root / "results"
        Cfg.evidence = root / "evidence"
        Cfg.frames = Cfg.evidence / "evidence" / "live" / "timelapse" / "frames"
    elif args.hw_home:
        Cfg.hw, Cfg.res = args.hw_home, args.hw_home / "results"
    if args.frames_dir:
        Cfg.frames = args.frames_dir
    if args.host not in ("127.0.0.1", "localhost", "::1"):
        print(f"WARNING: listening on {args.host}: keep the dashboard behind the SSH tunnel", file=sys.stderr)
    srv = ThreadingHTTPServer((args.host, args.port), make_handler(args.nonce, tag))
    srv.daemon_threads = True
    print(f"[dashboard] http://{args.host}:{srv.server_address[1]}/  results={Cfg.res}  frames -> {Cfg.frames}  "
          f"tag={tag}{'  DEMO DATA' if Cfg.demo else ''}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""SiteGate · B11 · Live Training Dashboard - data server. Runs ON the rented machine, reached through an SSH tunnel.

    # rented machine
    NONCE=... python3 dashboard/server.py                      # 127.0.0.1:8765 only (never open to the internet)
    # our machine
    ssh -N -L 8765:127.0.0.1:8765 -p <port> root@<host>
    open http://127.0.0.1:8765/         (1280 x 720)  ·  node dashboard/capture.js ... takes the frames

GET /             index.html (+ app.js, style.css, blur.css)
GET /api/state    JSON for the 4 panels + the corner:
  utc · nonce · tag · phase (~/hw/PHASE) · evidence_sha (short sha of the last commit in ~/evidence)
  gpus      nvidia-smi of every GPU: util %, memory used / total MiB (read at most every 2 s; the page asks every 2 s)
  train     train-log.csv (step, train_loss, downsampled to <= 400 points) + val-log.csv (epoch, val_loss, val_metric)
  eval      for baseline_predictions.jsonl and predictions.jsonl: answered / total (manifest.csv rows),
            errors, answers per upstream (last address of X-Upstream)
Only the Python standard library is used. Nothing here reads or returns the API key.
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import subprocess
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
STATIC = {"/": ("index.html", "text/html; charset=utf-8"), "/index.html": ("index.html", "text/html; charset=utf-8"),
          "/app.js": ("app.js", "text/javascript; charset=utf-8"), "/style.css": ("style.css", "text/css; charset=utf-8"),
          "/blur.css": ("blur.css", "text/css; charset=utf-8")}
HW = Path(os.environ.get("HW_HOME", Path.home() / "hw"))
RES = Path(os.environ.get("HW_RESULTS", HW / "results"))
EVIDENCE = Path(os.environ.get("EVIDENCE_DIR", Path.home() / "evidence"))
MAX_POINTS = 400

_gpu_cache = {"t": 0.0, "v": []}
_gpu_lock = threading.Lock()


def utc_now() -> str:
    t = time.time()
    return datetime.fromtimestamp(int(t), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S") + f".{int(t * 1000) % 1000:03d}Z"


def gpus() -> list[dict]:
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
    tl = read_csv(RES / "train" / "train-log.csv")
    vl = read_csv(RES / "train" / "val-log.csv")
    stride = max(1, -(-len(tl) // MAX_POINTS))
    pts = []
    for k in range(0, len(tl), stride):              # mean of each bucket: the curve keeps its shape
        chunk = [fnum(r.get("train_loss")) for r in tl[k:k + stride]]
        chunk = [c for c in chunk if c is not None]
        if chunk:
            pts.append([fnum(tl[min(k + stride, len(tl)) - 1].get("step")), sum(chunk) / len(chunk)])
    last = tl[-1] if tl else {}
    return {"train": pts, "val": [[fnum(r.get("step")), fnum(r.get("epoch")), fnum(r.get("val_loss")),
                                   fnum(r.get("val_metric"))] for r in vl],
            "last": {"step": fnum(last.get("step")), "epoch": fnum(last.get("epoch")), "lr": fnum(last.get("lr")),
                     "train_loss": fnum(last.get("train_loss")), "gpu_mem_mb": fnum(last.get("gpu_mem_mb"))}}


def manifest_total() -> int | None:
    for p in (RES / "quality" / "manifest.csv", HW / "hidden_eval" / "manifest.csv"):
        rows = read_csv(p)
        if rows:
            return len(rows)
    return None


def eval_state() -> dict:
    out = {"total": manifest_total()}
    for key, name in (("baseline", "baseline_predictions.jsonl"), ("trained", "predictions.jsonl")):
        done = errors = 0
        ups: dict[str, int] = {}
        try:
            with (RES / "quality" / name).open(encoding="utf-8") as f:
                for line in f:
                    try:
                        r = json.loads(line)
                    except ValueError:
                        continue
                    done += 1
                    errors += r.get("answer") is None
                    u = (r.get("x_upstream") or "-").split(",")[-1].strip()
                    ups[u] = ups.get(u, 0) + 1
            out[key] = {"done": done, "errors": errors, "per_upstream": dict(sorted(ups.items()))}
        except OSError:
            out[key] = None
    return out


def evidence_sha() -> str | None:
    try:
        p = subprocess.run(["git", "-C", str(EVIDENCE), "log", "-1", "--format=%h", "--all"],
                           capture_output=True, text=True, timeout=5)
        return p.stdout.strip() or None
    except (OSError, subprocess.SubprocessError):
        return None


def state(nonce: str | None, tag: str | None) -> dict:
    try:
        phase = (HW / "PHASE").read_text(encoding="utf-8").strip()
    except OSError:
        phase = None
    return {"utc": utc_now(), "nonce": nonce, "tag": tag, "phase": phase, "evidence_sha": evidence_sha(),
            "gpus": gpus(), "train": train_state(), "eval": eval_state()}


def make_handler(nonce, tag):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, code: int, body: bytes, ctype: str) -> None:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = self.path.split("?", 1)[0]
            if path == "/api/state":
                return self._send(200, json.dumps(state(nonce, tag)).encode(), "application/json")
            if path in STATIC:
                name, ctype = STATIC[path]
                return self._send(200, (HERE / name).read_bytes(), ctype)
            self._send(404, b"not found", "text/plain")

    return H


def main() -> None:
    ap = argparse.ArgumentParser(description="SiteGate Live Training Dashboard server (rented machine)")
    ap.add_argument("--host", default="127.0.0.1", help="keep 127.0.0.1: the page is reached via SSH tunnel")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--nonce", default=os.environ.get("NONCE"))
    ap.add_argument("--tag", default=os.environ.get("STUDENT_TAG"))
    args = ap.parse_args()
    tag = args.tag if args.tag and "NONCE6" not in args.tag else (f"hw-37a-{args.nonce[:6]}" if args.nonce else None)
    srv = ThreadingHTTPServer((args.host, args.port), make_handler(args.nonce, tag))
    print(f"[dashboard] http://{args.host}:{args.port}/  results={RES}  tag={tag}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()

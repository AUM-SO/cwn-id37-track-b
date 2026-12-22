"""SiteGate - GPU detect server (FastAPI + YOLO11s) with micro-batching.

One process = one GPU (CUDA_VISIBLE_DEVICES set by cluster.sh: 0 for ports 81xx, 1 for 82xx).
Requests go into a queue; ONE inference thread owns the model for the whole life of the process
(load, warm-up, every model call):

  MAX_BATCH=1        : one image per model call (configuration c1)
  MAX_BATCH=N > 1    : take every image already waiting (at most N) into one model call; when fewer
                       than N are waiting, wait at most MAX_WAIT_MS for more (configurations c2, c3)

Answer (DESIGN.md section 5):
  raw.boxes        every box with conf >= RAW_CONF (0.10): {"cls", "conf" (4 decimals), "xyxy" (original pixels)}
  raw.conf_threshold / raw.imgsz
  answer           {P, NH, NM, NV} = boxes with conf >= conf_threshold of Person / NO-Hardhat / NO-Mask /
                   NO-Safety Vest

conf_threshold: env CONF_THRESHOLD, otherwise "conf_threshold" in TRAIN_CONFIG (train-config.json),
otherwise 0.25. The same value is used for best.pt and baseline.pt.

Environment: MODEL_PATH, SERVER_ID, API_KEY (required), MAX_BATCH (32), MAX_WAIT_MS (5), IMGSZ (640),
RAW_CONF (0.10), CONF_THRESHOLD, TRAIN_CONFIG, MAX_UPLOAD_MB (32), GPU_MEM_FRACTION (0 = no limit).
Run: python -m uvicorn server:app --host 127.0.0.1 --port 8101 --workers 1
"""
import asyncio
import hmac
import json
import os
import queue
import threading
import time
from contextlib import asynccontextmanager

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse

MODEL_PATH = os.environ.get("MODEL_PATH", "best.pt")
SERVER_ID = os.environ.get("SERVER_ID", "server-1")
API_KEY = os.environ.get("API_KEY", "")
MAX_BATCH = int(os.environ.get("MAX_BATCH", "32"))
MAX_WAIT_MS = float(os.environ.get("MAX_WAIT_MS", "5"))
IMGSZ = int(os.environ.get("IMGSZ", "640"))
RAW_CONF = float(os.environ.get("RAW_CONF", "0.10"))
TRAIN_CONFIG = os.environ.get("TRAIN_CONFIG", "")
MAX_UPLOAD_BYTES = int(os.environ.get("MAX_UPLOAD_MB", "32")) * 1024 * 1024
# share of GPU memory this process may use: 4 servers warming up on one GPU at once must not hit CUDA OOM
GPU_MEM_FRACTION = float(os.environ.get("GPU_MEM_FRACTION", "0") or "0")

# the 4 classes that make up the answer (names as in data.yaml of the dataset)
ANSWER_CLASSES = {"Person": "P", "NO-Hardhat": "NH", "NO-Mask": "NM", "NO-Safety Vest": "NV"}


def _conf_threshold() -> float:
    if os.environ.get("CONF_THRESHOLD"):
        return float(os.environ["CONF_THRESHOLD"])
    if TRAIN_CONFIG and os.path.isfile(TRAIN_CONFIG):
        with open(TRAIN_CONFIG, encoding="utf-8") as f:
            value = json.load(f).get("conf_threshold")
        if value is not None:
            return float(value)
    return 0.25


CONF_THRESHOLD = _conf_threshold()

if not API_KEY:
    raise SystemExit("API_KEY is not set")
if not 1 <= MAX_BATCH <= 256:
    raise SystemExit(f"MAX_BATCH must be 1..256, got {MAX_BATCH}")
if not 0 <= MAX_WAIT_MS <= 1000:
    raise SystemExit(f"MAX_WAIT_MS must be 0..1000, got {MAX_WAIT_MS}")
if not 0.10 <= CONF_THRESHOLD <= 0.90:
    raise SystemExit(f"conf_threshold must be 0.10..0.90, got {CONF_THRESHOLD}")
if not 0 < RAW_CONF <= CONF_THRESHOLD:
    raise SystemExit(f"RAW_CONF must be > 0 and <= conf_threshold, got {RAW_CONF}")
MODE = "single" if MAX_BATCH == 1 else "micro"


class Job:
    __slots__ = ("image", "loop", "future", "t_enqueue")

    def __init__(self, image, loop):
        self.image = image
        self.loop = loop
        self.future = loop.create_future()
        self.t_enqueue = time.perf_counter()


def _answer(boxes):
    out = {"P": 0, "NH": 0, "NM": 0, "NV": 0}
    for b in boxes:
        key = ANSWER_CLASSES.get(b["cls"])
        if key and b["conf"] >= CONF_THRESHOLD:
            out[key] += 1
    return out


class InferenceWorker(threading.Thread):
    """The only thread that ever touches the model."""

    def __init__(self):
        super().__init__(name="inference-worker", daemon=True)
        self.jobs: "queue.Queue[Job | None]" = queue.Queue()
        self.ready = threading.Event()
        self.error: str | None = None
        self.device = None
        self.names: dict[int, str] = {}
        self.model = None
        self.warmed = 0
        self.calls = 0
        self.images = 0

    def _predict(self, images):
        # RAW_CONF (0.10) here: raw.boxes keeps every box >= 0.10, the answer filters by conf_threshold
        return self.model.predict(images, imgsz=IMGSZ, conf=RAW_CONF, verbose=False)

    def _load_and_warmup(self):
        import torch
        from ultralytics import YOLO

        self.device = "cuda:0" if torch.cuda.is_available() else "cpu"
        if self.device != "cpu" and 0 < GPU_MEM_FRACTION < 1:
            torch.cuda.set_per_process_memory_fraction(GPU_MEM_FRACTION, 0)
        self.model = YOLO(MODEL_PATH)
        self.model.to(self.device)
        self.names = {int(k): str(v) for k, v in dict(self.model.names).items()}
        dummy = np.random.default_rng(0).integers(0, 255, (IMGSZ, IMGSZ, 3), dtype=np.uint8)
        self._predict([dummy])                       # first call: predictor + CUDA init
        for n in range(1, MAX_BATCH + 1):            # every batch size this server can produce
            self._predict([dummy] * n)
            self.warmed = n

    def _take_batch(self):
        first = self.jobs.get()                      # block until there is work
        if first is None:
            return None
        batch = [first]
        if MAX_BATCH > 1:
            deadline = time.perf_counter() + MAX_WAIT_MS / 1000.0
            while len(batch) < MAX_BATCH:
                remaining = deadline - time.perf_counter()
                try:                                 # all that is waiting comes at once, then wait to the deadline
                    job = self.jobs.get_nowait() if remaining <= 0 else self.jobs.get(timeout=remaining)
                except queue.Empty:
                    break
                if job is None:
                    self.jobs.put(None)
                    break
                batch.append(job)
        return batch

    def _result(self, job, res, batch_size, t0, model_ms):
        boxes = res.boxes
        xyxy = boxes.xyxy.cpu().numpy()
        confs = boxes.conf.cpu().numpy()
        clss = boxes.cls.cpu().numpy().astype(int)
        raw_boxes = []
        for b, p, c in zip(xyxy, confs, clss):
            conf = round(float(p), 4)
            if conf < RAW_CONF:
                continue
            raw_boxes.append({
                "cls": self.names.get(int(c), str(int(c))),
                "conf": conf,
                "xyxy": [round(float(v), 1) for v in b],
            })
        raw_boxes.sort(key=lambda x: -x["conf"])
        return {
            "server": SERVER_ID,
            "batch_size": batch_size,
            "queue_ms": round((t0 - job.t_enqueue) * 1000, 2),
            "model_ms": round(model_ms, 2),
            "image": {"width": int(job.image.shape[1]), "height": int(job.image.shape[0])},
            "raw": {"boxes": raw_boxes, "conf_threshold": CONF_THRESHOLD, "imgsz": IMGSZ},
            "answer": _answer(raw_boxes),
        }

    def run(self):
        try:
            self._load_and_warmup()
        except Exception as exc:                     # reported by lifespan: the port never opens
            self.error = f"{type(exc).__name__}: {exc}"
            self.ready.set()
            return
        self.ready.set()
        while True:
            batch = self._take_batch()
            if batch is None:
                return
            t0 = time.perf_counter()
            try:
                results = self._predict([j.image for j in batch])
                model_ms = (time.perf_counter() - t0) * 1000
                outs = [self._result(j, r, len(batch), t0, model_ms) for j, r in zip(batch, results)]
                self.calls += 1
                self.images += len(batch)
                for job, out in zip(batch, outs):
                    job.loop.call_soon_threadsafe(_resolve, job.future, out, None)
            except Exception as exc:
                for job in batch:
                    job.loop.call_soon_threadsafe(_resolve, job.future, None, exc)


def _resolve(future, value, exc):
    if future.done():                                # client went away
        return
    if exc is not None:
        future.set_exception(exc)
    else:
        future.set_result(value)


worker = InferenceWorker()


@asynccontextmanager
async def lifespan(app: FastAPI):
    worker.start()
    await asyncio.to_thread(worker.ready.wait)       # the port opens only after warm-up
    if worker.error:
        raise RuntimeError(f"model startup failed: {worker.error}")
    yield
    worker.jobs.put(None)


app = FastAPI(title="SiteGate detect API", lifespan=lifespan)


def _key_ok(request: Request) -> bool:
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    return scheme.lower() == "bearer" and hmac.compare_digest(token.strip().encode(), API_KEY.encode())


@app.middleware("http")
async def auth_before_body(request: Request, call_next):
    # a wrong key is refused before the upload body is read (NGINX checks it first as well)
    if request.url.path.startswith("/v1/") and not _key_ok(request):
        return JSONResponse({"detail": "missing or invalid API key"}, status_code=401,
                            headers={"WWW-Authenticate": "Bearer"})
    return await call_next(request)


@app.get("/health")
async def health():
    ok = worker.ready.is_set() and worker.error is None and worker.is_alive()
    body = {
        "status": "ready" if ok else "not_ready",
        "server": SERVER_ID,
        "mode": MODE,
        "max_batch": MAX_BATCH,
        "max_wait_ms": MAX_WAIT_MS if MAX_BATCH > 1 else 0,
        "imgsz": IMGSZ,
        "raw_conf": RAW_CONF,
        "conf_threshold": CONF_THRESHOLD,
        "model": os.path.basename(MODEL_PATH),
        "device": worker.device,
        "cuda_visible_devices": os.environ.get("CUDA_VISIBLE_DEVICES"),
        "classes": list(worker.names.values()),
        "warmed_batch_sizes": worker.warmed,
        "queue_len": worker.jobs.qsize(),
        "model_calls": worker.calls,
        "images": worker.images,
    }
    return JSONResponse(body, status_code=200 if ok else 503)


def _decode(data: bytes):
    return cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)


@app.post("/v1/detect")
async def detect(file: UploadFile = File(...)):
    data = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="file too large")
    image = await asyncio.to_thread(_decode, data) if data else None
    if image is None:
        raise HTTPException(status_code=400, detail="file is not a readable image")
    job = Job(image, asyncio.get_running_loop())
    worker.jobs.put(job)
    try:
        out = await job.future
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"inference failed: {type(exc).__name__}")
    return {"filename": file.filename, **out}

"""SiteGate mock AI (DESIGN §5, §7.3). PORT, SERVER_NAME, MOCK_DELAY_MS, AI_API_KEY."""
import asyncio, os, re, time
from fastapi import FastAPI, File, Header, Request, UploadFile
from fastapi.responses import JSONResponse

PORT = int(os.getenv("PORT", "8101"))
SERVER_NAME = os.getenv("SERVER_NAME", f"mock-ai-{PORT}")
DELAY_MS = float(os.getenv("MOCK_DELAY_MS", "200"))
API_KEY = os.getenv("AI_API_KEY", "hw-ai-key")
CONF_THRESHOLD, IMGSZ = 0.25, 640
PAT = re.compile(r"^p(\d+)_nh(\d+)_nm(\d+)_nv(\d+)", re.I)
CLASSES = [("Person", "P"), ("NO-Hardhat", "NH"), ("NO-Mask", "NM"), ("NO-Safety Vest", "NV")]

app = FastAPI()


@app.get("/health")
def health():
    return {"status": "ok", "server": SERVER_NAME}


def counts_from(name: str):
    m = PAT.match(os.path.basename(name or ""))
    return tuple(int(x) for x in m.groups()) if m else (3, 0, 0, 0)


@app.post("/v1/detect")
async def detect(request: Request, file: UploadFile = File(...),
                 authorization: str = Header(default=""),
                 x_attempt: str = Header(default="1")):
    if authorization != f"Bearer {API_KEY}":
        return JSONResponse({"error": "unauthorized"}, status_code=401)
    t0 = time.perf_counter()
    name = file.filename or ""
    await file.read()
    low = name.lower()
    if DELAY_MS > 0:
        await asyncio.sleep(DELAY_MS / 1000)
    if "poison" in low:
        return JSONResponse({"error": "poison"}, status_code=500)
    if "fail2" in low:
        try:
            attempt = int(x_attempt)
        except ValueError:
            attempt = 1
        if attempt <= 2:
            return JSONResponse({"error": "fail2", "attempt": attempt}, status_code=500)
    vals = counts_from(name)
    boxes, answer, k = [], {}, 0
    for (cls, key), n in zip(CLASSES, vals):
        answer[key] = n
        for _ in range(n):
            x = 10 + (k * 37) % 500
            y = 20 + (k * 53) % 400
            boxes.append({"cls": cls, "conf": round(0.9 - (k % 5) * 0.08, 4),
                          "xyxy": [x, y, x + 90, y + 120]})
            k += 1
    # กรอบ conf ต่ำกว่าเกณฑ์ (อยู่ใน raw แต่ไม่นับใน answer)
    boxes.append({"cls": "Hardhat", "conf": 0.15, "xyxy": [5, 5, 40, 40]})
    return {"server": SERVER_NAME, "batch_size": 1,
            "model_ms": round((time.perf_counter() - t0) * 1000, 1),
            "raw": {"boxes": boxes, "conf_threshold": CONF_THRESHOLD, "imgsz": IMGSZ},
            "answer": answer}


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=PORT, log_level="warning")

"""VoiceOfCustomer mock AI รูปแบบ vLLM (DESIGN §5, §7.3).
env: PORT, SERVER_NAME, MOCK_DELAY_MS, AI_API_KEY"""
import asyncio, json, math, os, re, time, uuid
from fastapi import FastAPI, Header, Request
from fastapi.responses import JSONResponse, StreamingResponse

PORT = int(os.getenv("PORT", "8001"))
SERVER_NAME = os.getenv("SERVER_NAME", f"mock-ai-{PORT}")
DELAY_MS = float(os.getenv("MOCK_DELAY_MS", "200"))
API_KEY = os.getenv("AI_API_KEY", "hw-ai-key")
LEAD = re.compile(r"^\[\[([^\]:]*):(\d{1,3})\]\] ?")  # รูปแบบเดียวกับ web/lib/rules.ts
FILL_LP = -0.0001

app = FastAPI()


@app.get("/health")
def health():
    return {"status": "ok", "server": SERVER_NAME}


def parse_lead(text: str):
    """คืน (label, conf_pct); ไม่มีส่วนนำ = neu 90"""
    m = LEAD.match(text or "")
    if not m:
        return "neu", 90
    return m.group(1).lower(), max(0, min(100, int(m.group(2))))


def label_logprob(conf: int) -> float:
    """ln((conf+0.5)/100); conf 100 -> 0 เพื่อให้ floor(exp(x)*100) ได้ค่าเดิม"""
    return 0.0 if conf >= 100 else math.log((conf + 0.5) / 100)


def build_tokens(label: str, conf: int):
    return [("{\"", FILL_LP), ("label", FILL_LP), ("\":", FILL_LP), (" \"", FILL_LP),
            (json.dumps(label, ensure_ascii=False)[1:-1], label_logprob(conf)), ("\"}", FILL_LP)]


def user_text(messages) -> str:
    for m in reversed(messages):
        if isinstance(m, dict) and m.get("role") == "user":
            c = m.get("content")
            if isinstance(c, list):
                c = "".join(p.get("text", "") for p in c if isinstance(p, dict))
            return c if isinstance(c, str) else ""
    return ""


def err(status: int, msg: str, **extra):
    return JSONResponse({"error": msg, **extra}, status_code=status)


@app.post("/v1/chat/completions")
async def chat(request: Request, authorization: str = Header(default=""),
               x_attempt: str = Header(default="1")):
    if authorization != f"Bearer {API_KEY}":
        return err(401, "unauthorized")
    try:
        body = await request.json()
        messages = body["messages"]
        if not isinstance(body, dict) or not isinstance(messages, list) or not messages:
            raise ValueError
    except Exception:
        return err(400, "bad request")
    text = user_text(messages)
    if DELAY_MS > 0:
        await asyncio.sleep(DELAY_MS / 1000)
    low = text.lower()
    if "poison" in low:
        return err(500, "poison")
    if "fail2" in low:
        try:
            attempt = int(x_attempt)
        except ValueError:
            attempt = 1
        if attempt <= 2:
            return err(500, "fail2", attempt=attempt)

    label, conf = parse_lead(text)
    toks = build_tokens(label, conf)
    content = "".join(t for t, _ in toks)
    model = body.get("model") or "voc"
    cid = "chatcmpl-" + uuid.uuid4().hex[:24]
    created = int(time.time())
    prompt_tokens = max(1, sum(len(str(m.get("content", ""))) for m in messages if isinstance(m, dict)) // 4)
    usage = {"prompt_tokens": prompt_tokens, "completion_tokens": len(toks),
             "total_tokens": prompt_tokens + len(toks)}
    lp_items = [{"token": t, "logprob": lp, "top_logprobs": []} for t, lp in toks]

    if body.get("stream") is True:
        def sse(obj):
            return "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n"

        async def gen():
            base = {"id": cid, "object": "chat.completion.chunk", "created": created, "model": model}
            yield sse({**base, "choices": [{"index": 0, "delta": {"role": "assistant", "content": ""},
                                            "logprobs": None, "finish_reason": None}]})
            for i, item in enumerate(lp_items):
                last = i == len(lp_items) - 1
                yield sse({**base, "choices": [{"index": 0, "delta": {"content": item["token"]},
                                                "logprobs": {"content": [item]},
                                                "finish_reason": "stop" if last else None}]})
            yield sse({**base, "choices": [], "usage": usage})
            yield "data: [DONE]\n\n"

        return StreamingResponse(gen(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

    return {"id": cid, "object": "chat.completion", "created": created, "model": model,
            "choices": [{"index": 0, "finish_reason": "stop",
                         "message": {"role": "assistant", "content": content},
                         "logprobs": {"content": lp_items}}],
            "usage": usage}


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=PORT, log_level="warning")

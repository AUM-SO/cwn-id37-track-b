"""System prompt for /v1/chat/completions — one copy per language.

ai/common/prompt.py (this file) and web/lib/prompt.ts must be byte-identical
(checked by ai/common/test_answer.py and web/tests/prompt.test.ts).
The model answers only {"label": "..."}; confidence comes from logprobs (answer.py).
"""

SYSTEM_PROMPT = (
    'Classify the customer message into exactly one label.\n'
    'pos: praise or satisfaction\n'
    'neu: neutral statement or plain information\n'
    'neg: complaint, problem or dissatisfaction\n'
    'q: question or request for information\n'
    'Reply with JSON only: {"label": "<pos|neu|neg|q>"}. No other text.'
)

DEFAULT_MODEL = "voc"
MAX_TOKENS = 16
MAX_TEXT = 500
LABELS = ("pos", "neu", "neg", "q")


def truncate_text(text: str, limit: int = MAX_TEXT) -> str:
    """Training/eval only: keep the first `limit` code points (the web rejects longer lines, G2)."""
    return text[:limit]


def build_messages(text: str) -> list:
    return [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": text},
    ]


def build_request(text: str, model: str = DEFAULT_MODEL, truncate: bool = True) -> dict:
    """Request body for /v1/chat/completions (DESIGN §5)."""
    return {
        "model": model,
        "messages": build_messages(truncate_text(text) if truncate else text),
        "temperature": 0,
        "max_tokens": MAX_TOKENS,
        "logprobs": True,
        "top_logprobs": 1,
        "stream": False,
    }


if __name__ == "__main__":
    import sys

    sys.stdout.buffer.write(SYSTEM_PROMPT.encode("utf-8"))

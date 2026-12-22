"""/v1/chat/completions body -> {"raw", "answer"} (DESIGN §5, steps 1-4).

Same algorithm as web/lib/answer.ts; both are tested with ai/common/answer_cases.json.

 1. text = choices[0].message.content -> one JSON object whose "label" is a string
    (a single surrounding ``` / ```json fence is tolerated). Otherwise answer = None.
 2. Join every logprobs token into one string, find the character span of the "label"
    value (without quotes); raw["logprobs"] = tokens overlapping that span, in order.
 3. conf = exp(sum of their logprobs) · conf_pct = floor(conf * 100) clamped to 0-100.
    No overlapping token (e.g. logprobs missing) -> answer = None.
 4. answer = {"label": trimmed + lower-cased, "conf_pct": int}
    raw = {"text", "logprobs": [{"token", "logprob"}], "completion_tokens"}.
"""
import json
import math
import re

# Guards floor(conf * 100) against exp() rounding just under an integer (e.g. ln 0.8 -> 79.999...).
CONF_EPSILON = 1e-9

_FENCE_RE = re.compile(r"^```[A-Za-z0-9_-]*[ \t]*\r?\n?([\s\S]*?)\r?\n?[ \t]*```$")
_LABEL_VALUE_RE = re.compile(r'"label"[ \t\r\n]*:[ \t\r\n]*"((?:[^"\\\n]|\\[^\n])*)"')
_WS = " \t\n\r\f\v"


def _reject_constant(name):
    raise ValueError(f"non-standard JSON constant {name}")


def _loads(s):
    # Same acceptance as JavaScript JSON.parse: no NaN / Infinity.
    return json.loads(s, parse_constant=_reject_constant)


def _is_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _is_finite_number(v):
    return _is_number(v) and math.isfinite(v)


def _as_int(v):
    if isinstance(v, bool):
        return None
    if isinstance(v, int):
        return v
    if isinstance(v, float) and math.isfinite(v) and v.is_integer():
        return int(v)
    return None


def label_from_text(text):
    """Step 1: the "label" string of the single JSON object in `text`, or None."""
    if not isinstance(text, str):
        return None
    s = text.strip(_WS)
    fence = _FENCE_RE.match(s)
    if fence:
        s = fence.group(1)
    try:
        obj = _loads(s)
    except (ValueError, RecursionError):
        return None
    if not isinstance(obj, dict) or not isinstance(obj.get("label"), str):
        return None
    return obj["label"]


def token_list(choice):
    """The logprobs token list, or None when missing/malformed."""
    if not isinstance(choice, dict) or not isinstance(choice.get("logprobs"), dict):
        return None
    content = choice["logprobs"].get("content")
    if not isinstance(content, list):
        return None
    out = []
    for t in content:
        if not isinstance(t, dict) or not isinstance(t.get("token"), str) or not _is_finite_number(t.get("logprob")):
            return None
        out.append({"token": t["token"], "logprob": t["logprob"]})
    return out


def label_tokens(tokens):
    """Step 2: tokens overlapping the "label" value span of the joined token text."""
    joined = "".join(t["token"] for t in tokens)
    m = _LABEL_VALUE_RE.search(joined)
    if not m:
        return []
    start, end = m.span(1)
    out = []
    pos = 0
    for t in tokens:
        t_end = pos + len(t["token"])
        if pos < end and t_end > start:
            out.append({"token": t["token"], "logprob": t["logprob"]})
        pos = t_end
    return out


def conf_pct(logprobs):
    """Step 3: floor(exp(sum logprob) * 100) clamped to 0-100."""
    total = 0.0
    for t in logprobs:
        total += t["logprob"]
    pct = math.floor(math.exp(total) * 100 + CONF_EPSILON)
    return min(100, max(0, pct))


def normalise_label(label):
    return label.strip(_WS).lower()


def answer_from_completion(body):
    """Return {"raw": {...}, "answer": {...} | None} for one completion body (dict or JSON string)."""
    b = body
    if isinstance(b, (str, bytes)):
        try:
            b = _loads(b)
        except (ValueError, RecursionError):
            b = None
    raw = {"text": None, "logprobs": [], "completion_tokens": None}
    if not isinstance(b, dict):
        return {"raw": raw, "answer": None}

    usage = b.get("usage")
    if isinstance(usage, dict):
        raw["completion_tokens"] = _as_int(usage.get("completion_tokens"))
    choices = b.get("choices")
    choice = choices[0] if isinstance(choices, list) and choices else None
    message = choice.get("message") if isinstance(choice, dict) else None
    if isinstance(message, dict) and isinstance(message.get("content"), str):
        raw["text"] = message["content"]

    label = label_from_text(raw["text"])  # 1
    if label is None:
        return {"raw": raw, "answer": None}
    tokens = token_list(choice)  # 2
    if tokens is None:
        return {"raw": raw, "answer": None}
    raw["logprobs"] = label_tokens(tokens)
    if not raw["logprobs"]:  # 3
        return {"raw": raw, "answer": None}
    return {"raw": raw, "answer": {"label": normalise_label(label), "conf_pct": conf_pct(raw["logprobs"])}}  # 4


def answer_from_raw(raw):
    """Recompute `answer` from a stored raw (text + label tokens)."""
    if not isinstance(raw, dict) or not isinstance(raw.get("logprobs"), list) or not raw["logprobs"]:
        return None
    label = label_from_text(raw.get("text"))
    if label is None:
        return None
    lp = []
    for t in raw["logprobs"]:
        if not isinstance(t, dict) or not isinstance(t.get("token"), str) or not _is_finite_number(t.get("logprob")):
            return None
        lp.append({"token": t["token"], "logprob": t["logprob"]})
    return {"label": normalise_label(label), "conf_pct": conf_pct(lp)}

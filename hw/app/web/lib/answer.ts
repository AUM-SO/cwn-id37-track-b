/**
 * /v1/chat/completions body → { raw, answer } (DESIGN §5, steps 1–4).
 * Same algorithm as ai/common/answer.py; both are tested with ai/common/answer_cases.json.
 *
 *  1. text = choices[0].message.content → one JSON object whose `label` is a string
 *     (a single surrounding ``` / ```json fence is tolerated). Otherwise answer = null.
 *  2. Join every logprobs token into one string, find the character span of the `label`
 *     value (without quotes); raw.logprobs = tokens overlapping that span, in order.
 *  3. conf = exp(sum of their logprobs) · conf_pct = ⌊conf × 100⌋ clamped to 0–100.
 *     No overlapping token (e.g. logprobs missing) → answer = null.
 *  4. answer = { label: trimmed + lower-cased, conf_pct } · raw = { text, logprobs, completion_tokens }.
 *
 * Pure module: no rule thresholds, no I/O.
 */

export interface TokenLogprob {
  token: string;
  logprob: number;
}

export interface RawResult {
  text: string | null;
  logprobs: TokenLogprob[];
  completion_tokens: number | null;
}

export interface ParsedAnswer {
  label: string;
  conf_pct: number;
}

export interface CompletionResult {
  raw: RawResult;
  answer: ParsedAnswer | null;
}

/** Guards ⌊conf × 100⌋ against exp() rounding just under an integer (e.g. ln 0.8 → 79.999…). */
export const CONF_EPSILON = 1e-9;

const FENCE_RE = /^```[A-Za-z0-9_-]*[ \t]*\r?\n?([\s\S]*?)\r?\n?[ \t]*```$/;
const LABEL_VALUE_RE = /"label"[ \t\r\n]*:[ \t\r\n]*"((?:[^"\\\n]|\\[^\n])*)"/;
const TRIM_RE = /^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g;

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Step 1: the `label` string of the single JSON object in `text`, or null. */
export function labelFromText(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  let s = text.replace(TRIM_RE, '');
  const fence = FENCE_RE.exec(s);
  if (fence) s = fence[1];
  let obj: unknown;
  try {
    obj = JSON.parse(s);
  } catch {
    return null;
  }
  if (!isObject(obj) || typeof obj.label !== 'string') return null;
  return obj.label;
}

/** The logprobs token list, or null when missing/malformed. */
export function tokenList(choice: unknown): TokenLogprob[] | null {
  if (!isObject(choice) || !isObject(choice.logprobs)) return null;
  const content = choice.logprobs.content;
  if (!Array.isArray(content)) return null;
  const out: TokenLogprob[] = [];
  for (const t of content) {
    if (!isObject(t) || typeof t.token !== 'string' || typeof t.logprob !== 'number' || !Number.isFinite(t.logprob)) {
      return null;
    }
    out.push({ token: t.token, logprob: t.logprob });
  }
  return out;
}

/** Step 2: tokens overlapping the `label` value span of the joined token text. */
export function labelTokens(tokens: readonly TokenLogprob[]): TokenLogprob[] {
  const joined = tokens.map((t) => t.token).join('');
  const m = LABEL_VALUE_RE.exec(joined);
  if (!m) return [];
  const start = m.index + m[0].indexOf('"', m[0].indexOf(':')) + 1;
  const end = start + m[1].length;
  const out: TokenLogprob[] = [];
  let pos = 0;
  for (const t of tokens) {
    const tEnd = pos + t.token.length;
    if (pos < end && tEnd > start) out.push({ token: t.token, logprob: t.logprob });
    pos = tEnd;
  }
  return out;
}

/** Step 3: ⌊exp(Σ logprob) × 100⌋ clamped to 0–100. */
export function confPct(logprobs: readonly TokenLogprob[]): number {
  let sum = 0;
  for (const t of logprobs) sum += t.logprob;
  const pct = Math.floor(Math.exp(sum) * 100 + CONF_EPSILON);
  return Math.min(100, Math.max(0, pct));
}

/** Normalised label: ASCII-whitespace trimmed, lower-cased. */
export function normaliseLabel(label: string): string {
  return label.replace(TRIM_RE, '').toLowerCase();
}

export function answerFromCompletion(body: unknown): CompletionResult {
  let b: unknown = body;
  if (typeof b === 'string') {
    try {
      b = JSON.parse(b);
    } catch {
      b = null;
    }
  }
  const raw: RawResult = { text: null, logprobs: [], completion_tokens: null };
  if (!isObject(b)) return { raw, answer: null };

  const usage = b.usage;
  if (isObject(usage) && typeof usage.completion_tokens === 'number' && Number.isInteger(usage.completion_tokens)) {
    raw.completion_tokens = usage.completion_tokens;
  }
  const choice = Array.isArray(b.choices) ? b.choices[0] : undefined;
  const message = isObject(choice) ? choice.message : undefined;
  if (isObject(message) && typeof message.content === 'string') raw.text = message.content;

  // 1
  const label = labelFromText(raw.text);
  if (label === null) return { raw, answer: null };
  // 2
  const tokens = tokenList(choice);
  if (!tokens) return { raw, answer: null };
  raw.logprobs = labelTokens(tokens);
  // 3
  if (raw.logprobs.length === 0) return { raw, answer: null };
  // 4
  return { raw, answer: { label: normaliseLabel(label), conf_pct: confPct(raw.logprobs) } };
}

/** Recompute `answer` from a stored `raw` (text + label tokens), e.g. for checks of saved rows. */
export function answerFromRaw(raw: unknown): ParsedAnswer | null {
  if (!isObject(raw) || !Array.isArray(raw.logprobs) || raw.logprobs.length === 0) return null;
  const label = labelFromText(raw.text);
  if (label === null) return null;
  const lp: TokenLogprob[] = [];
  for (const t of raw.logprobs) {
    if (!isObject(t) || typeof t.token !== 'string' || typeof t.logprob !== 'number' || !Number.isFinite(t.logprob)) {
      return null;
    }
    lp.push({ token: t.token, logprob: t.logprob });
  }
  return { label: normaliseLabel(label), conf_pct: confPct(lp) };
}

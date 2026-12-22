/**
 * VoiceOfCustomer business rules — the single source for R1–R4 and G1–G10 (and G11 columns).
 *
 * All boundary comparisons are done with integers. Text length L is counted in Unicode code
 * points after removing the mock prefix `[[label:conf]]` (plus one following space) and
 * trimming. `BUG_MODE` is read here and nowhere else.
 *
 * Pure module: no DB, no Next.js imports, no logging. Safe to import from the dispatcher,
 * API routes, pages and unit tests.
 */

// ---------------------------------------------------------------------------
// Mode
// ---------------------------------------------------------------------------

export type RuleMode = 0 | 1;

export function parseRuleMode(v: string | undefined | null): RuleMode {
  return typeof v === 'string' && v.trim() === '1' ? 1 : 0;
}

/** Mode of this process (env `BUG_MODE`). Functions below take an optional override for tests. */
export const MODE: RuleMode = parseRuleMode(typeof process !== 'undefined' ? process.env.BUG_MODE : undefined);

// ---------------------------------------------------------------------------
// Statuses
// ---------------------------------------------------------------------------

export type ModelStatus = 'OK' | 'WARN' | 'ALERT' | 'INVALID';
export type FinalStatus = ModelStatus | 'ERROR';

/** G7 priority: INVALID > ALERT > WARN > OK. */
export const STATUS_PRIORITY: Readonly<Record<ModelStatus, number>> = { OK: 0, WARN: 1, ALERT: 2, INVALID: 3 };
export const MODEL_STATUSES: readonly ModelStatus[] = ['OK', 'WARN', 'ALERT', 'INVALID'];
export const FINAL_STATUSES: readonly FinalStatus[] = ['OK', 'WARN', 'ALERT', 'INVALID', 'ERROR'];
/** Statuses a reviewer may set (G8). */
export const OVERRIDE_STATUSES: readonly ModelStatus[] = MODEL_STATUSES;

export function isModelStatus(v: unknown): v is ModelStatus {
  return typeof v === 'string' && (MODEL_STATUSES as readonly string[]).includes(v);
}

export function isFinalStatus(v: unknown): v is FinalStatus {
  return typeof v === 'string' && (FINAL_STATUSES as readonly string[]).includes(v);
}

/** G7: the most important of several statuses. */
export function worstStatus(list: readonly ModelStatus[]): ModelStatus {
  let s: ModelStatus = 'OK';
  for (const x of list) if (STATUS_PRIORITY[x] > STATUS_PRIORITY[s]) s = x;
  return s;
}

// ---------------------------------------------------------------------------
// Text: mock prefix, L, splitting (G1/G2 input)
// ---------------------------------------------------------------------------

/** Mock prefix `[[<label>:<conf_pct>]]` + at most one following space. Not counted in L nor in the 500 cap. */
export const MOCK_PREFIX_RE = /^\[\[([^\]:]*):(\d{1,3})\]\] ?/;
/** Mock answer when a line has no prefix. */
export const MOCK_DEFAULT = Object.freeze({ label: 'neu', conf_pct: 90 });

/** Line without its mock prefix (untrimmed). */
export function stripMockPrefix(line: string): string {
  return line.replace(MOCK_PREFIX_RE, '');
}

/** Answer the mock gives for a line: prefix values (label lower-cased + trimmed, conf capped at 100) or `neu` 90. */
export function mockAnswer(line: string): Answer {
  const m = MOCK_PREFIX_RE.exec(line);
  if (!m) return { ...MOCK_DEFAULT };
  return { label: m[1].trim().toLowerCase(), conf_pct: Math.min(100, Number(m[2])) };
}

/** Unicode code points after trimming leading/trailing whitespace. */
export function codePointLength(s: string): number {
  return Array.from(s.trim()).length;
}

/** L = code points of the line after removing the mock prefix and trimming. */
export function textLength(line: string): number {
  return codePointLength(stripMockPrefix(line));
}

/**
 * Split the whole textbox into lines on `\n` or `\r\n`. One final line break does not create an
 * item; an empty textbox gives []. Other empty lines are kept (they fail G2 in `checkBatch`).
 */
export function splitText(text: string): string[] {
  if (typeof text !== 'string' || text === '') return [];
  const body = text.endsWith('\r\n') ? text.slice(0, -2) : text.endsWith('\n') ? text.slice(0, -1) : text;
  return body.split(/\r?\n/);
}

// ---------------------------------------------------------------------------
// R1–R4 + G7
// ---------------------------------------------------------------------------

export const LABELS = ['pos', 'neu', 'neg', 'q'] as const;
export type Label = (typeof LABELS)[number];

export interface Answer {
  /** Model label, lower-cased and trimmed; values outside LABELS are kept as-is (→ R4). */
  label: string;
  /** Integer 0–100. */
  conf_pct: number;
}

/** R4: L below this → INVALID. */
export const MIN_TEXT_LENGTH = 3;
/** R1: `neg` with conf_pct ≥ this → ALERT, below → WARN. */
export const NEG_ALERT_MIN = negAlertMin(MODE);
/** R3: `pos`/`neu` with conf_pct below this → WARN, otherwise OK. */
export const UNSURE_BELOW = unsureBelow(MODE);

export function negAlertMin(mode: RuleMode = MODE): number {
  return 80 + mode;
}

export function unsureBelow(mode: RuleMode = MODE): number {
  return 50 + mode;
}

export function isLabel(v: unknown): v is Label {
  return typeof v === 'string' && (LABELS as readonly string[]).includes(v);
}

/** Validate an `answer` object: label string + integer conf_pct 0–100. null otherwise. */
export function parseAnswer(v: unknown): Answer | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.label !== 'string') return null;
  const c = o.conf_pct;
  if (typeof c !== 'number' || !Number.isInteger(c) || c < 0 || c > 100) return null;
  return { label: o.label, conf_pct: c };
}

/** Each rule separately (display/debug); `evaluateStatus` combines them with G7. */
export function ruleStatuses(a: Answer, L: number, mode: RuleMode = MODE): ModelStatus[] {
  const out: ModelStatus[] = [];
  // R4
  if (!(L >= MIN_TEXT_LENGTH) || !isLabel(a.label)) out.push('INVALID');
  // R1
  if (a.label === 'neg') out.push(a.conf_pct >= negAlertMin(mode) ? 'ALERT' : 'WARN');
  // R2
  if (a.label === 'q') out.push('WARN');
  // R3
  if (a.label === 'pos' || a.label === 'neu') out.push(a.conf_pct < unsureBelow(mode) ? 'WARN' : 'OK');
  return out;
}

/**
 * answer + L → status (R1–R4 combined with G7). A malformed answer → INVALID
 * (the dispatcher treats `answer = null` as a failed attempt before calling this).
 */
export function evaluateStatus(answer: Answer | unknown, L: number, mode: RuleMode = MODE): ModelStatus {
  const a = parseAnswer(answer);
  if (!a) return 'INVALID';
  return worstStatus(ruleStatuses(a, L, mode));
}

/** Status of one textbox line in mock mode (prefix → answer, L from the line). */
export function evaluateMockLine(line: string, mode: RuleMode = MODE): ModelStatus {
  return evaluateStatus(mockAnswer(line), textLength(line), mode);
}

// ---------------------------------------------------------------------------
// G1–G3: batch checks (whole batch is rejected if any check fails)
// ---------------------------------------------------------------------------

export const BATCH_MIN = 1;
export const BATCH_MAX = 30;
export const TEXT_MIN = 1;
export const TEXT_MAX = 500;
export const URGENT_BATCH_MAX = 5;

/** G1: 1–30 items per batch. */
export function batchCountOk(n: number): boolean {
  return Number.isInteger(n) && n >= BATCH_MIN && n <= BATCH_MAX;
}

/** G2: 1 ≤ L ≤ 500 (prefix not counted). */
export function textLengthOk(line: string): boolean {
  const L = textLength(line);
  return L >= TEXT_MIN && L <= TEXT_MAX;
}

/** G3: urgent batches have at most 5 items. */
export function urgentCountOk(n: number, urgent: boolean): boolean {
  return !urgent || n <= URGENT_BATCH_MAX;
}

export type BatchCheck =
  | { ok: true; lines: string[] }
  | {
      ok: false;
      status: 400;
      code: 'BATCH_EMPTY' | 'BATCH_TOO_LARGE' | 'URGENT_TOO_LARGE' | 'TEXT_EMPTY' | 'TEXT_TOO_LONG';
      message: string;
      /** 1-based line number for G2 errors. */
      line?: number;
    };

/**
 * G1 + G2 + G3 over a whole batch (G6 is checked separately with the live queue count).
 * `input` is the whole textbox (split with `splitText`) or the already split lines.
 * Accepted lines are returned unchanged (prefix kept: the mock reads it).
 */
export function checkBatch(input: string | readonly string[], urgent: boolean): BatchCheck {
  const lines = typeof input === 'string' ? splitText(input) : Array.isArray(input) ? [...input] : [];
  const n = lines.length;
  if (n < BATCH_MIN) return { ok: false, status: 400, code: 'BATCH_EMPTY', message: 'กรุณาพิมพ์ข้อความอย่างน้อย 1 บรรทัด' };
  if (n > BATCH_MAX) {
    return { ok: false, status: 400, code: 'BATCH_TOO_LARGE', message: `ส่งได้ไม่เกิน ${BATCH_MAX} ข้อความต่อชุด (ส่งมา ${n})` };
  }
  if (!urgentCountOk(n, urgent)) {
    return { ok: false, status: 400, code: 'URGENT_TOO_LARGE', message: `ชุดด่วนส่งได้ไม่เกิน ${URGENT_BATCH_MAX} ข้อความ (ส่งมา ${n})` };
  }
  for (let i = 0; i < n; i++) {
    const line = lines[i];
    const L = typeof line === 'string' ? textLength(line) : 0;
    if (L < TEXT_MIN) {
      return { ok: false, status: 400, code: 'TEXT_EMPTY', message: `บรรทัดที่ ${i + 1} ว่าง ทั้งชุดไม่ถูกบันทึก`, line: i + 1 };
    }
    if (L > TEXT_MAX) {
      return {
        ok: false,
        status: 400,
        code: 'TEXT_TOO_LONG',
        message: `บรรทัดที่ ${i + 1} ยาว ${L} ตัวอักษร เกิน ${TEXT_MAX} ทั้งชุดไม่ถูกบันทึก`,
        line: i + 1,
      };
    }
  }
  return { ok: true, lines: lines as string[] };
}

// ---------------------------------------------------------------------------
// G4: urgent-first with a streak limit (pure helper for the dispatcher)
// ---------------------------------------------------------------------------

/** While normal items wait, at most this many urgent picks in a row. */
export const URGENT_STREAK_MAX = 4;

export type Lane = 'urgent' | 'normal';

/** Which lane to pick next, or null when both are empty. */
export function nextLane(urgentStreak: number, hasUrgent: boolean, hasNormal: boolean): Lane | null {
  if (hasNormal && (urgentStreak >= URGENT_STREAK_MAX || !hasUrgent)) return 'normal';
  if (hasUrgent) return 'urgent';
  return null;
}

/** Streak after a pick: urgent → +1 · normal → 0. */
export function nextUrgentStreak(urgentStreak: number, picked: Lane): number {
  return picked === 'urgent' ? urgentStreak + 1 : 0;
}

// ---------------------------------------------------------------------------
// G5: attempts
// ---------------------------------------------------------------------------

export const MAX_ATTEMPTS = 3;
export const ATTEMPT_TIMEOUT_MS = 60_000;

/** An attempt fails on HTTP ≠ 200, > 60 s, or an answer that could not be parsed (null). */
export function attemptFailed(httpStatus: number | null, elapsedMs: number, answer: unknown): boolean {
  return httpStatus !== 200 || !(elapsedMs <= ATTEMPT_TIMEOUT_MS) || answer === null || answer === undefined;
}

/** State after a failed attempt (`attempts` already counts it): back to QUEUED, or ERROR at 3. */
export function stateAfterFailure(attempts: number): 'QUEUED' | 'ERROR' {
  return attempts >= MAX_ATTEMPTS ? 'ERROR' : 'QUEUED';
}

// ---------------------------------------------------------------------------
// G6: queue capacity for normal batches
// ---------------------------------------------------------------------------

/** Normal items QUEUED + PROCESSING + n must be ≤ this. */
export const QUEUE_CAP = queueCap(MODE);
/** Items drained per minute used for Retry-After. */
export const DRAIN_PER_MINUTE = 8;
export const RETRY_AFTER_MIN_SECONDS = 60;

export function queueCap(mode: RuleMode = MODE): number {
  return 200 - mode;
}

export type QueueCheck = { ok: true } | { ok: false; status: 429; retryAfter: number; message: string };

/**
 * G6. `pending` = normal items in QUEUED + PROCESSING, `n` = batch size.
 * Urgent batches are never counted nor limited here.
 */
export function checkQueue(pending: number, n: number, urgent: boolean, mode: RuleMode = MODE): QueueCheck {
  if (urgent) return { ok: true };
  if (pending + n <= queueCap(mode)) return { ok: true };
  const retryAfter = retryAfterSeconds(pending, n, mode);
  return {
    ok: false,
    status: 429,
    retryAfter,
    message: `คิวงานเต็ม กรุณารอประมาณ ${Math.floor(retryAfter / 60)} นาทีแล้วลองใหม่`,
  };
}

/** Retry-After = max(60, ⌈(P + n − cap) ÷ 8⌉ × 60) seconds (integer arithmetic). */
export function retryAfterSeconds(pending: number, n: number, mode: RuleMode = MODE): number {
  const over = pending + n - queueCap(mode);
  const minutes = over > 0 ? Math.floor((over + DRAIN_PER_MINUTE - 1) / DRAIN_PER_MINUTE) : 0;
  return Math.max(RETRY_AFTER_MIN_SECONDS, minutes * 60);
}

// ---------------------------------------------------------------------------
// G8: reviewer override
// ---------------------------------------------------------------------------

export const OVERRIDE_REASON_MIN = 10;

export function overrideReasonOk(reason: unknown): boolean {
  return typeof reason === 'string' && codePointLength(reason) >= OVERRIDE_REASON_MIN;
}

export type OverrideCheck =
  | { ok: true; status: ModelStatus; reason: string }
  | { ok: false; status: 400; code: 'BAD_STATUS' | 'REASON_TOO_SHORT'; message: string };

/** G8 input check (role check lives in access.ts). Returns the trimmed reason to store. */
export function checkOverride(newStatus: unknown, reason: unknown): OverrideCheck {
  if (!isModelStatus(newStatus)) {
    return { ok: false, status: 400, code: 'BAD_STATUS', message: 'สถานะต้องเป็น OK, WARN, ALERT หรือ INVALID' };
  }
  if (!overrideReasonOk(reason)) {
    return { ok: false, status: 400, code: 'REASON_TOO_SHORT', message: `เหตุผลต้องมีอย่างน้อย ${OVERRIDE_REASON_MIN} ตัวอักษร` };
  }
  return { ok: true, status: newStatus, reason: (reason as string).trim() };
}

// ---------------------------------------------------------------------------
// G9, G10: report rate
// ---------------------------------------------------------------------------

/** G10: a rate below this (percent) is red. */
export const RED_BELOW = 60.0;
/** Same line in tenths of a percent, used for the integer comparison. */
export const RED_BELOW_TENTHS = 600;

/**
 * G9: OK ÷ (OK + WARN + ALERT) × 100 rounded half-up to 1 decimal, returned in tenths of a percent
 * (e.g. 667 = 66.7 %). null when the denominator is 0 (shown as `NA`).
 */
export function okRateTenths(ok: number, warn: number, alert: number): number | null {
  const denom = ok + warn + alert;
  if (denom <= 0) return null;
  // round(ok*1000/denom) half-up == floor((2*ok*1000 + denom) / (2*denom))
  return Math.floor((2 * ok * 1000 + denom) / (2 * denom));
}

/** G9 display string: "66.7" · "60.0" · "NA". */
export function formatOkRate(ok: number, warn: number, alert: number): string {
  const t = okRateTenths(ok, warn, alert);
  if (t === null) return 'NA';
  return `${Math.floor(t / 10)}.${t % 10}`;
}

/** G10: red when the displayed rate is below 60.0 (59.9 red · 60.0 not). NA is never red. */
export function isRed(ok: number, warn: number, alert: number): boolean {
  const t = okRateTenths(ok, warn, alert);
  return t !== null && t < RED_BELOW_TENTHS;
}

// ---------------------------------------------------------------------------
// G11: CSV columns
// ---------------------------------------------------------------------------

export const CSV_COLUMNS = ['date', 'unit', 'total', 'ok', 'warn', 'alert', 'invalid', 'error', 'ok_rate'] as const;
export const REPORT_TIMEZONE = 'Asia/Bangkok';

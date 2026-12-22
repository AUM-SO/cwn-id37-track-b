/**
 * SiteGate business rules — the single source for R1–R4, G1–G3, G6, G7, G8, G9, G10 (and G11 columns).
 *
 * All percentage/decimal comparisons are done with integers. Text length is counted in
 * Unicode code points after trimming. `BUG_MODE` is read here and nowhere else.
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

/** Mode of this process (env `BUG_MODE`). Every function below takes an optional override for tests. */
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
/** Statuses a reviewer may set (G8 / DESIGN §4). */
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
// R1–R4 + G7
// ---------------------------------------------------------------------------

export interface Answer {
  P: number;
  NH: number;
  NM: number;
  NV: number;
}

/** R1: NH ≥ 1 → ALERT. */
export const HARDHAT_ALERT_MIN = 1;
/** R2: NM = 1 → WARN. */
export const MASK_WARN_MIN = 1;
/** R2: NM ≥ this → ALERT. */
export const MASK_ALERT_MIN = maskAlertMin(MODE);
/** R3: NV ≥ 1 is a finding; share threshold in percent (compared as NV*100 vs 50*P). */
export const VEST_MIN = 1;
export const VEST_WARN_PERCENT = 50;
/** R4: P = 0 or P ≥ 16 → INVALID. */
export const PERSON_MIN = 1;
export const PERSON_INVALID_MIN = 16;

export function maskAlertMin(mode: RuleMode = MODE): number {
  return 2 + mode;
}

/** R3: true → WARN, false → ALERT (only meaningful when NV ≥ 1). */
export function vestIsWarn(nv: number, p: number, mode: RuleMode = MODE): boolean {
  return mode ? nv * 100 < VEST_WARN_PERCENT * p : nv * 100 <= VEST_WARN_PERCENT * p;
}

function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** Validate a model `answer` object. Returns null when it is not 4 non-negative integers. */
export function parseAnswer(v: unknown): Answer | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (!isCount(o.P) || !isCount(o.NH) || !isCount(o.NM) || !isCount(o.NV)) return null;
  return { P: o.P, NH: o.NH, NM: o.NM, NV: o.NV };
}

/** Each rule separately (useful for display/debug); `evaluateStatus` combines them with G7. */
export function ruleStatuses(a: Answer, mode: RuleMode = MODE): ModelStatus[] {
  const out: ModelStatus[] = [];
  // R4
  if (a.P < PERSON_MIN || a.P >= PERSON_INVALID_MIN) out.push('INVALID');
  // R1
  if (a.NH >= HARDHAT_ALERT_MIN) out.push('ALERT');
  // R2
  if (a.NM >= maskAlertMin(mode)) out.push('ALERT');
  else if (a.NM >= MASK_WARN_MIN) out.push('WARN');
  // R3
  if (a.NV >= VEST_MIN) out.push(vestIsWarn(a.NV, a.P, mode) ? 'WARN' : 'ALERT');
  return out;
}

/**
 * Model answer → status (R1–R4 combined with G7). Malformed answers → INVALID.
 * Used by the dispatcher in both AI modes.
 */
export function evaluateStatus(answer: Answer | unknown, mode: RuleMode = MODE): ModelStatus {
  const a = parseAnswer(answer);
  if (!a) return 'INVALID';
  return worstStatus(ruleStatuses(a, mode));
}

/** Classes counted into `answer` (DESIGN §5). */
export const ANSWER_CLASSES = {
  P: 'Person',
  NH: 'NO-Hardhat',
  NM: 'NO-Mask',
  NV: 'NO-Safety Vest',
} as const;

/** Recompute `answer` from `raw.boxes` (conf ≥ conf_threshold). Returns null if raw is malformed. */
export function answerFromRaw(raw: unknown): Answer | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { boxes?: unknown; conf_threshold?: unknown };
  if (!Array.isArray(r.boxes) || typeof r.conf_threshold !== 'number' || !Number.isFinite(r.conf_threshold)) {
    return null;
  }
  const thr = r.conf_threshold;
  const a: Answer = { P: 0, NH: 0, NM: 0, NV: 0 };
  for (const b of r.boxes) {
    if (!b || typeof b !== 'object') continue;
    const { cls, conf } = b as { cls?: unknown; conf?: unknown };
    if (typeof conf !== 'number' || !(conf >= thr)) continue;
    if (cls === ANSWER_CLASSES.P) a.P++;
    else if (cls === ANSWER_CLASSES.NH) a.NH++;
    else if (cls === ANSWER_CLASSES.NM) a.NM++;
    else if (cls === ANSWER_CLASSES.NV) a.NV++;
  }
  return a;
}

// ---------------------------------------------------------------------------
// G1–G3: batch checks (whole batch is rejected if any check fails)
// ---------------------------------------------------------------------------

export const BATCH_MIN = 1;
export const BATCH_MAX = 30;
export const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5,242,880
export const URGENT_BATCH_MAX = 5;
export const ALLOWED_EXTENSIONS: readonly string[] = ['.jpg', '.jpeg', '.png'];

export type ImageType = 'jpeg' | 'png';

/** Detect JPEG/PNG from magic bytes. */
export function detectImageType(bytes: Uint8Array | null | undefined): ImageType | null {
  if (!bytes) return null;
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= png.length && png.every((b, i) => bytes[i] === b)) return 'png';
  return null;
}

export function hasAllowedExtension(filename: string): boolean {
  const lower = filename.toLowerCase();
  return ALLOWED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export interface BatchFile {
  name: string;
  size: number;
  /** First bytes (or whole file). When omitted only name + size are checked. */
  head?: Uint8Array;
}

export type BatchCheck =
  | { ok: true }
  | { ok: false; status: 400; code: 'BATCH_EMPTY' | 'BATCH_TOO_LARGE' | 'FILE_TYPE' | 'FILE_TOO_LARGE' | 'URGENT_TOO_LARGE'; message: string; file?: string };

/** G1: 1–30 items per batch. */
export function batchCountOk(n: number): boolean {
  return Number.isInteger(n) && n >= BATCH_MIN && n <= BATCH_MAX;
}

/** G2: size ≤ 5 MB. */
export function fileSizeOk(bytes: number): boolean {
  return Number.isInteger(bytes) && bytes >= 0 && bytes <= MAX_FILE_BYTES;
}

/** G3: urgent batches have at most 5 items. */
export function urgentCountOk(n: number, urgent: boolean): boolean {
  return !urgent || n <= URGENT_BATCH_MAX;
}

/** G1 + G2 + G3 over a whole batch (G6 is checked separately with the live queue count). */
export function checkBatch(files: readonly BatchFile[], urgent: boolean): BatchCheck {
  const n = files.length;
  if (n < BATCH_MIN) return { ok: false, status: 400, code: 'BATCH_EMPTY', message: 'กรุณาเลือกภาพอย่างน้อย 1 ภาพ' };
  if (n > BATCH_MAX) {
    return { ok: false, status: 400, code: 'BATCH_TOO_LARGE', message: `ส่งได้ไม่เกิน ${BATCH_MAX} ภาพต่อชุด` };
  }
  if (!urgentCountOk(n, urgent)) {
    return { ok: false, status: 400, code: 'URGENT_TOO_LARGE', message: `ชุดด่วนส่งได้ไม่เกิน ${URGENT_BATCH_MAX} ภาพ` };
  }
  for (const f of files) {
    const typeOk = hasAllowedExtension(f.name) && (f.head === undefined || detectImageType(f.head) !== null);
    if (!typeOk) {
      return { ok: false, status: 400, code: 'FILE_TYPE', message: `รับเฉพาะภาพ JPG หรือ PNG: ${f.name}`, file: f.name };
    }
    if (!fileSizeOk(f.size)) {
      return { ok: false, status: 400, code: 'FILE_TOO_LARGE', message: `ภาพต้องมีขนาดไม่เกิน 5 MB: ${f.name}`, file: f.name };
    }
  }
  return { ok: true };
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
  const cap = queueCap(mode);
  const total = pending + n;
  if (total <= cap) return { ok: true };
  return { ok: false, status: 429, retryAfter: retryAfterSeconds(pending, n, mode), message: 'คิวงานเต็ม กรุณาลองใหม่ภายหลัง' };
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

/** Unicode code points after trimming leading/trailing whitespace. */
export function codePointLength(s: string): number {
  return Array.from(s.trim()).length;
}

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

export const RED_BELOW_PERMILLE = 900; // 90.0 %

/**
 * G9: OK ÷ (OK + WARN + ALERT) × 100 rounded half-up to 1 decimal, returned in tenths of a percent
 * (e.g. 889 = 88.9 %). null when the denominator is 0 (shown as `NA`).
 */
export function okRateTenths(ok: number, warn: number, alert: number): number | null {
  const denom = ok + warn + alert;
  if (denom <= 0) return null;
  // round(ok*1000/denom) half-up == floor((2*ok*1000 + denom) / (2*denom))
  return Math.floor((2 * ok * 1000 + denom) / (2 * denom));
}

/** G9 display string: "88.9" · "90.0" · "NA". */
export function formatOkRate(ok: number, warn: number, alert: number): string {
  const t = okRateTenths(ok, warn, alert);
  if (t === null) return 'NA';
  return `${Math.floor(t / 10)}.${t % 10}`;
}

/** G10: red when the rate is below 90.0 % (ok*1000 < 900*denom). NA is never red. */
export function isRed(ok: number, warn: number, alert: number): boolean {
  const denom = ok + warn + alert;
  if (denom <= 0) return false;
  return ok * 1000 < RED_BELOW_PERMILLE * denom;
}

// ---------------------------------------------------------------------------
// G11: CSV columns
// ---------------------------------------------------------------------------

export const CSV_COLUMNS = ['date', 'unit', 'total', 'ok', 'warn', 'alert', 'invalid', 'error', 'ok_rate'] as const;
export const REPORT_TIMEZONE = 'Asia/Bangkok';

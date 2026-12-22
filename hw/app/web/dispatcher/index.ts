/**
 * VoiceOfCustomer · Outbox Dispatcher (B06) — DESIGN §3 / §5 / §6 · BR-G4 · BR-G5 · Telemetry
 *
 * Runs as a background loop inside the web (Next.js) process — no extra service.
 *   - Picks one item at a time from `items` (the Outbox) with `FOR UPDATE SKIP LOCKED`,
 *     in G4 order, while up to CONCURRENCY (8) HTTP requests are in flight.
 *   - G4: urgent first; when a normal item is waiting and `urgent_streak >= 4`, pick the oldest normal.
 *         Picking urgent → urgent_streak + 1 · picking normal → 0. Same lane = oldest `received_at`, then id.
 *   - `seq` = ++dispatcher_state.seq_counter only on an item's FIRST pick (attempts = 0); retries keep it.
 *   - Send (§5): POST {AI_BASE_URL}/v1/chat/completions · `Authorization: Bearer <AI_API_KEY>` ·
 *         `X-Attempt: n` · body = buildChatRequest(items.text, AI_MODEL) from web/lib/prompt.ts
 *         (temperature 0, max_tokens 16, logprobs true, top_logprobs 1, stream false; model from env AI_MODEL,
 *         default `voc`). The text is sent as stored (mock prefix kept).
 *   - G5: every send writes a row in `attempts`; `X-Attempt: n` (1..3); HTTP ≠ 200, > 60 s, or an answer
 *         that cannot be parsed (answerFromCompletion → answer = null) = failure;
 *         failure with n < 3 → back to `queued` (original position, `received_at` unchanged);
 *         n = 3 → state `failed`, status `ERROR`. A 4th send is never made.
 *   - Success → { raw, answer } = answerFromCompletion(body) (web/lib/answer.ts);
 *         status = evaluateStatus(answer, L) (web/lib/rules.ts, L = textLength(text));
 *         stores raw, answer, X-Request-Id and X-Upstream (comma-separated list split; the last address answered).
 *   - Honours `dispatcher_state.paused` (checked on every pick; in-flight requests finish).
 *   - Customer text is never logged: log lines and attempts.error carry only ids, HTTP codes and error kinds.
 *
 * Schema mapping (web/db/schema.sql, B03): state queued|dispatching|done|failed (DESIGN QUEUED|PROCESSING|DONE)
 *   items.attempts = number of sends started (incremented at pick, so X-Attempt = attempts).
 *   items.lease_until guards crashed sends: an expired lease counts as a failed attempt.
 *   items.seq is NOT NULL in the schema, so the submit route stores a placeholder (e.g. nextSeq(c));
 *   the dispatcher overwrites it on the first pick → show `data-seq` only when attempts > 0.
 *   items.answer (TEXT) = JSON `{"label","conf_pct"}` · items.raw (JSONB) = `{"text","logprobs","completion_tokens"}`.
 *
 * Start: `startDispatcher()` (idempotent per process), called from web/instrumentation.ts. Also auto-starts
 * when this module is imported in the Next.js nodejs runtime (set DISPATCHER_AUTOSTART=0 to disable).
 *
 * Unit tests (pure parts: G4 order, seq, G5, request, answer → status, X-Upstream, telemetry) — no DB,
 * no npm install needed:
 *     cd web && node --import ./tests/ts-resolve.mjs --test dispatcher/index.ts
 */
import type { PoolClient } from 'pg';
import { answerFromCompletion } from '../lib/answer';
import type { ParsedAnswer, RawResult } from '../lib/answer';
import { buildChatRequest, DEFAULT_MODEL } from '../lib/prompt';
import type { ChatRequest } from '../lib/prompt';
import {
  ATTEMPT_TIMEOUT_MS,
  MAX_ATTEMPTS as RULES_MAX_ATTEMPTS,
  URGENT_STREAK_MAX as RULES_URGENT_STREAK_MAX,
  attemptFailed,
  evaluateStatus,
  textLength,
} from '../lib/rules';
import type { ModelStatus } from '../lib/rules';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const MAX_ATTEMPTS = RULES_MAX_ATTEMPTS; // G5 (3) — single source: web/lib/rules.ts
export const URGENT_STREAK_MAX = RULES_URGENT_STREAK_MAX; // G4 (4)
export const CONCURRENCY = 8; // DESIGN §6
export const REQUEST_TIMEOUT_MS = ATTEMPT_TIMEOUT_MS; // G5 (60 s)
export const POLL_MS = 100; // DESIGN §3
export const LEASE_MS = REQUEST_TIMEOUT_MS + 15_000;
export const REAP_EVERY_MS = 5_000;
export const DOWN_AFTER_MS = 30_000; // telemetry

export const STATE = { QUEUED: 'queued', PROCESSING: 'dispatching', DONE: 'done', FAILED: 'failed' } as const;

// ---------------------------------------------------------------------------
// Pure logic: G4 lane choice and pick plan
// ---------------------------------------------------------------------------

export type Lane = 'urgent' | 'normal';

export interface G4Input {
  urgentStreak: number;
  hasUrgent: boolean;
  hasNormal: boolean;
}

/** G4: which lane to pick next (null = nothing waiting). */
export function chooseLane(s: G4Input): Lane | null {
  if (s.hasNormal && s.urgentStreak >= URGENT_STREAK_MAX) return 'normal';
  if (s.hasUrgent) return 'urgent';
  if (s.hasNormal) return 'normal';
  return null;
}

export function nextUrgentStreak(streak: number, lane: Lane): number {
  return lane === 'urgent' ? Math.min(streak + 1, 1_000_000) : 0;
}

export interface Candidate {
  id: string;
  attempts: number;
}

export interface PickPlan<C extends Candidate = Candidate> {
  lane: Lane;
  item: C;
  /** X-Attempt of this send (1..3). */
  attempt: number;
  /** true = first pick → seq is assigned now. */
  firstPick: boolean;
  newStreak: number;
}

/**
 * One pick decision from the oldest waiting candidate of each lane. Shared by the SQL path and tests.
 * Returns null when nothing is waiting.
 */
export function planPick<C extends Candidate>(
  urgentStreak: number,
  oldestUrgent: C | null,
  oldestNormal: C | null,
): PickPlan<C> | null {
  const lane = chooseLane({ urgentStreak, hasUrgent: !!oldestUrgent, hasNormal: !!oldestNormal });
  if (!lane) return null;
  const item = (lane === 'urgent' ? oldestUrgent : oldestNormal) as C;
  return {
    lane,
    item,
    attempt: item.attempts + 1,
    firstPick: item.attempts === 0,
    newStreak: nextUrgentStreak(urgentStreak, lane),
  };
}

/** G5: what happens to an item after a failed send number `attempt`. */
export function failureOutcome(attempt: number): 'retry' | 'error' {
  return attempt >= MAX_ATTEMPTS ? 'error' : 'retry';
}

/** Lane ordering key: oldest received_at, then id (items of one batch share received_at). */
export function compareWaiting(
  a: { receivedAt: number; id: string },
  b: { receivedAt: number; id: string },
): number {
  if (a.receivedAt !== b.receivedAt) return a.receivedAt - b.receivedAt;
  const ai = BigInt(a.id);
  const bi = BigInt(b.id);
  return ai < bi ? -1 : ai > bi ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Pure logic: X-Upstream
// ---------------------------------------------------------------------------

export interface UpstreamInfo {
  /** Every address NGINX tried, in order. */
  all: string[];
  /** The address that produced the final response (last one), or null. */
  answered: string | null;
  /** Addresses tried before `answered` (they failed inside NGINX: proxy_next_upstream). */
  failedOver: string[];
}

/** Split `X-Upstream` ($upstream_addr): "a:1, b:2" (next_upstream) and "a : b" (internal redirect). */
export function parseUpstream(header: string | null | undefined): UpstreamInfo {
  const all = (header ?? '')
    .split(/\s*,\s*|\s+:\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '-');
  return { all, answered: all.length ? all[all.length - 1] : null, failedOver: all.slice(0, -1) };
}

const FAILOVER_RE = /failover_from=([^;]+)/;

/** Text stored in attempts.error (null when ok and no failover inside NGINX). */
export function attemptErrorText(error: string | null, failedOver: string[]): string | null {
  const parts: string[] = [];
  if (error) parts.push(error);
  if (failedOver.length) parts.push(`failover_from=${failedOver.join(',')}`);
  return parts.length ? parts.join('; ') : null;
}

export function failoverFromError(error: string | null | undefined): string[] {
  const m = error ? FAILOVER_RE.exec(error) : null;
  return m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
}

// ---------------------------------------------------------------------------
// Pure logic: response → result (DESIGN §5 + G5)
// ---------------------------------------------------------------------------

export interface SendResult {
  httpStatus: number | null;
  requestId: string | null;
  upstreamHeader: string | null;
  /** Parsed JSON body (null when missing or not JSON). */
  body: unknown;
  /** Transport-level error (HTTP ≠ 200, timeout, network) or null. Never contains customer text. */
  error: string | null;
  /** Wall time of the send (headers + body). */
  elapsedMs: number;
}

export interface AttemptOutcome {
  /** true = attempt succeeded (HTTP 200, ≤ 60 s, answer parsed). */
  ok: boolean;
  /** evaluateStatus(answer, L) when ok, otherwise null. */
  status: ModelStatus | null;
  answer: ParsedAnswer | null;
  raw: RawResult | null;
  /** Reason stored in attempts.error when !ok. */
  error: string | null;
}

/**
 * One send → G5 verdict + status. `text` = items.text as stored (L is counted without the mock prefix).
 * HTTP 200 whose answer cannot be parsed is a failed attempt (G5), not INVALID.
 */
export function outcomeOf(r: SendResult, text: string): AttemptOutcome {
  const parsed = r.httpStatus === 200 ? answerFromCompletion(r.body) : null;
  const answer = parsed?.answer ?? null;
  if (attemptFailed(r.httpStatus, r.elapsedMs, answer)) {
    let error = r.error;
    if (!error && r.httpStatus !== 200) error = `HTTP ${r.httpStatus ?? '-'}`;
    if (!error && !(r.elapsedMs <= REQUEST_TIMEOUT_MS)) error = `timeout ${REQUEST_TIMEOUT_MS / 1000}s`;
    if (!error) error = 'unparseable answer';
    return { ok: false, status: null, answer: null, raw: parsed?.raw ?? null, error };
  }
  return { ok: true, status: evaluateStatus(answer, textLength(text)), answer, raw: parsed!.raw, error: null };
}

// ---------------------------------------------------------------------------
// Pure logic: telemetry (upstream-row)
// ---------------------------------------------------------------------------

export interface AttemptEvent {
  upstream: string | null;
  ok: boolean;
  error: string | null;
  /** epoch ms of the attempt's finish. Events must be in attempt order (ascending id). */
  at: number;
}

export interface UpstreamRow {
  upstream: string;
  state: 'up' | 'down';
  /** Requests this upstream answered successfully (all time). */
  count: number;
  lastAt: number | null;
  lastOkAt: number | null;
}

/**
 * DESIGN §6 Telemetry: `down` when the latest request to that upstream failed, or it has not answered
 * within the last 30 s while another upstream has. Failover hops inside NGINX count as failures.
 */
export function computeUpstreamRows(
  events: readonly AttemptEvent[],
  okCounts: ReadonlyMap<string, number>,
  now: number,
): UpstreamRow[] {
  const latest = new Map<string, { ok: boolean; at: number }>();
  const lastOk = new Map<string, number>();
  for (const e of events) {
    for (const addr of failoverFromError(e.error)) latest.set(addr, { ok: false, at: e.at });
    if (!e.upstream) continue;
    latest.set(e.upstream, { ok: e.ok, at: e.at });
    if (e.ok) lastOk.set(e.upstream, Math.max(lastOk.get(e.upstream) ?? 0, e.at));
  }
  const names = new Set<string>([...okCounts.keys(), ...latest.keys()]);
  const fresh = (u: string) => {
    const t = lastOk.get(u);
    return t !== undefined && now - t <= DOWN_AFTER_MS;
  };
  const rows: UpstreamRow[] = [];
  for (const u of [...names].sort()) {
    const l = latest.get(u);
    const othersFresh = [...names].some((o) => o !== u && fresh(o));
    const down = (l !== undefined && !l.ok) || (!fresh(u) && othersFresh);
    rows.push({
      upstream: u,
      state: down ? 'down' : 'up',
      count: okCounts.get(u) ?? 0,
      lastAt: l?.at ?? null,
      lastOkAt: lastOk.get(u) ?? null,
    });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Config (env: AI_BASE_URL · AI_API_KEY · AI_MODEL)
// ---------------------------------------------------------------------------

function env(name: string, fallback: string): string {
  const v = typeof process !== 'undefined' ? process.env[name] : undefined;
  return v && v.trim() ? v.trim() : fallback;
}

export function chatUrl(): string {
  return `${env('AI_BASE_URL', 'http://nginx:8080').replace(/\/+$/, '')}/v1/chat/completions`;
}

export function aiModel(): string {
  return env('AI_MODEL', DEFAULT_MODEL);
}

// ---------------------------------------------------------------------------
// DB access (loaded lazily so the pure parts/tests never need `pg`)
// ---------------------------------------------------------------------------

type DbModule = typeof import('../lib/db');
let dbPromise: Promise<DbModule> | null = null;
function db(): Promise<DbModule> {
  return (dbPromise ??= import('../lib/db'));
}

export interface PickedItem extends Candidate {
  /** Customer text (items.text) — sent to the model, never logged. */
  text: string;
  urgent: boolean;
  attempt: number;
  seq: string;
  firstPick: boolean;
  attemptRowId: string;
}

const LANE_SQL = `SELECT id::text AS id, text, urgent, attempts
  FROM items WHERE state = '${STATE.QUEUED}' AND urgent = $1
  ORDER BY received_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`;

interface LaneRow extends Candidate {
  text: string;
  urgent: boolean;
}

/** One G4 pick inside a transaction. 'paused' when dispatcher_state.paused. */
export async function pickOne(c: PoolClient): Promise<PickedItem | 'paused' | null> {
  const st = await c.query('SELECT paused, urgent_streak FROM dispatcher_state WHERE id = 1 FOR UPDATE');
  if (!st.rows.length) {
    await c.query('INSERT INTO dispatcher_state (id) VALUES (1) ON CONFLICT DO NOTHING');
    return null;
  }
  if (st.rows[0].paused) return 'paused';
  const streak = Number(st.rows[0].urgent_streak) || 0;

  const toCand = (r: any): LaneRow | null =>
    r ? { id: String(r.id), attempts: Number(r.attempts) || 0, text: String(r.text ?? ''), urgent: !!r.urgent } : null;
  const u = toCand((await c.query(LANE_SQL, [true])).rows[0]);
  const n = toCand((await c.query(LANE_SQL, [false])).rows[0]);

  const plan = planPick(streak, u, n);
  if (!plan) return null;
  const it = plan.item;

  if (plan.attempt > MAX_ATTEMPTS) {
    // Safety net (should not happen): never make a 4th send.
    await c.query(
      `UPDATE items SET state = '${STATE.FAILED}', status = 'ERROR', original_status = COALESCE(original_status, 'ERROR'),
         lease_until = NULL, updated_at = now() WHERE id = $1`,
      [it.id],
    );
    return null;
  }

  let seq: number | null = null;
  if (plan.firstPick) seq = await (await db()).nextSeq(c); // seq_counter + 1, first pick only

  const upd = await c.query(
    `UPDATE items SET state = '${STATE.PROCESSING}', attempts = $2,
       seq = COALESCE($3::bigint, seq),
       lease_until = now() + ($4::int * interval '1 millisecond'), updated_at = now()
     WHERE id = $1 RETURNING seq::text AS seq`,
    [it.id, plan.attempt, seq, LEASE_MS],
  );
  await c.query('UPDATE dispatcher_state SET urgent_streak = $1 WHERE id = 1', [plan.newStreak]);
  const att = await c.query(
    'INSERT INTO attempts (item_id, attempt_no, started_at) VALUES ($1, $2, now()) RETURNING id::text AS id',
    [it.id, plan.attempt],
  );
  return {
    id: it.id,
    attempts: plan.attempt,
    text: it.text,
    urgent: it.urgent,
    attempt: plan.attempt,
    seq: upd.rows[0].seq,
    firstPick: plan.firstPick,
    attemptRowId: att.rows[0].id,
  };
}

/** Expired leases (process died mid-send) count as failed attempts (G5). */
export async function reapExpired(c: PoolClient): Promise<number> {
  const r = await c.query(
    `WITH exp AS (
       SELECT id FROM items WHERE state = '${STATE.PROCESSING}' AND lease_until < now() FOR UPDATE SKIP LOCKED)
     UPDATE items i SET
       state = CASE WHEN i.attempts >= ${MAX_ATTEMPTS} THEN '${STATE.FAILED}' ELSE '${STATE.QUEUED}' END,
       status = CASE WHEN i.attempts >= ${MAX_ATTEMPTS} THEN 'ERROR' ELSE i.status END,
       original_status = CASE WHEN i.attempts >= ${MAX_ATTEMPTS} THEN COALESCE(i.original_status, 'ERROR') ELSE i.original_status END,
       lease_until = NULL, updated_at = now()
     FROM exp WHERE i.id = exp.id RETURNING i.id`,
  );
  const ids = r.rows.map((x: any) => x.id);
  if (ids.length) {
    await c.query(
      `UPDATE attempts SET finished_at = now(), ok = FALSE, error = COALESCE(error, 'lease expired')
       WHERE item_id = ANY($1::bigint[]) AND finished_at IS NULL`,
      [ids],
    );
  }
  return ids.length;
}

// ---------------------------------------------------------------------------
// HTTP send (DESIGN §5)
// ---------------------------------------------------------------------------

/** POST /v1/chat/completions through NGINX for one item text; `attempt` → X-Attempt (1..3). */
export async function sendChat(text: string, attempt: number, fetchImpl: typeof fetch = fetch): Promise<SendResult> {
  const payload: ChatRequest = buildChatRequest(text, aiModel());
  const t0 = Date.now();
  try {
    const res = await fetchImpl(chatUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env('AI_API_KEY', 'hw-ai-key')}`,
        'X-Attempt': String(attempt),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), // covers headers + body (G5: > 60 s = failure)
    });
    const raw = await res.text();
    let body: unknown = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    const requestId = res.headers.get('x-request-id');
    const upstreamHeader = res.headers.get('x-upstream');
    const elapsedMs = Date.now() - t0;
    const error = res.status !== 200 ? `HTTP ${res.status}` : body === null ? 'invalid JSON body' : null;
    return { httpStatus: res.status, requestId, upstreamHeader, body, error, elapsedMs };
  } catch (e: any) {
    const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    return {
      httpStatus: null,
      requestId: null,
      upstreamHeader: null,
      body: null,
      error: timeout ? `timeout ${REQUEST_TIMEOUT_MS / 1000}s` : `network: ${String(e?.cause?.code ?? e?.name ?? 'error')}`,
      elapsedMs: Date.now() - t0,
    };
  }
}

// ---------------------------------------------------------------------------
// Recording results
// ---------------------------------------------------------------------------

async function finishAttempt(c: PoolClient, item: PickedItem, r: SendResult, o: AttemptOutcome, up: UpstreamInfo): Promise<void> {
  await c.query(
    `UPDATE attempts SET upstream = $2, http_status = $3, ok = $4, error = $5, finished_at = now() WHERE id = $1`,
    [item.attemptRowId, up.answered, r.httpStatus, o.ok, attemptErrorText(o.ok ? null : o.error, up.failedOver)],
  );
}

async function withRequestIdRetry(c: PoolClient, sql: string, params: any[], ridIndex: number): Promise<number> {
  await c.query('SAVEPOINT rid');
  try {
    const r = await c.query(sql, params);
    await c.query('RELEASE SAVEPOINT rid');
    return r.rowCount ?? 0;
  } catch (e: any) {
    if (e?.code !== '23505') throw e; // items.request_id UNIQUE
    await c.query('ROLLBACK TO SAVEPOINT rid');
    const p = params.slice();
    p[ridIndex] = null;
    const r = await c.query(sql, p);
    return r.rowCount ?? 0;
  }
}

export async function recordSuccess(item: PickedItem, r: SendResult, o: AttemptOutcome): Promise<ModelStatus | null> {
  const up = parseUpstream(r.upstreamHeader);
  const { tx } = await db();
  const n = await tx(async (c) => {
    await finishAttempt(c, item, r, o, up);
    return withRequestIdRetry(
      c,
      `UPDATE items SET state = '${STATE.DONE}', status = $2, original_status = $2,
         raw = $3::jsonb, answer = $4, request_id = $5, upstream = $6, lease_until = NULL, updated_at = now()
       WHERE id = $1 AND state = '${STATE.PROCESSING}' AND attempts = $7`,
      [item.id, o.status, JSON.stringify(o.raw), o.answer ? JSON.stringify(o.answer) : null, r.requestId, up.answered, item.attempt],
      4,
    );
  });
  return n ? o.status : null;
}

export async function recordFailure(item: PickedItem, r: SendResult, o: AttemptOutcome): Promise<'retry' | 'error' | null> {
  const up = parseUpstream(r.upstreamHeader);
  const outcome = failureOutcome(item.attempt);
  const { tx } = await db();
  const n = await tx(async (c) => {
    await finishAttempt(c, item, r, o, up);
    return withRequestIdRetry(
      c,
      outcome === 'error'
        ? `UPDATE items SET state = '${STATE.FAILED}', status = 'ERROR', original_status = COALESCE(original_status, 'ERROR'),
             request_id = COALESCE($2, request_id), upstream = COALESCE($3, upstream), lease_until = NULL, updated_at = now()
           WHERE id = $1 AND state = '${STATE.PROCESSING}' AND attempts = $4`
        : `UPDATE items SET state = '${STATE.QUEUED}',
             request_id = COALESCE($2, request_id), upstream = COALESCE($3, upstream), lease_until = NULL, updated_at = now()
           WHERE id = $1 AND state = '${STATE.PROCESSING}' AND attempts = $4`,
      [item.id, r.requestId, up.answered, item.attempt],
      1,
    );
  });
  return n ? outcome : null;
}

// ---------------------------------------------------------------------------
// Background loop
// ---------------------------------------------------------------------------

export interface DispatcherStats {
  running: boolean;
  paused: boolean;
  inFlight: number;
  picked: number;
  done: number;
  retried: number;
  errored: number;
  lastError: string | null;
  startedAt: string | null;
}

interface Handle {
  stats: DispatcherStats;
  stopping: boolean;
  inFlight: Set<Promise<void>>;
  wake: (() => void) | null;
  loop: Promise<void> | null;
  lastReap: number;
  lastLog: number;
}

const G = globalThis as unknown as { __vocDispatcher?: Handle };

function log(level: 'info' | 'warn' | 'error', msg: string): void {
  const line = `[dispatcher] ${msg}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

function sleep(h: Handle, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      if (h.wake === done) h.wake = null;
      resolve();
    }
    h.wake = done;
  });
}

function wakeUp(h: Handle | undefined): void {
  h?.wake?.();
}

async function processItem(h: Handle, item: PickedItem): Promise<void> {
  try {
    const r = await sendChat(item.text, item.attempt);
    const o = outcomeOf(r, item.text);
    if (o.ok) {
      if (await recordSuccess(item, r, o)) h.stats.done++;
    } else {
      const f = await recordFailure(item, r, o);
      if (f === 'retry') h.stats.retried++;
      else if (f === 'error') h.stats.errored++;
    }
  } catch (e: any) {
    // DB unreachable while recording: the lease expires and reapExpired() counts it as a failed attempt.
    h.stats.lastError = String(e?.message ?? e);
    log('error', `item ${item.id} attempt ${item.attempt}: ${h.stats.lastError}`);
  }
}

async function runLoop(h: Handle): Promise<void> {
  let backoff = 0;
  while (!h.stopping) {
    try {
      const { tx } = await db();
      if (Date.now() - h.lastReap >= REAP_EVERY_MS) {
        h.lastReap = Date.now();
        const n = await tx((c) => reapExpired(c));
        if (n) log('warn', `requeued/failed ${n} item(s) with expired lease`);
      }
      // Picks are sequential (order = G4 / seq), sends run concurrently up to CONCURRENCY.
      while (!h.stopping && h.inFlight.size < CONCURRENCY) {
        const r = await tx((c) => pickOne(c));
        if (r === 'paused') {
          h.stats.paused = true;
          break;
        }
        h.stats.paused = false;
        if (!r) break;
        h.stats.picked++;
        const p: Promise<void> = processItem(h, r).finally(() => {
          h.inFlight.delete(p);
          h.stats.inFlight = h.inFlight.size;
          wakeUp(h);
        });
        h.inFlight.add(p);
        h.stats.inFlight = h.inFlight.size;
      }
      backoff = 0;
    } catch (e: any) {
      h.stats.lastError = String(e?.message ?? e);
      backoff = Math.min(backoff ? backoff * 2 : 500, 5_000);
      if (Date.now() - h.lastLog > 10_000) {
        h.lastLog = Date.now();
        log('error', `loop: ${h.stats.lastError} (retrying)`);
      }
    }
    await sleep(h, backoff || POLL_MS);
  }
  await Promise.allSettled([...h.inFlight]);
}

/** Start the background loop once per process (safe to call many times). */
export function startDispatcher(): DispatcherStats {
  const cur = G.__vocDispatcher;
  if (cur && !cur.stopping && cur.loop) return cur.stats;
  const h: Handle = {
    stats: {
      running: true, paused: false, inFlight: 0, picked: 0, done: 0, retried: 0, errored: 0,
      lastError: null, startedAt: new Date().toISOString(),
    },
    stopping: false,
    inFlight: new Set(),
    wake: null,
    loop: null,
    lastReap: 0,
    lastLog: 0,
  };
  G.__vocDispatcher = h;
  h.loop = runLoop(h).finally(() => {
    h.stats.running = false;
  });
  log('info', `started → ${chatUrl()} · model ${aiModel()} · concurrency ${CONCURRENCY} · timeout ${REQUEST_TIMEOUT_MS / 1000}s`);
  return h.stats;
}

/** Stop picking and wait for in-flight sends to finish. */
export async function stopDispatcher(): Promise<void> {
  const h = G.__vocDispatcher;
  if (!h) return;
  h.stopping = true;
  wakeUp(h);
  await h.loop;
}

export function dispatcherStats(): DispatcherStats | null {
  return G.__vocDispatcher?.stats ?? null;
}

/** For `POST /api/test/dispatcher {"paused": bool}`. */
export async function setPaused(paused: boolean): Promise<void> {
  const { query } = await db();
  await query(
    `INSERT INTO dispatcher_state (id, paused) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET paused = EXCLUDED.paused`,
    [paused],
  );
  const h = G.__vocDispatcher;
  if (h) h.stats.paused = paused;
  wakeUp(h);
}

/** For `POST /api/test/reset` (call after deleting items): urgent_streak = 0; seq_counter = 0 when no items left. */
export async function resetDispatcherState(c?: PoolClient): Promise<void> {
  const sql = `UPDATE dispatcher_state SET urgent_streak = 0,
      seq_counter = CASE WHEN EXISTS (SELECT 1 FROM items) THEN seq_counter ELSE 0 END WHERE id = 1`;
  if (c) await c.query(sql);
  else await (await db()).query(sql);
}

// ---------------------------------------------------------------------------
// Telemetry (for /telemetry: telemetry-pending · upstream-row)
// ---------------------------------------------------------------------------

export interface Telemetry {
  pending: number;
  pendingNormal: number;
  pendingUrgent: number;
  processing: number;
  paused: boolean;
  urgentStreak: number;
  seqCounter: number;
  upstreams: UpstreamRow[];
  dispatcher: DispatcherStats | null;
}

export async function getTelemetry(): Promise<Telemetry> {
  const { query } = await db();
  const [p, st, ev, cnt] = await Promise.all([
    query(
      `SELECT count(*)::int AS pending,
              count(*) FILTER (WHERE NOT urgent)::int AS normal,
              count(*) FILTER (WHERE urgent)::int AS urgent,
              count(*) FILTER (WHERE state = '${STATE.PROCESSING}')::int AS processing
         FROM items WHERE state IN ('${STATE.QUEUED}', '${STATE.PROCESSING}')`,
    ),
    query(`SELECT paused, urgent_streak, seq_counter, (extract(epoch FROM now()) * 1000)::float8 AS now FROM dispatcher_state WHERE id = 1`),
    query(
      `SELECT upstream, ok, error, (extract(epoch FROM finished_at) * 1000)::float8 AS at
         FROM attempts WHERE finished_at IS NOT NULL AND finished_at > now() - interval '15 minutes'
        ORDER BY id`,
    ),
    query(`SELECT upstream, (count(*) FILTER (WHERE ok))::int AS n FROM attempts WHERE upstream IS NOT NULL GROUP BY upstream`),
  ]);
  const s = st.rows[0] ?? { paused: false, urgent_streak: 0, seq_counter: 0, now: Date.now() };
  const counts = new Map<string, number>(cnt.rows.map((r: any) => [r.upstream as string, Number(r.n)]));
  const events: AttemptEvent[] = ev.rows.map((r: any) => ({ upstream: r.upstream, ok: !!r.ok, error: r.error, at: Number(r.at) }));
  return {
    pending: p.rows[0].pending,
    pendingNormal: p.rows[0].normal,
    pendingUrgent: p.rows[0].urgent,
    processing: p.rows[0].processing,
    paused: !!s.paused,
    urgentStreak: Number(s.urgent_streak),
    seqCounter: Number(s.seq_counter),
    upstreams: computeUpstreamRows(events, counts, Number(s.now)),
    dispatcher: dispatcherStats(),
  };
}

// ---------------------------------------------------------------------------
// Auto-start inside the Next.js server (never during `next build` or unit tests)
// ---------------------------------------------------------------------------

if (
  typeof process !== 'undefined' &&
  process.env.NEXT_RUNTIME === 'nodejs' &&
  process.env.NEXT_PHASE !== 'phase-production-build' &&
  process.env.DISPATCHER_AUTOSTART !== '0'
) {
  startDispatcher();
}

// ---------------------------------------------------------------------------
// Unit tests — run: cd web && node --import ./tests/ts-resolve.mjs --test dispatcher/index.ts
// ---------------------------------------------------------------------------

interface SimItem {
  id: string;
  urgent: boolean;
  receivedAt: number;
  attempts: number;
  seq: number | null;
  state: 'queued' | 'dispatching' | 'done' | 'failed';
  status?: string;
}

/**
 * In-memory replica of pickOne(): same planPick() and lane ordering, used to test G4/seq/G5 without a DB.
 */
export function simulatePick(items: SimItem[], st: { urgentStreak: number; seqCounter: number }): SimItem | null {
  const oldest = (urgent: boolean) =>
    items.filter((i) => i.state === 'queued' && i.urgent === urgent).sort(compareWaiting)[0] ?? null;
  const plan = planPick(st.urgentStreak, oldest(true), oldest(false));
  if (!plan) return null;
  const it = plan.item;
  if (plan.firstPick) it.seq = ++st.seqCounter;
  it.attempts = plan.attempt;
  it.state = 'dispatching';
  st.urgentStreak = plan.newStreak;
  return it;
}

function isDirectRun(): boolean {
  const a = typeof process !== 'undefined' ? process.argv?.[1] ?? '' : '';
  return /[\\/]dispatcher[\\/]index\.ts$/.test(a);
}

if (isDirectRun()) {
  void Promise.all([import('node:test'), import('node:assert/strict')]).then(([t, a]) => {
    const { test } = t;
    const assert: typeof a.default = a.default;
    const mk = (id: number, urgent: boolean, receivedAt: number): SimItem => ({
      id: String(id), urgent, receivedAt, attempts: 0, seq: null, state: 'queued',
    });
    const drain = (items: SimItem[], st = { urgentStreak: 0, seqCounter: 0 }) => {
      const order: SimItem[] = [];
      for (let it = simulatePick(items, st); it; it = simulatePick(items, st)) {
        it.state = 'done';
        order.push(it);
      }
      return order;
    };
    const lanes = (order: SimItem[]) => order.map((i) => (i.urgent ? 'U' : 'N')).join('');

    test('G4 chooseLane: streak 3 → urgent, 4 → normal, 4 without normal → urgent', () => {
      assert.equal(chooseLane({ urgentStreak: 3, hasUrgent: true, hasNormal: true }), 'urgent');
      assert.equal(chooseLane({ urgentStreak: 4, hasUrgent: true, hasNormal: true }), 'normal');
      assert.equal(chooseLane({ urgentStreak: 9, hasUrgent: true, hasNormal: true }), 'normal');
      assert.equal(chooseLane({ urgentStreak: 4, hasUrgent: true, hasNormal: false }), 'urgent');
      assert.equal(chooseLane({ urgentStreak: 0, hasUrgent: false, hasNormal: true }), 'normal');
      assert.equal(chooseLane({ urgentStreak: 0, hasUrgent: false, hasNormal: false }), null);
      assert.equal(nextUrgentStreak(3, 'urgent'), 4);
      assert.equal(nextUrgentStreak(4, 'normal'), 0);
    });

    test('TC-G4-1: paused → 10 normal → 5 urgent + 5 urgent → resume', () => {
      const items: SimItem[] = [];
      let id = 1;
      for (let k = 0; k < 10; k++) items.push(mk(id++, false, 1000));
      for (let k = 0; k < 5; k++) items.push(mk(id++, true, 2000));
      for (let k = 0; k < 5; k++) items.push(mk(id++, true, 3000));
      const order = drain(items);
      assert.equal(lanes(order), 'UUUUNUUUUNUUNNNNNNNN');
      // data-seq = pick order 1..20
      assert.deepEqual(order.map((i) => i.seq), Array.from({ length: 20 }, (_, k) => k + 1));
      // urgent in received order: batch 1 (ids 11-15) before batch 2 (16-20); normal FIFO by id
      assert.deepEqual(order.filter((i) => i.urgent).map((i) => i.id), ['11', '12', '13', '14', '15', '16', '17', '18', '19', '20']);
      assert.deepEqual(order.filter((i) => !i.urgent).map((i) => i.id), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
      // invariant: never more than 4 urgent in a row while a normal is still waiting
      const bySeq = [...items].sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
      let run = 0;
      bySeq.forEach((it, k) => {
        const normalWaiting = bySeq.slice(k).some((x) => !x.urgent);
        run = it.urgent ? run + 1 : 0;
        if (normalWaiting) assert.ok(run <= URGENT_STREAK_MAX, `run ${run} at seq ${it.seq}`);
      });
    });

    test('G4: no normal waiting → urgent unlimited; urgent_streak carries over between drains', () => {
      const st = { urgentStreak: 0, seqCounter: 0 };
      const order = drain(Array.from({ length: 7 }, (_, k) => mk(k + 1, true, 1000)), st);
      assert.equal(lanes(order), 'UUUUUUU');
      assert.equal(st.urgentStreak, 7);
      // a normal arrives with more urgent: normal must go first (streak ≥ 4)
      const next = [mk(100, false, 5000), mk(101, true, 4000), mk(102, true, 4000)];
      assert.equal(lanes(drain(next, st)), 'NUU');
      assert.equal(st.seqCounter, 10);
    });

    test('G4: urgent first; within a lane oldest received_at then id', () => {
      const items = [mk(5, false, 100), mk(3, true, 300), mk(2, true, 200), mk(1, false, 100), mk(4, true, 200)];
      assert.deepEqual(drain(items).map((i) => i.id), ['2', '4', '3', '1', '5']);
    });

    test('seq only on first pick; retry keeps seq and original position (G5)', () => {
      const st = { urgentStreak: 0, seqCounter: 0 };
      const items = [mk(1, false, 100), mk(2, false, 200)];
      const a = simulatePick(items, st)!;
      assert.equal(a.id, '1');
      assert.equal(a.seq, 1);
      assert.equal(a.attempts, 1);
      a.state = 'queued'; // failed attempt 1 → back to queued
      const b = simulatePick(items, st)!;
      assert.equal(b.id, '1', 'retried item keeps its place ahead of newer items');
      assert.equal(b.seq, 1, 'seq unchanged on retry');
      assert.equal(b.attempts, 2);
      b.state = 'done';
      const c = simulatePick(items, st)!;
      assert.equal(c.id, '2');
      assert.equal(c.seq, 2);
      assert.equal(st.seqCounter, 2);
    });

    test('G5: fail2 → OK with attempts=3 · poison → ERROR with attempts=3, never a 4th send', () => {
      const run = (failsBefore: number) => {
        const st = { urgentStreak: 0, seqCounter: 0 };
        const items = [mk(1, false, 1)];
        const sent: number[] = [];
        for (let it = simulatePick(items, st); it; it = simulatePick(items, st)) {
          sent.push(it.attempts); // X-Attempt
          if (it.attempts > failsBefore) {
            it.state = 'done';
            it.status = 'OK';
          } else if (failureOutcome(it.attempts) === 'error') {
            it.state = 'failed';
            it.status = 'ERROR';
          } else {
            it.state = 'queued';
          }
        }
        return { sent, item: items[0] };
      };
      const f0 = run(0);
      assert.deepEqual(f0.sent, [1]);
      assert.equal(f0.item.status, 'OK');
      const f1 = run(1);
      assert.deepEqual(f1.sent, [1, 2]);
      assert.equal(f1.item.status, 'OK');
      const fail2 = run(2);
      assert.deepEqual(fail2.sent, [1, 2, 3]);
      assert.equal(fail2.item.status, 'OK');
      assert.equal(fail2.item.attempts, 3);
      const poison = run(99);
      assert.deepEqual(poison.sent, [1, 2, 3]);
      assert.equal(poison.item.status, 'ERROR');
      assert.equal(poison.item.attempts, 3);
      assert.equal(failureOutcome(1), 'retry');
      assert.equal(failureOutcome(2), 'retry');
      assert.equal(failureOutcome(3), 'error');
    });

    test('X-Upstream with several addresses', () => {
      assert.deepEqual(parseUpstream('127.0.0.1:8002, 127.0.0.1:8001'), {
        all: ['127.0.0.1:8002', '127.0.0.1:8001'], answered: '127.0.0.1:8001', failedOver: ['127.0.0.1:8002'],
      });
      assert.deepEqual(parseUpstream('10.0.0.5:8002'), { all: ['10.0.0.5:8002'], answered: '10.0.0.5:8002', failedOver: [] });
      assert.equal(parseUpstream('a:1, b:2 : c:3').answered, 'c:3');
      assert.deepEqual(parseUpstream(null), { all: [], answered: null, failedOver: [] });
      assert.equal(parseUpstream('').answered, null);
      assert.equal(attemptErrorText(null, []), null);
      assert.equal(attemptErrorText('HTTP 500', ['x:1', 'y:2']), 'HTTP 500; failover_from=x:1,y:2');
      assert.deepEqual(failoverFromError('HTTP 500; failover_from=x:1,y:2'), ['x:1', 'y:2']);
    });

    // A vLLM-shaped 200 body like mock-ai/server.py: label token logprob = ln((conf + 0.5) / 100).
    const completion = (label: string, conf: number, content?: string) => {
      const lp = conf >= 100 ? 0 : Math.log((conf + 0.5) / 100);
      const toks: [string, number][] = [['{"', -0.0001], ['label', -0.0001], ['":', -0.0001], [' "', -0.0001], [label, lp], ['"}', -0.0001]];
      return {
        id: 'chatcmpl-x', model: 'voc',
        choices: [{ index: 0, finish_reason: 'stop',
          message: { role: 'assistant', content: content ?? toks.map((t) => t[0]).join('') },
          logprobs: { content: toks.map(([token, logprob]) => ({ token, logprob, top_logprobs: [] })) } }],
        usage: { prompt_tokens: 50, completion_tokens: toks.length, total_tokens: 50 + toks.length },
      };
    };
    const ok200 = (body: unknown, elapsedMs = 120): SendResult => ({
      httpStatus: 200, requestId: 'rid-1', upstreamHeader: 'mock-ai-0:8001', body, error: null, elapsedMs,
    });

    test('G4 matches rules.ts nextLane/URGENT_STREAK_MAX; G5 constants from rules.ts', async () => {
      const rules = await import('../lib/rules');
      for (let streak = 0; streak <= 6; streak++) {
        for (const hasUrgent of [false, true]) {
          for (const hasNormal of [false, true]) {
            assert.equal(chooseLane({ urgentStreak: streak, hasUrgent, hasNormal }), rules.nextLane(streak, hasUrgent, hasNormal));
          }
        }
      }
      assert.equal(URGENT_STREAK_MAX, rules.URGENT_STREAK_MAX);
      assert.equal(MAX_ATTEMPTS, rules.MAX_ATTEMPTS);
      for (let n = 1; n <= 3; n++) assert.equal(failureOutcome(n) === 'error', rules.stateAfterFailure(n) === 'ERROR');
    });

    test('sendChat: POST /v1/chat/completions, Bearer, X-Attempt, OpenAI body with model from AI_MODEL', async () => {
      const saved = { u: process.env.AI_BASE_URL, k: process.env.AI_API_KEY, m: process.env.AI_MODEL };
      process.env.AI_BASE_URL = 'http://nginx:8080/';
      process.env.AI_API_KEY = 'k-123';
      process.env.AI_MODEL = 'base';
      try {
        const seen: { url?: string; init?: RequestInit } = {};
        const fake = (async (url: any, init: any) => {
          seen.url = String(url);
          seen.init = init;
          return new Response(JSON.stringify(completion('neg', 85)), {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-request-id': 'abc', 'x-upstream': 'mock-ai-1:8002, mock-ai-0:8001' },
          });
        }) as typeof fetch;
        const r = await sendChat('[[neg:85]] ของมาช้ามาก', 2, fake);
        const url = seen.url;
        const init = seen.init!;
        assert.equal(url, 'http://nginx:8080/v1/chat/completions');
        assert.equal(init.method, 'POST');
        const hdr = init.headers as Record<string, string>;
        assert.equal(hdr['X-Attempt'], '2');
        assert.equal(hdr.Authorization, 'Bearer k-123');
        assert.equal(hdr['Content-Type'], 'application/json');
        const body = JSON.parse(String(init.body));
        assert.equal(body.model, 'base');
        assert.equal(body.temperature, 0);
        assert.equal(body.max_tokens, 16);
        assert.equal(body.logprobs, true);
        assert.equal(body.top_logprobs, 1);
        assert.equal(body.stream, false);
        assert.equal(body.messages[0].role, 'system');
        assert.deepEqual(body.messages[1], { role: 'user', content: '[[neg:85]] ของมาช้ามาก' });
        assert.deepEqual(body, JSON.parse(JSON.stringify(buildChatRequest('[[neg:85]] ของมาช้ามาก', 'base'))));
        assert.equal(r.httpStatus, 200);
        assert.equal(r.error, null);
        assert.equal(r.requestId, 'abc');
        assert.equal(parseUpstream(r.upstreamHeader).answered, 'mock-ai-0:8001');
        const o = outcomeOf(r, '[[neg:85]] ของมาช้ามาก');
        assert.equal(o.ok, true);
        assert.deepEqual(o.answer, { label: 'neg', conf_pct: 85 });
        assert.equal(o.status, evaluateStatus({ label: 'neg', conf_pct: 85 }, textLength('[[neg:85]] ของมาช้ามาก')));
        // default model `voc` when AI_MODEL is unset
        delete process.env.AI_MODEL;
        await sendChat('x', 1, fake);
        assert.equal(JSON.parse(String(seen.init!.body)).model, 'voc');
      } finally {
        for (const [k, v] of [['AI_BASE_URL', saved.u], ['AI_API_KEY', saved.k], ['AI_MODEL', saved.m]] as const) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });

    test('sendChat: HTTP 500 / timeout / network → failed attempt without customer text in the error', async () => {
      const text = 'poison ข้อความลับของลูกค้า';
      const r500 = await sendChat(text, 1, (async () => new Response('{"error":"poison"}', { status: 500 })) as typeof fetch);
      assert.equal(r500.httpStatus, 500);
      assert.equal(r500.error, 'HTTP 500');
      const timeout = await sendChat(text, 1, (async () => {
        throw new DOMException('timed out', 'TimeoutError');
      }) as typeof fetch);
      assert.equal(timeout.httpStatus, null);
      assert.equal(timeout.error, 'timeout 60s');
      const net = await sendChat(text, 1, (async () => {
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      }) as typeof fetch);
      assert.equal(net.error, 'network: ECONNREFUSED');
      for (const r of [r500, timeout, net]) {
        const o = outcomeOf(r, text);
        assert.equal(o.ok, false);
        assert.equal(o.status, null);
        assert.ok(o.error && !o.error.includes('ลูกค้า') && !o.error.includes('poison'));
      }
    });

    test('outcomeOf: answerFromCompletion + evaluateStatus(answer, L); unparseable answer = G5 failure', () => {
      // status from rules.ts with L = textLength(text) (mock prefix not counted)
      const cases: [string, string, number][] = [
        ['[[pos:95]] บริการดีมาก', 'pos', 95],
        ['[[neg:85]] ของเสียหาย', 'neg', 85],
        ['[[q:70]] เปิดกี่โมง', 'q', 70],
        ['[[neu:40]] รับทราบครับ', 'neu', 40],
        ['[[pos:99]] ดี', 'pos', 99], // L = 1 → INVALID (R4)
        ['[[xyz:90]] อะไรก็ได้', 'xyz', 90], // unknown label → INVALID (R4)
      ];
      for (const [text, label, conf] of cases) {
        const o = outcomeOf(ok200(completion(label, conf)), text);
        assert.equal(o.ok, true, text);
        assert.deepEqual(o.answer, { label, conf_pct: conf });
        assert.equal(o.status, evaluateStatus({ label, conf_pct: conf }, textLength(text)), text);
        assert.equal(o.raw!.completion_tokens, 6);
        assert.deepEqual(o.raw!.logprobs.map((t) => t.token), [label]);
      }
      assert.equal(outcomeOf(ok200(completion('pos', 95)), '[[pos:95]] บริการดีมาก').status, 'OK');
      assert.equal(outcomeOf(ok200(completion('pos', 99)), '[[pos:99]] ดี').status, 'INVALID');
      // 200 but not JSON / no label / no logprobs → failed attempt (not INVALID)
      const noLp = completion('neg', 85) as any;
      delete noLp.choices[0].logprobs;
      const bad: unknown[] = [null, {}, completion('neg', 85, 'I think it is negative'), completion('neg', 85, '{"lbl": "neg"}'), noLp];
      for (const body of bad) {
        const o = outcomeOf(ok200(body), 'ข้อความทดสอบ');
        assert.equal(o.ok, false);
        assert.equal(o.status, null);
        assert.equal(o.answer, null);
      }
      assert.equal(outcomeOf({ ...ok200(null), error: 'invalid JSON body' }, 'abc').error, 'invalid JSON body');
      assert.equal(outcomeOf(ok200({}), 'abc').error, 'unparseable answer');
      // > 60 s counts as failure even with a good answer
      const slow = outcomeOf(ok200(completion('pos', 95), REQUEST_TIMEOUT_MS + 1), '[[pos:95]] บริการดีมาก');
      assert.equal(slow.ok, false);
      assert.equal(slow.error, 'timeout 60s');
      // unparseable on attempts 1, 2, 3 → retry, retry, ERROR (never a 4th send)
      assert.deepEqual([1, 2, 3].map((n) => failureOutcome(n)), ['retry', 'retry', 'error']);
    });

    test('telemetry upstream rows: count, down on last failure / failover / 30 s silence', () => {
      const now = 1_000_000;
      const counts = new Map([['mock-ai-0:8001', 12], ['mock-ai-1:8002', 9]]);
      let rows = computeUpstreamRows(
        [
          { upstream: 'mock-ai-1:8002', ok: true, error: null, at: now - 5000 },
          { upstream: 'mock-ai-0:8001', ok: true, error: null, at: now - 4000 },
        ],
        counts,
        now,
      );
      assert.deepEqual(rows.map((r) => [r.upstream, r.state, r.count]), [['mock-ai-0:8001', 'up', 12], ['mock-ai-1:8002', 'up', 9]]);
      rows = computeUpstreamRows(
        [
          { upstream: 'mock-ai-1:8002', ok: true, error: null, at: now - 9000 },
          { upstream: 'mock-ai-0:8001', ok: true, error: 'failover_from=mock-ai-1:8002', at: now - 1000 },
        ],
        counts,
        now,
      );
      assert.equal(rows.find((r) => r.upstream === 'mock-ai-1:8002')!.state, 'down');
      assert.equal(rows.find((r) => r.upstream === 'mock-ai-0:8001')!.state, 'up');
      rows = computeUpstreamRows(
        [
          { upstream: 'mock-ai-1:8002', ok: true, error: null, at: now - 40_000 },
          { upstream: 'mock-ai-0:8001', ok: true, error: null, at: now - 1000 },
        ],
        counts,
        now,
      );
      assert.equal(rows.find((r) => r.upstream === 'mock-ai-1:8002')!.state, 'down');
      rows = computeUpstreamRows([{ upstream: 'mock-ai-0:8001', ok: false, error: 'HTTP 500', at: now }], counts, now);
      assert.equal(rows.find((r) => r.upstream === 'mock-ai-0:8001')!.state, 'down');
      // both idle for > 30 s (no traffic) → neither is marked down
      rows = computeUpstreamRows([], counts, now);
      assert.deepEqual(rows.map((r) => r.state), ['up', 'up']);
    });

    test('constants match DESIGN §6', () => {
      assert.equal(CONCURRENCY, 8);
      assert.equal(MAX_ATTEMPTS, 3);
      assert.equal(REQUEST_TIMEOUT_MS, 60_000);
      assert.equal(URGENT_STREAK_MAX, 4);
      assert.ok(LEASE_MS > REQUEST_TIMEOUT_MS);
    });
  });
}

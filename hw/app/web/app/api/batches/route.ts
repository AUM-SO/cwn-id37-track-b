/**
 * POST /api/batches — submit one batch of customer messages (FR-02 · FR-03 · FR-04).
 * GET  /api/batches — recent batches visible to the caller (staff: own unit only).
 *
 * Body: JSON `{"text": "<whole textbox>", "urgent": bool, "label"?: string}`
 *       or form-data / urlencoded with fields `text`, `urgent`, `label`.
 * One line = one message (split with `splitText`: `\n` or `\r\n`, one final line break ignored).
 *
 * Order of checks (whole batch is rejected, nothing is stored):
 *   G12  not logged in → 401 · not staff → 403
 *   G1   1–30 lines                                   → 400
 *   G3   urgent && n > 5                              → 400
 *   G2   every line 1 ≤ L ≤ 500 (error names the line) → 400
 *   G6   (normal batches) in ONE transaction, under pg_advisory_xact_lock:
 *        P = normal items in queued + dispatching; P + n > cap → 429 + Retry-After (message in minutes)
 *        else INSERT batch + items in the same transaction.
 *
 * Storage: items.text = the line as typed (mock prefix kept, the mock reads it) ·
 *   items.filename = position in the batch starting at "1" (data-item) ·
 *   items.seq is NOT NULL: INSERT uses a unique negative placeholder; the dispatcher assigns
 *   seq_counter + 1 on the first pick.
 *
 * All limits/messages come from lib/rules.ts; permissions from lib/access.ts.
 */
import type { NextRequest } from 'next/server';
import { getRequestUser } from '@/lib/auth';
import { decide, denyResponse, unitCondition } from '@/lib/access';
import { checkBatch, checkQueue, splitText } from '@/lib/rules';
import { query, tx } from '@/lib/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Same key in every process → only one normal batch at a time can count P and insert (G6). */
const G6_LOCK_KEY = 0x564f_0006; // "VO" + 6

/** Hard stop for absurd bodies (30 lines × 500 code points is far below this even JSON-escaped). */
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_LABEL_LEN = 200;

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extra } });
}

function reject(status: 400 | 413 | 415, error: string, message: string, line?: number): Response {
  return json(line ? { error, message, line } : { error, message }, status);
}

function truthy(v: unknown): boolean {
  if (v === true || v === 1) return true;
  return typeof v === 'string' && ['1', 'true', 'on', 'yes'].includes(v.trim().toLowerCase());
}

function cleanLabel(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  return Array.from(v.trim()).slice(0, MAX_LABEL_LEN).join('');
}

interface Submission {
  text: unknown;
  urgent: unknown;
  label: unknown;
}

/** Read `{text, urgent, label}` from JSON, multipart form-data or urlencoded bodies. */
async function readBody(req: NextRequest): Promise<Submission | Response> {
  const ctype = (req.headers.get('content-type') ?? '').toLowerCase();
  if (ctype.startsWith('application/json') || ctype.endsWith('+json')) {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return reject(400, 'BAD_JSON', 'อ่าน JSON ที่ส่งมาไม่ได้');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reject(400, 'BAD_JSON', 'ต้องส่ง {"text": "...", "urgent": true|false}');
    }
    const o = body as Record<string, unknown>;
    return { text: o.text, urgent: o.urgent, label: o.label };
  }
  if (ctype.startsWith('multipart/form-data') || ctype.startsWith('application/x-www-form-urlencoded')) {
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      return reject(400, 'BAD_FORM', 'อ่านข้อมูลที่ส่งมาไม่ได้');
    }
    return { text: form.get('text'), urgent: form.get('urgent'), label: form.get('label') };
  }
  return reject(415, 'BAD_CONTENT_TYPE', 'ต้องส่งแบบ application/json หรือ form-data ช่อง text');
}

type TxResult =
  | { ok: true; batchId: number; items: { id: number; item: number }[] }
  | { ok: false; retryAfter: number; message: string; pending: number };

export async function POST(req: NextRequest): Promise<Response> {
  // ---- G12 ---------------------------------------------------------------
  const user = await getRequestUser(req);
  const d = decide(user, 'batch.submit');
  if (!d.ok) return denyResponse(d.status);
  if (!user!.unit) return denyResponse(403); // staff must belong to a unit

  // ---- parse -------------------------------------------------------------
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return reject(413, 'BODY_TOO_LARGE', 'ข้อมูลที่ส่งมาใหญ่เกินไป ส่งได้ไม่เกิน 30 ข้อความ ข้อความละไม่เกิน 500 ตัวอักษร');
  }
  const body = await readBody(req);
  if (body instanceof Response) return body;

  if (body.text !== undefined && body.text !== null && typeof body.text !== 'string') {
    return reject(400, 'BAD_TEXT', 'ช่อง text ต้องเป็นข้อความ');
  }
  const text = typeof body.text === 'string' ? body.text : '';
  const urgent = truthy(body.urgent);
  const label = cleanLabel(body.label);

  // ---- G1 → G3 → G2 (rules.ts; G2 errors carry the 1-based line number) ----
  const lines = splitText(text);
  const chk = checkBatch(lines, urgent);
  if (!chk.ok) return reject(chk.status, chk.code, chk.message, chk.line);
  // PostgreSQL TEXT cannot hold NUL — reject instead of failing at INSERT.
  const nul = chk.lines.findIndex((l) => l.includes('\u0000'));
  if (nul >= 0) {
    return reject(400, 'BAD_TEXT', `บรรทัดที่ ${nul + 1} มีอักขระที่ใช้ไม่ได้ ทั้งชุดไม่ถูกบันทึก`, nul + 1);
  }

  // ---- G6 + insert, atomically ----------------------------------------------
  const n = chk.lines.length;
  let result: TxResult;
  try {
    result = await tx<TxResult>(async (c) => {
      if (!urgent) {
        await c.query('SELECT pg_advisory_xact_lock($1)', [G6_LOCK_KEY]);
        const r = await c.query<{ p: string }>(
          `SELECT count(*)::bigint AS p FROM items
            WHERE NOT urgent AND state IN ('queued','dispatching')`,
        );
        const pending = Number(r.rows[0].p);
        const q = checkQueue(pending, n, urgent);
        if (!q.ok) return { ok: false, retryAfter: q.retryAfter, message: q.message, pending };
      }

      const b = await c.query<{ id: number }>(
        'INSERT INTO batches (user_id, label) VALUES ($1, $2) RETURNING id',
        [user!.id, label],
      );
      const batchId = Number(b.rows[0].id);
      const items: { id: number; item: number }[] = [];
      for (let i = 0; i < n; i++) {
        // seq จริงออกตอน dispatcher หยิบครั้งแรก (DESIGN §6) — ตอนนี้ใช้ค่าติดลบที่ไม่ซ้ำเป็นตัวแทน
        const seq = -Number((await c.query<{ v: string }>("SELECT nextval('items_id_seq')::text AS v")).rows[0].v);
        const r = await c.query<{ id: string }>(
          `INSERT INTO items (batch_id, user_id, seq, state, urgent, filename, text)
           VALUES ($1, $2, $3, 'queued', $4, $5, $6) RETURNING id`,
          [batchId, user!.id, seq, urgent, String(i + 1), chk.lines[i]],
        );
        items.push({ id: Number(r.rows[0].id), item: i + 1 });
      }
      return { ok: true, batchId, items };
    });
  } catch (e) {
    console.error('[api/batches] insert failed', e);
    return json({ error: 'INTERNAL', message: 'บันทึกชุดข้อความไม่สำเร็จ กรุณาลองใหม่' }, 500);
  }

  if (!result.ok) {
    return json(
      { error: 'QUEUE_FULL', message: result.message, retry_after: result.retryAfter, pending: result.pending, n },
      429,
      { 'Retry-After': String(result.retryAfter) },
    );
  }

  return json(
    {
      batch_id: result.batchId,
      urgent,
      count: result.items.length,
      unit: user!.unit,
      items: result.items.map((it) => ({ ...it, state: 'queued' })),
    },
    201,
  );
}

/** Recent batches with per-state counts (staff: own unit · reviewer: all units). */
export async function GET(req: NextRequest): Promise<Response> {
  const user = await getRequestUser(req);
  const d = decide(user, 'results.view');
  if (!d.ok) return denyResponse(d.status);

  const params: unknown[] = [];
  const where = unitCondition(user!, 'u.site_code', params);
  const r = await query(
    `SELECT b.id, b.label, b.created_at, u.site_code AS unit,
            bool_or(i.urgent) AS urgent,
            count(i.id)::int AS total,
            count(i.id) FILTER (WHERE i.state IN ('queued','dispatching'))::int AS pending,
            count(i.id) FILTER (WHERE i.state IN ('done','failed'))::int AS finished
       FROM batches b
       JOIN users u ON u.id = b.user_id
       LEFT JOIN items i ON i.batch_id = b.id
      WHERE TRUE${where}
      GROUP BY b.id, u.site_code
      ORDER BY b.id DESC
      LIMIT 200`,
    params,
  );
  return json({ batches: r.rows });
}

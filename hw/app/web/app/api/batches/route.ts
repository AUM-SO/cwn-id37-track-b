/**
 * POST /api/batches — submit one batch of images (FR-02 · FR-03 · FR-04).
 * GET  /api/batches — recent batches visible to the caller (staff: own unit only).
 *
 * Order of checks (whole batch is rejected, nothing is stored):
 *   G12  not logged in → 401 · not staff → 403
 *   G1   1–30 files                     → 400
 *   G3   urgent && n > 5                → 400
 *   G2   JPEG/PNG (extension + magic bytes) and size ≤ 5,242,880 bytes → 400
 *   G6   (normal batches) in ONE transaction, under pg_advisory_xact_lock:
 *        P = normal items in queued + dispatching; P + n > cap → 429 + Retry-After
 *        else INSERT batch + items in the same transaction.
 *
 * Storage contract (schema has no image column):
 *   image bytes → `${UPLOAD_DIR}/<items.id>` (no extension; original name in items.filename).
 *   Files are written before COMMIT, so the dispatcher never sees a row without its file;
 *   on any failure the transaction is rolled back and the written files are removed.
 *   items.seq is NOT NULL: INSERT uses a unique negative placeholder; the dispatcher assigns seq_counter+1 on first pick.
 *
 * All limits/messages come from lib/rules.ts; permissions from lib/access.ts.
 */
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { NextRequest } from 'next/server';
import { getRequestUser } from '@/lib/auth';
import { decide, denyResponse, unitCondition } from '@/lib/access';
import { BATCH_MAX, MAX_FILE_BYTES, checkBatch, checkQueue, type BatchFile } from '@/lib/rules';
import { query, tx } from '@/lib/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Same key in every process → only one normal batch at a time can count P and insert (G6). */
const G6_LOCK_KEY = 0x5347_0006; // "SG" + 6

const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(process.cwd(), 'data', 'uploads');

/** Hard stop for absurd bodies before parsing (30 × 5 MB + multipart overhead). */
const MAX_BODY_BYTES = BATCH_MAX * MAX_FILE_BYTES + 2 * 1024 * 1024;
const MAX_FILENAME_LEN = 200;
const MAX_LABEL_LEN = 200;

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extra } });
}

function reject(status: 400 | 413 | 415, error: string, message: string, file?: string): Response {
  return json(file ? { error, message, file } : { error, message }, status);
}

function truthy(v: FormDataEntryValue | null): boolean {
  return typeof v === 'string' && ['1', 'true', 'on', 'yes'].includes(v.trim().toLowerCase());
}

/** Keep only the base name (browsers may send paths) and strip control characters. */
function cleanName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const s = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return Array.from(s).slice(0, MAX_FILENAME_LEN).join('');
}

function isFile(v: FormDataEntryValue): v is File {
  return typeof v === 'object' && v !== null && typeof (v as File).arrayBuffer === 'function';
}

interface Upload {
  name: string;
  bytes: Uint8Array;
}

type TxResult =
  | { ok: true; batchId: number; items: { id: number; seq: number; filename: string }[] }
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
    return reject(413, 'BODY_TOO_LARGE', `ส่งได้ไม่เกิน ${BATCH_MAX} ภาพ ภาพละไม่เกิน 5 MB`);
  }
  const ctype = req.headers.get('content-type') ?? '';
  if (!/^multipart\/form-data/i.test(ctype)) {
    return reject(415, 'BAD_CONTENT_TYPE', 'ต้องส่งแบบ multipart/form-data');
  }
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return reject(400, 'BAD_FORM', 'อ่านข้อมูลที่ส่งมาไม่ได้');
  }

  const urgent = truthy(form.get('urgent'));
  const labelRaw = form.get('label');
  const label =
    typeof labelRaw === 'string' && labelRaw.trim() ? Array.from(labelRaw.trim()).slice(0, MAX_LABEL_LEN).join('') : null;

  // Every File entry counts, whatever the field name (files, files[], file …).
  const files: File[] = [];
  for (const [, v] of form.entries()) if (isFile(v)) files.push(v);

  // ---- G1 + G3 + G2 (count first so a 31-file batch is not read into memory) ----
  const meta: BatchFile[] = files.map((f) => ({ name: cleanName(f.name), size: f.size }));
  const pre = checkBatch(meta, urgent);
  if (!pre.ok) return reject(pre.status, pre.code, pre.message, pre.file);

  const uploads: Upload[] = [];
  for (let i = 0; i < files.length; i++) {
    const bytes = new Uint8Array(await files[i].arrayBuffer());
    uploads.push({ name: meta[i].name, bytes });
  }
  // Magic bytes + real byte length (do not trust File.size alone).
  const full = checkBatch(
    uploads.map((u) => ({ name: u.name, size: u.bytes.byteLength, head: u.bytes.subarray(0, 16) })),
    urgent,
  );
  if (!full.ok) return reject(full.status, full.code, full.message, full.file);

  // ---- G6 + insert, atomically ----------------------------------------------
  const n = uploads.length;
  const written: string[] = [];
  let result: TxResult;
  try {
    await mkdir(UPLOAD_DIR, { recursive: true });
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
      const items: { id: number; seq: number; filename: string }[] = [];
      for (const u of uploads) {
        // seq จริงออกตอน dispatcher หยิบครั้งแรก (DESIGN §6) — ตอนนี้ใช้ค่าติดลบที่ไม่ซ้ำเป็นตัวแทน
        const seq = -Number((await c.query<{ v: string }>("SELECT nextval('items_id_seq')::text AS v")).rows[0].v);
        const r = await c.query<{ id: string }>(
          `INSERT INTO items (batch_id, user_id, seq, state, urgent, filename)
           VALUES ($1, $2, $3, 'queued', $4, $5) RETURNING id`,
          [batchId, user!.id, seq, urgent, u.name],
        );
        const id = Number(r.rows[0].id);
        const file = path.join(UPLOAD_DIR, String(id));
        written.push(file);
        await writeFile(file, u.bytes);
        items.push({ id, seq, filename: u.name });
      }
      return { ok: true, batchId, items };
    });
  } catch (e) {
    await Promise.all(written.map((f) => unlink(f).catch(() => {})));
    console.error('[api/batches] insert failed', e);
    return json({ error: 'INTERNAL', message: 'บันทึกชุดงานไม่สำเร็จ กรุณาลองใหม่' }, 500);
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

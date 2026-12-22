/**
 * /results — FR-08 · FR-09 · G8 · G12 (DESIGN §7.4)
 *
 * - One page, no pagination (≥ 300 rows), newest first.
 * - Each row: data-testid="result-row" + data-item (filename) · data-unit · data-urgent (true/false) ·
 *   data-status · data-original-status · data-seq (empty until the dispatcher picks it) ·
 *   data-attempts · data-upstream · data-request-id.
 * - Reviewers get an `override-open` button per row. It opens the override dialog
 *   (`override-status` · `override-reason` · `override-submit` · `override-error`) through
 *   `?override=<item id>` and submits to a Server Action in this file, so the page works without client JS.
 * - Not logged in, or a role without `results.view` (admin) → redirect to /login (DESIGN §7.4).
 * - build-stamp is rendered once by app/layout.tsx for every page (not duplicated here).
 */
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { getSessionUser, type SessionUser } from '@/lib/auth';
import { can, decide, pageAccess, unitCondition, visiblePages } from '@/lib/access';
import { checkOverride, isFinalStatus, OVERRIDE_REASON_MIN, OVERRIDE_STATUSES } from '@/lib/rules';
import { query, tx } from '@/lib/db';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

interface ResultRow {
  id: string;
  filename: string;
  unit: string | null;
  urgent: boolean;
  state: string;
  status: string;
  original_status: string | null;
  seq: string | null;
  attempts: number;
  upstream: string | null;
  request_id: string | null;
  received: string;
}

interface OverrideHistory {
  from_status: string | null;
  to_status: string;
  reason: string | null;
  reviewer: string;
  at: string;
}

const STATE_LABEL: Readonly<Record<string, string>> = {
  queued: 'QUEUED',
  dispatching: 'PROCESSING',
  failed: 'ERROR',
};

/** Status shown in `data-status`: the final status, or QUEUED/PROCESSING while not finished. */
function displayStatus(r: Pick<ResultRow, 'status' | 'state'>): string {
  if (isFinalStatus(r.status)) return r.status;
  return STATE_LABEL[r.state] ?? r.status;
}

/** Status from the model before any override (falls back to the current final status). */
function originalStatus(r: Pick<ResultRow, 'status' | 'original_status'>): string {
  if (r.original_status) return r.original_status;
  return isFinalStatus(r.status) ? r.status : '';
}

/** `data-seq` stays empty until the dispatcher picked the item for the first time. */
function displaySeq(r: Pick<ResultRow, 'seq' | 'state' | 'attempts'>): string {
  if (r.seq === null || r.seq === undefined) return '';
  if (r.state === 'queued' && Number(r.attempts) === 0) return '';
  return String(r.seq);
}

async function loadRows(user: SessionUser): Promise<ResultRow[]> {
  const params: unknown[] = [];
  const cond = unitCondition(user, 'u.site_code', params);
  const r = await query<ResultRow>(
    `SELECT i.id::text AS id, i.filename, u.site_code AS unit, i.urgent, i.state, i.status,
            i.original_status, i.seq::text AS seq, i.attempts, i.upstream, i.request_id,
            to_char(i.received_at AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS') AS received
       FROM items i
       JOIN users u ON u.id = i.user_id
      WHERE TRUE${cond}
      ORDER BY i.received_at DESC, i.id DESC`,
    params,
  );
  return r.rows;
}

async function loadHistory(itemId: string): Promise<OverrideHistory[]> {
  const r = await query<OverrideHistory>(
    `SELECT o.from_status, o.to_status, o.reason, u.username AS reviewer,
            to_char(o.created_at AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS') AS at
       FROM overrides o
       JOIN users u ON u.id = o.reviewer_id
      WHERE o.item_id = $1
      ORDER BY o.id DESC`,
    [itemId],
  );
  return r.rows;
}

// ---------------------------------------------------------------------------
// G8: override (Server Action)
// ---------------------------------------------------------------------------

const OVERRIDE_ERRORS: Readonly<Record<string, string>> = {
  BAD_STATUS: 'สถานะต้องเป็น OK, WARN, ALERT หรือ INVALID',
  REASON_TOO_SHORT: `เหตุผลต้องมีอย่างน้อย ${OVERRIDE_REASON_MIN} ตัวอักษร`,
  FORBIDDEN: 'บัญชีนี้ไม่มีสิทธิ์แก้ผล',
  NOT_FOUND: 'ไม่พบรายการ',
  NOT_FINAL: 'รายการนี้ยังตรวจไม่เสร็จ แก้ผลไม่ได้',
  FAILED: 'บันทึกการแก้ผลไม่สำเร็จ กรุณาลองใหม่',
};

const ITEM_ID_RE = /^\d{1,18}$/;

async function overrideAction(formData: FormData): Promise<void> {
  'use server';
  const user = await getSessionUser();
  if (!user) redirect('/login');

  const itemId = String(formData.get('item') ?? '');
  const newStatus = formData.get('status');
  const reason = formData.get('reason');
  if (!ITEM_ID_RE.test(itemId)) redirect('/results');

  let code: string | null = null;
  const role = decide(user, 'item.override');
  if (!role.ok) {
    code = 'FORBIDDEN';
  } else {
    const check = checkOverride(newStatus, typeof reason === 'string' ? reason : '');
    if (!check.ok) {
      code = check.code;
    } else {
      try {
        code = await tx(async (c) => {
          const cur = await c.query<{ status: string; unit: string | null }>(
            `SELECT i.status, u.site_code AS unit
               FROM items i JOIN users u ON u.id = i.user_id
              WHERE i.id = $1
              FOR UPDATE OF i`,
            [itemId],
          );
          if (cur.rowCount === 0) return 'NOT_FOUND';
          const item = cur.rows[0];
          const d = decide(user, 'item.override', item.unit);
          if (!d.ok) return d.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN';
          if (!isFinalStatus(item.status)) return 'NOT_FINAL';
          await c.query(
            `INSERT INTO overrides (item_id, reviewer_id, from_status, to_status, reason)
             VALUES ($1, $2, $3, $4, $5)`,
            [itemId, user.id, item.status, check.status, check.reason],
          );
          await c.query(
            `UPDATE items
                SET original_status = COALESCE(original_status, status),
                    status = $2,
                    updated_at = now()
              WHERE id = $1`,
            [itemId, check.status],
          );
          return null;
        });
      } catch (e) {
        console.error('override failed', e);
        code = 'FAILED';
      }
    }
  }

  revalidatePath('/results');
  if (code) {
    const st = typeof newStatus === 'string' ? `&st=${encodeURIComponent(newStatus)}` : '';
    redirect(`/results?override=${itemId}&error=${code}${st}`);
  }
  revalidatePath('/report');
  redirect('/results');
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

type SearchParams = Record<string, string | string[] | undefined>;

function one(v: string | string[] | undefined): string {
  return (Array.isArray(v) ? v[0] : v) ?? '';
}

const STATUS_CLASS: Readonly<Record<string, string>> = {
  OK: 'st-ok',
  WARN: 'st-warn',
  ALERT: 'st-alert',
  INVALID: 'st-invalid',
  ERROR: 'st-error',
};

const PAGE_LABEL: Readonly<Record<string, string>> = {
  '/submit': 'ส่งงาน',
  '/results': 'ผล',
  '/report': 'รายงาน',
  '/telemetry': 'สถานะระบบ',
};

const CSS = `
.sg-wrap{font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;max-width:1280px;margin:0 auto;padding:16px;color:#1f2933}
.sg-head{display:flex;align-items:center;gap:12px;border-bottom:2px solid #f5b700;padding-bottom:8px;margin-bottom:12px}
.sg-head img{width:40px;height:40px}
.sg-head h1{font-size:20px;margin:0}
.sg-nav{margin-left:auto;display:flex;gap:12px;font-size:14px}
.sg-nav a{color:#334e68;text-decoration:none}
.sg-nav a[aria-current=page]{font-weight:700;text-decoration:underline}
.sg-meta{font-size:13px;color:#52606d;margin:4px 0 10px}
table.sg-results{border-collapse:collapse;width:100%;font-size:13px}
.sg-results th,.sg-results td{border-bottom:1px solid #e4e7eb;padding:4px 6px;text-align:left;white-space:nowrap}
.sg-results th{background:#f5f7fa;position:sticky;top:0}
.sg-results td.fn{white-space:normal;word-break:break-all}
.st{display:inline-block;padding:1px 6px;border-radius:4px;font-weight:600;background:#e4e7eb}
.st-ok{background:#d1fae5;color:#065f46}.st-warn{background:#fef3c7;color:#92400e}
.st-alert{background:#fee2e2;color:#991b1b}.st-invalid{background:#e0e7ff;color:#3730a3}
.st-error{background:#1f2933;color:#fff}
.urg{color:#b91c1c;font-weight:700}
.btn{display:inline-block;padding:2px 8px;border:1px solid #334e68;border-radius:4px;color:#334e68;text-decoration:none;background:#fff;cursor:pointer;font-size:13px}
.btn-primary{background:#334e68;color:#fff}
.sg-backdrop{position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:10}
dialog.sg-dialog{position:fixed;top:12vh;z-index:11;border:none;border-radius:8px;padding:20px;width:min(480px,92vw);box-shadow:0 10px 30px rgba(0,0,0,.3)}
.sg-dialog label{display:block;font-size:14px;margin:10px 0 4px}
.sg-dialog select,.sg-dialog textarea{width:100%;box-sizing:border-box;font:inherit;padding:6px}
.sg-dialog .row{display:flex;gap:8px;justify-content:flex-end;margin-top:14px}
.sg-error{color:#b91c1c;min-height:1.2em;font-size:14px;margin-top:8px}
.sg-hist{font-size:12px;color:#52606d;margin-top:12px;padding-left:18px}
`;

export default async function ResultsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const user = await getSessionUser();
  const access = pageAccess(user, '/results');
  if (!user || access === 'login') redirect('/login');
  if (access !== 'allow') redirect('/login?error=forbidden');

  const sp = await searchParams;
  const canOverride = can(user, 'item.override');
  const rows = await loadRows(user);

  // Override dialog (reviewer only): ?override=<item id>[&error=CODE][&st=STATUS]
  const overrideId = one(sp.override);
  const target = canOverride && ITEM_ID_RE.test(overrideId) ? rows.find((r) => r.id === overrideId) ?? null : null;
  const errorCode = one(sp.error);
  const errorText = target && errorCode ? OVERRIDE_ERRORS[errorCode] ?? OVERRIDE_ERRORS.FAILED : '';
  const history = target ? await loadHistory(target.id) : [];
  const preStatus = (() => {
    const st = one(sp.st);
    if ((OVERRIDE_STATUSES as readonly string[]).includes(st)) return st;
    const cur = target ? displayStatus(target) : '';
    return (OVERRIDE_STATUSES as readonly string[]).includes(cur) ? cur : OVERRIDE_STATUSES[0];
  })();

  const nav = visiblePages(user);

  return (
    <main className="sg-wrap">
      <style dangerouslySetInnerHTML={{ __html: CSS }} />
      <header className="sg-head">
        <picture>
          <source srcSet="/logo.svg" type="image/svg+xml" />
          <img src="/logo.png" alt="SiteGate" width={40} height={40} />
        </picture>
        <h1>SiteGate · ผลการตรวจ</h1>
        <nav className="sg-nav">
          {nav.map((p) => (
            <a key={p} href={p} aria-current={p === '/results' ? 'page' : undefined}>
              {PAGE_LABEL[p] ?? p}
            </a>
          ))}
          <span>
            {user.username} ({user.role}
            {user.unit ? ` · ${user.unit}` : ''})
          </span>
        </nav>
      </header>

      <p className="sg-meta" data-testid="results-count" data-count={rows.length}>
        ทั้งหมด {rows.length} รายการ · ใหม่อยู่บน · เวลาแสดงตาม Asia/Bangkok
        {user.unit ? ` · เฉพาะไซต์ ${user.unit}` : ' · ทุกไซต์'}
      </p>

      <table className="sg-results" data-testid="results-table">
        <thead>
          <tr>
            <th>เวลารับ</th>
            <th>ไฟล์</th>
            <th>ไซต์</th>
            <th>ด่วน</th>
            <th>สถานะ</th>
            <th>สถานะเดิม</th>
            <th>seq</th>
            <th>ครั้งที่ลอง</th>
            <th>upstream</th>
            <th>request id</th>
            {canOverride && <th>แก้ผล</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const status = displayStatus(r);
            const orig = originalStatus(r);
            const seq = displaySeq(r);
            const final = isFinalStatus(r.status);
            return (
              <tr
                key={r.id}
                id={`item-${r.id}`}
                data-testid="result-row"
                data-id={r.id}
                data-item={r.filename}
                data-unit={r.unit ?? ''}
                data-urgent={r.urgent ? 'true' : 'false'}
                data-status={status}
                data-original-status={orig}
                data-seq={seq}
                data-attempts={String(r.attempts ?? 0)}
                data-upstream={r.upstream ?? ''}
                data-request-id={r.request_id ?? ''}
              >
                <td>{r.received}</td>
                <td className="fn">{r.filename}</td>
                <td>{r.unit ?? ''}</td>
                <td>{r.urgent ? <span className="urg">ด่วน</span> : ''}</td>
                <td>
                  <span className={`st ${STATUS_CLASS[status] ?? ''}`}>{status}</span>
                </td>
                <td>{orig && orig !== status ? orig : ''}</td>
                <td>{seq}</td>
                <td>{r.attempts ?? 0}</td>
                <td>{r.upstream ?? ''}</td>
                <td>{r.request_id ?? ''}</td>
                {canOverride && (
                  <td>
                    {final ? (
                      <a
                        className="btn"
                        role="button"
                        data-testid="override-open"
                        href={`/results?override=${r.id}`}
                      >
                        แก้ผล
                      </a>
                    ) : (
                      ''
                    )}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      {rows.length === 0 && <p className="sg-meta">ยังไม่มีรายการ</p>}

      {target && (
        <>
          <a href="/results" className="sg-backdrop" aria-label="ปิด" />
          <dialog open className="sg-dialog" data-testid="override-dialog" aria-labelledby="override-title">
            <h2 id="override-title" style={{ fontSize: 17, margin: 0 }}>
              แก้ผล · {target.filename}
            </h2>
            <p className="sg-meta">
              ไซต์ {target.unit ?? '-'} · สถานะปัจจุบัน {displayStatus(target)}
              {target.original_status ? ` · สถานะเดิมจากโมเดล ${target.original_status}` : ''}
            </p>
            <form action={overrideAction}>
              <input type="hidden" name="item" value={target.id} />
              <label htmlFor="override-status">สถานะใหม่</label>
              <select id="override-status" name="status" data-testid="override-status" defaultValue={preStatus}>
                {OVERRIDE_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
              <label htmlFor="override-reason">เหตุผล (อย่างน้อย {OVERRIDE_REASON_MIN} ตัวอักษร)</label>
              <textarea id="override-reason" name="reason" rows={3} data-testid="override-reason" autoFocus />
              <div className="sg-error" role="alert" data-testid="override-error">
                {errorText}
              </div>
              <div className="row">
                <a href="/results" className="btn">
                  ยกเลิก
                </a>
                <button type="submit" className="btn btn-primary" data-testid="override-submit">
                  บันทึก
                </button>
              </div>
            </form>
            {history.length > 0 && (
              <ol className="sg-hist" data-testid="override-history">
                {history.map((h, i) => (
                  <li key={i}>
                    {h.at} · {h.reviewer} · {h.from_status ?? '-'} → {h.to_status}
                    {h.reason ? ` · ${h.reason}` : ''}
                  </li>
                ))}
              </ol>
            )}
          </dialog>
        </>
      )}
    </main>
  );
}

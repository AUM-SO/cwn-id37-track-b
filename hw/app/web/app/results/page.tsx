/**
 * /results — VoiceOfCustomer · FR-08 · FR-09 · G8 · G12 (DESIGN §7.4 · US-11 · US-12 · US-22 · US-24)
 *
 * - One page with no pagination (≥ 300 rows). Newest first by default.
 *   `?sort=priority` is an extra view: ALERT → WARN → the rest, newest first within each group (US-22).
 * - Each row shows the full customer text (US-24), the model label and conf_pct, and the status.
 *   The text always goes through React text nodes, so it is HTML-escaped. It is never put in
 *   dangerouslySetInnerHTML.
 * - Row attributes: data-testid="result-row" + data-item (position in the batch, from 1) · data-unit ·
 *   data-urgent (true/false) · data-status · data-original-status · data-seq (empty until the
 *   dispatcher picks the item) · data-attempts · data-upstream · data-request-id
 *   (plus data-label · data-conf-pct).
 * - Reviewers get an `override-open` button on each finished row. It opens the override dialog
 *   (`override-status` · `override-reason` · `override-submit` · `override-error`) through
 *   `?override=<item id>` and submits to a Server Action in this file, so the page works without client JS.
 * - Not logged in → /login · a role without `results.view` (admin) → /login?error=forbidden (DESIGN §7.4).
 * - app/layout.tsx renders build-stamp once for every page, so this file does not repeat it.
 */
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { getSessionUser, type SessionUser } from '@/lib/auth';
import { can, decide, pageAccess, unitCondition, visiblePages } from '@/lib/access';
import { checkOverride, isFinalStatus, OVERRIDE_REASON_MIN, OVERRIDE_STATUSES } from '@/lib/rules';
import { query, tx } from '@/lib/db';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const APP_NAME = 'VoiceOfCustomer';

/** U1 = ทีม Facebook · U2 = ทีม LINE */
const UNIT_NAME: Readonly<Record<string, string>> = { U1: 'ทีม Facebook', U2: 'ทีม LINE' };

function unitName(unit: string | null | undefined): string {
  if (!unit) return '-';
  return UNIT_NAME[unit] ? `${UNIT_NAME[unit]} (${unit})` : unit;
}

const LABEL_NAME: Readonly<Record<string, string>> = {
  pos: 'ชม',
  neu: 'เฉย ๆ',
  neg: 'บ่น',
  q: 'คำถาม',
};

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

type SortMode = 'new' | 'priority';

interface ResultRow {
  id: string;
  item: string;
  text: string;
  unit: string | null;
  urgent: boolean;
  state: string;
  status: string;
  original_status: string | null;
  seq: string | null;
  attempts: number;
  upstream: string | null;
  request_id: string | null;
  answer: string | null;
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

/** Value for `data-status`: the final status, or QUEUED/PROCESSING while the item is not finished. */
function displayStatus(r: Pick<ResultRow, 'status' | 'state'>): string {
  if (isFinalStatus(r.status)) return r.status;
  return STATE_LABEL[r.state] ?? r.status;
}

/** The model's status before any override (falls back to the current final status). */
function originalStatus(r: Pick<ResultRow, 'status' | 'original_status'>): string {
  if (r.original_status) return r.original_status;
  return isFinalStatus(r.status) ? r.status : '';
}

/** `data-seq` stays empty until the dispatcher picks the item for the first time. */
function displaySeq(r: Pick<ResultRow, 'seq' | 'state' | 'attempts'>): string {
  if (r.seq === null || r.seq === undefined) return '';
  if (Number(r.seq) < 0) return '';
  if (r.state === 'queued' && Number(r.attempts) === 0) return '';
  return String(r.seq);
}

/** items.answer = JSON `{"label","conf_pct"}` written by the dispatcher (null until answered). */
function parseAnswer(v: string | null): { label: string; conf_pct: number | null } {
  if (!v) return { label: '', conf_pct: null };
  try {
    const a = JSON.parse(v) as { label?: unknown; conf_pct?: unknown };
    const label = typeof a.label === 'string' ? a.label : '';
    const conf = typeof a.conf_pct === 'number' && Number.isFinite(a.conf_pct) ? Math.round(a.conf_pct) : null;
    return { label, conf_pct: conf };
  } catch {
    return { label: '', conf_pct: null };
  }
}

async function loadRows(user: SessionUser, sort: SortMode): Promise<ResultRow[]> {
  const params: unknown[] = [];
  const cond = unitCondition(user, 'u.site_code', params);
  const priority =
    sort === 'priority' ? `CASE i.status WHEN 'ALERT' THEN 0 WHEN 'WARN' THEN 1 ELSE 2 END, ` : '';
  const r = await query<ResultRow>(
    `SELECT i.id::text AS id, i.filename AS item, i.text, u.site_code AS unit, i.urgent, i.state, i.status,
            i.original_status, i.seq::text AS seq, i.attempts, i.upstream, i.request_id, i.answer,
            to_char(i.received_at AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD HH24:MI:SS') AS received
       FROM items i
       JOIN users u ON u.id = i.user_id
      WHERE TRUE${cond}
      ORDER BY ${priority}i.received_at DESC, i.id DESC`,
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
  NOT_FINAL: 'รายการนี้ยังตรวจไม่เสร็จ จึงยังแก้ผลไม่ได้',
  FAILED: 'บันทึกการแก้ผลไม่สำเร็จ กรุณาลองใหม่',
};

const ITEM_ID_RE = /^\d{1,18}$/;

function sortQuery(sort: SortMode, lead: '?' | '&'): string {
  return sort === 'priority' ? `${lead}sort=priority` : '';
}

async function overrideAction(formData: FormData): Promise<void> {
  'use server';
  const user = await getSessionUser();
  if (!user) redirect('/login');

  const itemId = String(formData.get('item') ?? '');
  const newStatus = formData.get('status');
  const reason = formData.get('reason');
  const sort: SortMode = formData.get('sort') === 'priority' ? 'priority' : 'new';
  if (!ITEM_ID_RE.test(itemId)) redirect(`/results${sortQuery(sort, '?')}`);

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
        // Log only the error. The customer text and the reason stay out of the logs (US-23).
        console.error('override failed', e instanceof Error ? e.message : 'unknown error');
        code = 'FAILED';
      }
    }
  }

  revalidatePath('/results');
  if (code) {
    const st = typeof newStatus === 'string' ? `&st=${encodeURIComponent(newStatus)}` : '';
    redirect(`/results?override=${itemId}&error=${code}${st}${sortQuery(sort, '&')}`);
  }
  revalidatePath('/report');
  redirect(`/results${sortQuery(sort, '?')}`);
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
  '/submit': 'ส่งข้อความ',
  '/results': 'ผล',
  '/report': 'รายงาน',
  '/telemetry': 'สถานะระบบ',
};

const CSS = `
.voc-wrap{font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;max-width:1280px;margin:0 auto;padding:16px;color:#1f2933;box-sizing:border-box}
.voc-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;border-bottom:2px solid #16a34a;padding-bottom:8px;margin-bottom:12px}
.voc-head img{width:40px;height:40px}
.voc-head h1{font-size:20px;margin:0}
.voc-nav{margin-left:auto;display:flex;flex-wrap:wrap;gap:8px 12px;font-size:14px;align-items:center}
.voc-nav a{color:#334e68;text-decoration:none}
.voc-nav a[aria-current=page]{font-weight:700;text-decoration:underline}
.voc-nav form{margin:0}
.voc-meta{font-size:13px;color:#52606d;margin:4px 0 10px}
.voc-sort{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 12px;font-size:14px}
.voc-sort a{padding:4px 10px;border:1px solid #cbd2d9;border-radius:999px;color:#334e68;text-decoration:none}
.voc-sort a[aria-current=true]{background:#334e68;color:#fff;border-color:#334e68}
table.voc-results{border-collapse:collapse;width:100%;font-size:13px}
.voc-results th,.voc-results td{border-bottom:1px solid #e4e7eb;padding:6px;text-align:left;vertical-align:top}
.voc-results th{background:#f5f7fa;position:sticky;top:0;white-space:nowrap}
.voc-results td.nw{white-space:nowrap}
.voc-results td.msg{min-width:280px;max-width:520px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px;line-height:1.5}
.voc-results td.tech{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px;color:#52606d;overflow-wrap:anywhere}
.st{display:inline-block;padding:1px 6px;border-radius:4px;font-weight:600;background:#e4e7eb}
.st-ok{background:#d1fae5;color:#065f46}.st-warn{background:#fef3c7;color:#92400e}
.st-alert{background:#fee2e2;color:#991b1b}.st-invalid{background:#e0e7ff;color:#3730a3}
.st-error{background:#1f2933;color:#fff}
.urg{color:#b91c1c;font-weight:700}
.orig{display:block;font-size:12px;color:#52606d;margin-top:2px}
.btn{display:inline-block;padding:4px 10px;border:1px solid #334e68;border-radius:4px;color:#334e68;text-decoration:none;background:#fff;cursor:pointer;font:inherit;font-size:13px}
.btn-primary{background:#334e68;color:#fff}
.voc-backdrop{position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:10}
dialog.voc-dialog{position:fixed;top:8vh;z-index:11;border:none;border-radius:8px;padding:20px;width:min(520px,92vw);max-height:84vh;overflow:auto;box-sizing:border-box;box-shadow:0 10px 30px rgba(0,0,0,.3)}
.voc-dialog label{display:block;font-size:14px;margin:10px 0 4px}
.voc-dialog select,.voc-dialog textarea{width:100%;box-sizing:border-box;font:inherit;padding:6px}
.voc-dialog .quote{white-space:pre-wrap;overflow-wrap:anywhere;background:#f5f7fa;border-left:3px solid #cbd2d9;padding:6px 10px;margin:8px 0;font-size:14px}
.voc-dialog .row{display:flex;gap:8px;justify-content:flex-end;margin-top:14px}
.voc-error{color:#b91c1c;min-height:1.2em;font-size:14px;margin-top:8px}
.voc-hist{font-size:12px;color:#52606d;margin-top:12px;padding-left:18px;overflow-wrap:anywhere}
@media (max-width:760px){
  .voc-wrap{padding:10px}
  .voc-nav{margin-left:0;width:100%}
  table.voc-results,.voc-results tbody,.voc-results tr,.voc-results td{display:block;width:100%;box-sizing:border-box}
  .voc-results thead{display:none}
  .voc-results tr{border:1px solid #e4e7eb;border-radius:8px;margin:0 0 10px;padding:6px 8px}
  .voc-results td{border:none;padding:3px 0;display:flex;gap:8px;max-width:none;min-width:0}
  .voc-results td::before{content:attr(data-th);flex:0 0 92px;color:#52606d;font-size:12px;white-space:nowrap}
  .voc-results td.msg{display:block;font-size:15px;padding:4px 0 6px}
  .voc-results td.msg::before{display:block;margin-bottom:2px}
  .voc-results td.empty{display:none}
}
`;

export default async function ResultsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const user = await getSessionUser();
  const access = pageAccess(user, '/results');
  if (!user || access === 'login') redirect('/login');
  if (access !== 'allow') redirect('/login?error=forbidden');

  const sp = await searchParams;
  const sort: SortMode = one(sp.sort) === 'priority' ? 'priority' : 'new';
  const canOverride = can(user, 'item.override');
  const rows = await loadRows(user, sort);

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
  const back = `/results${sortQuery(sort, '?')}`;

  return (
    <main className="voc-wrap">
      <style dangerouslySetInnerHTML={{ __html: CSS }} />
      <header className="voc-head">
        <img src="/logo.svg" alt={APP_NAME} width={40} height={40} />
        <h1>{APP_NAME} · ผลการจัดกลุ่มข้อความ</h1>
        <nav className="voc-nav">
          {nav.map((p) => (
            <a key={p} href={p} aria-current={p === '/results' ? 'page' : undefined}>
              {PAGE_LABEL[p] ?? p}
            </a>
          ))}
          <span>
            {user.username} ({user.role}
            {user.unit ? ` · ${unitName(user.unit)}` : ''})
          </span>
          <form method="post" action="/api/logout">
            <button className="btn" type="submit">
              ออก
            </button>
          </form>
        </nav>
      </header>

      <p className="voc-meta" data-testid="results-count" data-count={rows.length}>
        ทั้งหมด {rows.length} ข้อความ · {sort === 'priority' ? 'เรียง ALERT → WARN → ที่เหลือ' : 'ใหม่อยู่บน'} ·
        เวลาแสดงตาม Asia/Bangkok
        {user.unit ? ` · เฉพาะ${unitName(user.unit)}` : ' · ทุกทีม'}
      </p>

      <nav className="voc-sort" aria-label="การเรียง">
        <a href="/results" data-testid="sort-new" aria-current={sort === 'new' ? 'true' : undefined}>
          ใหม่อยู่บน
        </a>
        <a
          href="/results?sort=priority"
          data-testid="sort-priority"
          aria-current={sort === 'priority' ? 'true' : undefined}
        >
          ต้องจัดการก่อน (ALERT → WARN)
        </a>
      </nav>

      <table className="voc-results" data-testid="results-table" data-sort={sort}>
        <thead>
          <tr>
            <th>เวลารับ</th>
            <th>ลำดับ</th>
            <th>ข้อความ</th>
            <th>ทีม</th>
            <th>ด่วน</th>
            <th>สถานะ</th>
            <th>label</th>
            <th>conf_pct</th>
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
            const ans = parseAnswer(r.answer);
            const conf = ans.conf_pct === null ? '' : String(ans.conf_pct);
            return (
              <tr
                key={r.id}
                id={`item-${r.id}`}
                data-testid="result-row"
                data-id={r.id}
                data-item={r.item}
                data-unit={r.unit ?? ''}
                data-urgent={r.urgent ? 'true' : 'false'}
                data-status={status}
                data-original-status={orig}
                data-seq={seq}
                data-attempts={String(r.attempts ?? 0)}
                data-upstream={r.upstream ?? ''}
                data-request-id={r.request_id ?? ''}
                data-label={ans.label}
                data-conf-pct={conf}
              >
                <td className="nw" data-th="เวลารับ">
                  {r.received}
                </td>
                <td className="nw" data-th="ลำดับในชุด">
                  {r.item}
                </td>
                <td className="msg" data-th="ข้อความ" data-testid="result-text">
                  {r.text}
                </td>
                <td className="nw" data-th="ทีม">
                  {unitName(r.unit)}
                </td>
                <td className={r.urgent ? 'nw' : 'nw empty'} data-th="ด่วน">
                  {r.urgent ? <span className="urg">ด่วน</span> : ''}
                </td>
                <td data-th="สถานะ">
                  <span>
                    <span className={`st ${STATUS_CLASS[status] ?? ''}`} data-testid="result-status">
                      {status}
                    </span>
                    {orig && orig !== status ? <span className="orig">เดิม {orig}</span> : null}
                  </span>
                </td>
                <td className="nw" data-th="label" data-testid="result-label">
                  {ans.label ? `${ans.label}${LABEL_NAME[ans.label] ? ` · ${LABEL_NAME[ans.label]}` : ''}` : ''}
                </td>
                <td className="nw" data-th="conf_pct" data-testid="result-conf">
                  {conf}
                </td>
                <td className="nw" data-th="seq">
                  {seq}
                </td>
                <td className="nw" data-th="ครั้งที่ลอง">
                  {r.attempts ?? 0}
                </td>
                <td className="tech" data-th="upstream">
                  {r.upstream ?? ''}
                </td>
                <td className="tech" data-th="request id">
                  {r.request_id ?? ''}
                </td>
                {canOverride && (
                  <td className={final ? '' : 'empty'} data-th="แก้ผล">
                    {final ? (
                      <a
                        className="btn"
                        role="button"
                        data-testid="override-open"
                        href={`/results?override=${r.id}${sortQuery(sort, '&')}`}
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
      {rows.length === 0 && <p className="voc-meta">ยังไม่มีข้อความ</p>}

      {target && (
        <>
          <a href={back} className="voc-backdrop" aria-label="ปิด" />
          <dialog open className="voc-dialog" data-testid="override-dialog" aria-labelledby="override-title">
            <h2 id="override-title" style={{ fontSize: 17, margin: 0 }}>
              แก้ผล · ข้อความที่ {target.item}
            </h2>
            <p className="voc-meta">
              {unitName(target.unit)} · สถานะปัจจุบัน {displayStatus(target)}
              {target.original_status ? ` · สถานะเดิมจากโมเดล ${target.original_status}` : ''}
            </p>
            <div className="quote">{target.text}</div>
            <form action={overrideAction}>
              <input type="hidden" name="item" value={target.id} />
              <input type="hidden" name="sort" value={sort} />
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
              <div className="voc-error" role="alert" data-testid="override-error">
                {errorText}
              </div>
              <div className="row">
                <a href={back} className="btn">
                  ยกเลิก
                </a>
                <button type="submit" className="btn btn-primary" data-testid="override-submit">
                  บันทึก
                </button>
              </div>
            </form>
            {history.length > 0 && (
              <ol className="voc-hist" data-testid="override-history">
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

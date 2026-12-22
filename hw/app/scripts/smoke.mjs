#!/usr/bin/env node
// Smoke test VoiceOfCustomer (โหมดจำลอง AI_MODE=mock) — Node ≥ 22 ไม่ต้องติดตั้งแพ็กเกจ
// ข้อมูลทดสอบตาม hw/docs/TEST-DATA.md (ส่วนนำ [[label:conf]] ให้ mock-ai ตอบ)
//
//   node scripts/smoke.mjs              ทุกข้อต้องผ่าน (BUG_MODE=0) · exit 0 เมื่อผ่านครบ
//   node scripts/smoke.mjs --bug-mode   เว็บรันด้วย BUG_MODE=1: exit 0 เมื่อ Test Case ที่ไม่ผ่าน
//                                       ตรงกับชุดที่คาดพอดี (TC-R1-2 · TC-R3-2 · TC-R3-5 · TC-G6-2)
//   --skip-failover                     ข้าม TC-FO-1 (ไม่หยุด mock-ai-1)
// env: BASE_URL (ค่าเริ่มต้น http://127.0.0.1:3430) · TEST_KEY (hw-test-key)
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3430';
const TK = process.env.TEST_KEY || 'hw-test-key';
const TAG = 'hw-37b-01an7l';
const PASS = 'Hw-test-pass';
const BUG_MODE = process.argv.includes('--bug-mode');
const SKIP_FO = process.argv.includes('--skip-failover');
const EXPECTED_BUG_FAILS = ['TC-R1-2', 'TC-R3-2', 'TC-R3-5', 'TC-G6-2'];

let okN = 0;
const failed = [];
const check = (name, cond, extra = '') => {
  if (cond) { okN++; console.log(`PASS ${name}`); } else { failed.push(name); console.log(`FAIL ${name} ${extra}`); }
};
const tcOf = (name) => name.match(/^TC-[A-Z0-9]+-\d+/)?.[0] ?? name;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lines = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('\n');

// ---------------------------------------------------------------- HTTP helpers
async function login(u, p = PASS) {
  const r = await fetch(`${BASE}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: u, password: p }) });
  const c = (r.headers.get('set-cookie') || '').split(';')[0];
  return { status: r.status, cookie: c, body: await r.json().catch(() => ({})) };
}
const get = (path, cookie) => fetch(BASE + path, { headers: cookie ? { cookie } : {}, redirect: 'manual' });
const html = async (path, cookie) => (await get(path, cookie)).text();
async function submit(cookie, text, urgent = false) {
  const r = await fetch(`${BASE}/api/batches`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ text, urgent }),
  });
  const body = await r.json().catch(() => ({}));
  return { status: r.status, retry: r.headers.get('retry-after'), body, ids: (body.items ?? []).map((x) => String(x.id)) };
}
const testApi = (path, body) => fetch(`${BASE}${path}`, { method: 'POST', headers: { 'X-Test-Key': TK, 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
const reset = async () => { const r = await testApi('/api/test/reset'); if (r.status !== 200) throw new Error('reset ' + r.status); };
const pause = async (p) => { const r = await testApi('/api/test/dispatcher', { paused: p }); if (r.status !== 200) throw new Error('dispatcher ' + r.status); };

const attrs = (tag) => { const a = {}; for (const x of tag.matchAll(/data-([a-z-]+)="([^"]*)"/g)) a[x[1]] = x[2]; return a; };
const tagsOf = (h, testid) => [...h.matchAll(new RegExp(`<[a-z]+[^>]*data-testid="${testid}"[^>]*>`, 'g'))].map((m) => attrs(m[0]));
const rowsOf = async (cookie, q = '') => tagsOf(await html('/results' + q, cookie), 'result-row');
const FINAL = ['OK', 'WARN', 'ALERT', 'INVALID', 'ERROR'];
async function waitDone(cookie, ids, ms = 90000) {
  const want = new Set(ids.map(String));
  const t0 = Date.now();
  for (;;) {
    const rows = (await rowsOf(cookie)).filter((r) => want.has(r.id));
    if (rows.length === want.size && rows.every((r) => FINAL.includes(r.status))) return { rows, secs: (Date.now() - t0) / 1000 };
    if (Date.now() - t0 > ms) return { rows, secs: (Date.now() - t0) / 1000, timeout: true };
    await sleep(300);
  }
}
const byId = (rows) => Object.fromEntries(rows.map((r) => [r.id, r]));

// ---------------------------------------------------------------- V1 เปิดระบบ + ล็อกอิน
console.log(`== V1 health + ล็อกอิน 4 บัญชี (${BASE})`);
const h = await fetch(`${BASE}/api/health`);
const hb = await h.text();
check('health 200 {"status":"ok"}', h.status === 200 && JSON.parse(hb).status === 'ok', `${h.status} ${hb}`);
const S = {};
for (const [u, home] of [['staff1', '/submit'], ['staff2', '/submit'], ['reviewer1', '/results'], ['admin1', '/telemetry']]) {
  const r = await login(u);
  S[u] = r.cookie;
  check(`login ${u} → ${home}`, r.status === 200 && !!r.cookie && r.body.home === home, `${r.status} ${JSON.stringify(r.body)}`);
}
check('login รหัสผิด → 401', (await login('staff1', 'wrong-pass')).status === 401);
check('ไม่ล็อกอิน /results → /login', (await get('/results')).headers.get('location')?.startsWith('/login'));
const PAGES = {
  '/login': ['', ['login-username', 'login-password', 'login-submit', 'login-error']],
  '/submit': [S.staff1, ['submit-text', 'submit-urgent', 'submit-send', 'submit-error']],
  '/results': [S.reviewer1, []],
  '/report': [S.reviewer1, ['report-date', 'report-row', 'report-export-csv']],
  '/telemetry': [S.admin1, ['telemetry-pending']],
};
for (const [p, [cookie, ids]] of Object.entries(PAGES)) {
  const t = await html(p, cookie);
  const stamp = t.match(/data-testid="build-stamp"[^>]*>([^<]*(?:<!-- -->[^<]*)*)</)?.[1]?.replace(/<!-- -->/g, '') ?? '';
  check(`${p} มี build-stamp 1 อัน (${TAG} · mock · commit · UTC)`,
    (t.match(/data-testid="build-stamp"/g) || []).length === 1 && stamp.includes(TAG) && / · mock · \S+ · \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/.test(stamp), stamp);
  const miss = ids.filter((id) => !t.includes(`data-testid="${id}"`));
  if (ids.length) check(`${p} มี data-testid ครบ`, miss.length === 0, miss.join(','));
}

// ---------------------------------------------------------------- R1–R4 · G7 · mock
console.log('== R1–R4 ค่าขอบ + G7 + mock (TEST-DATA §1)');
await reset();
const RCASES = [
  ['TC-R1-1', '[[neg:79]] ส่งช้า', 'WARN'], ['TC-R1-2', '[[neg:80]] ส่งช้า', 'ALERT'], ['TC-R1-3', '[[neg:81]] ส่งช้า', 'ALERT'],
  ['TC-R2-1', '[[q:10]] มีสีดำไหม', 'WARN'], ['TC-R2-2', '[[q:99]] มีสีดำไหม', 'WARN'],
  ['TC-R3-1', '[[pos:49]] ใช้ได้', 'WARN'], ['TC-R3-2', '[[pos:50]] ใช้ได้', 'OK'], ['TC-R3-3', '[[pos:51]] ใช้ได้', 'OK'],
  ['TC-R3-4', '[[neu:49]] ใช้ได้', 'WARN'], ['TC-R3-5', '[[neu:50]] ใช้ได้', 'OK'], ['TC-R3-6', '[[neu:51]] ใช้ได้', 'OK'],
  ['TC-R4-1', 'ดี', 'INVALID'], ['TC-R4-2', 'ดีๆ', 'OK'], ['TC-R4-3', 'ดีนะ', 'OK'], ['TC-R4-4', '[[xx:90]] ส่งช้า', 'INVALID'],
  ['TC-PRI-1', '[[neg:95]] แย', 'INVALID'], ['TC-MOCK-1', 'สินค้าถึงแล้ว', 'OK'],
];
let r = await submit(S.staff1, RCASES.map((c) => c[1]).join('\n'));
check(`ส่งชุด ${RCASES.length} ข้อความ → 201`, r.status === 201 && r.ids.length === RCASES.length, JSON.stringify(r.body));
let w = await waitDone(S.staff1, r.ids);
let m = byId(w.rows);
RCASES.forEach(([tc, text, exp], i) => {
  const row = m[r.ids[i]];
  check(`${tc} ${text} → ${exp}`, row?.status === exp && row?.item === String(i + 1), `ได้ ${row?.status} (data-item ${row?.item}, label ${row?.label}, conf ${row?.['conf-pct']})`);
});
check('conf_pct จาก logprobs: [[neg:80]] → data-label=neg data-conf-pct=80', m[r.ids[1]]?.label === 'neg' && m[r.ids[1]]?.['conf-pct'] === '80');
check('ไม่มีส่วนนำ → neu 90', m[r.ids[16]]?.label === 'neu' && m[r.ids[16]]?.['conf-pct'] === '90');
check('data-request-id 32 hex + data-upstream + data-attempts=1', w.rows.every((x) => /^[0-9a-f]{32}$/.test(x['request-id']) && /:800[12]$/.test(x.upstream) && x.attempts === '1'));
const pri = (await rowsOf(S.reviewer1, '?sort=priority')).map((x) => x.status);
const rank = (s) => (s === 'ALERT' ? 0 : s === 'WARN' ? 1 : 2);
check('?sort=priority เรียง ALERT → WARN → ที่เหลือ', pri.length === RCASES.length && pri.every((s, i) => i === 0 || rank(pri[i - 1]) <= rank(s)), pri.join(','));
const newest = await rowsOf(S.reviewer1);
check('/results ใหม่อยู่บน (data-item 17 อยู่แถวแรก)', newest[0]?.item === String(RCASES.length));

// ---------------------------------------------------------------- G1 G2 G3
console.log('== G1 G2 G3 (ปฏิเสธทั้งชุด ไม่บันทึกรายการใด)');
await reset(); await pause(true);
const OKL = (i) => `[[pos:90]] ข้อความทดสอบที่ ${i + 1}`;
const tcStatus = async (tc, label, text, urgent, exp) => {
  const x = await submit(S.staff1, text, urgent);
  check(`${tc} ${label} → ${exp}`, x.status === exp, `${x.status} ${JSON.stringify(x.body).slice(0, 160)}`);
  return x;
};
let expectRows = 0;
const count = async () => (await rowsOf(S.staff1)).length;
await tcStatus('TC-G1-1', '29 บรรทัด', lines(29, OKL), false, 201); expectRows += 29;
await tcStatus('TC-G1-2', '30 บรรทัด', lines(30, OKL), false, 201); expectRows += 30;
await tcStatus('TC-G1-3', '31 บรรทัด', lines(31, OKL), false, 400);
await tcStatus('TC-G1-4', 'กล่องข้อความว่าง', '', false, 400);
check('G1 ชุดที่ถูกปฏิเสธไม่บันทึกรายการ', (await count()) === expectRows);
const K = (n) => 'ก'.repeat(n);
await tcStatus('TC-G2-1', 'ก ×499', K(499), false, 201); expectRows += 1;
await tcStatus('TC-G2-2', 'ก ×500', K(500), false, 201); expectRows += 1;
let x = await tcStatus('TC-G2-3', 'ก ×501 (บรรทัดที่ 2 ของชุด 3 บรรทัด)', [OKL(0), K(501), OKL(2)].join('\n'), false, 400);
check('TC-G2-3 ข้อความบอกบรรทัดที่ผิด', x.body.line === 2 && !!x.body.message, JSON.stringify(x.body));
await tcStatus('TC-G2-4', 'บรรทัดว่างแทรกกลาง', [OKL(0), '', OKL(2)].join('\n'), false, 400);
await tcStatus('TC-G2-5', 'ส่วนนำ + 500 ตัว', `[[neg:90]] ${K(500)}`, false, 201); expectRows += 1;
check('G2 ชุดที่ถูกปฏิเสธไม่บันทึกรายการ', (await count()) === expectRows);
await tcStatus('TC-G3-1', 'ชุดด่วน 4', lines(4, OKL), true, 201); expectRows += 4;
await tcStatus('TC-G3-2', 'ชุดด่วน 5', lines(5, OKL), true, 201); expectRows += 5;
await tcStatus('TC-G3-3', 'ชุดด่วน 6', lines(6, OKL), true, 400);
check('G3 ชุดที่ถูกปฏิเสธไม่บันทึกรายการ', (await count()) === expectRows);
const sub = await html('/submit', S.staff1);
check('/submit มี textarea submit-text (ไม่รับไฟล์)', /<textarea[^>]*data-testid="submit-text"/.test(sub) && !/type="file"/.test(sub));

// ---------------------------------------------------------------- G4
console.log('== G4 ด่วนก่อนปกติ · ด่วนติดกันไม่เกิน 4 ขณะมีปกติรอ');
await reset(); await pause(true);
const n10 = await submit(S.staff1, lines(10, (i) => `[[pos:90]] ปกติ ${i + 1}`));
await sleep(20);
const u5a = await submit(S.staff1, lines(5, (i) => `[[neg:90]] ด่วน ก ${i + 1}`), true);
const u5b = await submit(S.staff1, lines(5, (i) => `[[neg:90]] ด่วน ข ${i + 1}`), true);
const qr = (await rowsOf(S.staff1)).filter((x) => x.status === 'QUEUED');
check('G4 ขณะหยุด dispatcher: 20 รายการ QUEUED และ data-seq ว่าง', qr.length === 20 && qr.every((x) => x.seq === ''));
await pause(false);
w = await waitDone(S.staff1, [...n10.ids, ...u5a.ids, ...u5b.ids]);
const picked = w.rows.filter((x) => x.seq !== '').sort((a, b) => +a.seq - +b.seq);
const ord = picked.map((x) => (x.urgent === 'true' ? 'U' : 'N')).join('');
let maxRun = 0, run = 0;
picked.forEach((p, i) => {
  const normalsWaiting = picked.slice(i + 1).some((q) => q.urgent === 'false');
  if (p.urgent === 'true') { run++; if (normalsWaiting) maxRun = Math.max(maxRun, run); } else run = 0;
});
const thirdN = ord.split('').reduce((acc, c, i) => (c === 'N' && acc.n++ === 2 && acc.at < 0 ? { ...acc, at: i } : acc), { n: 0, at: -1 }).at;
const lastU = ord.lastIndexOf('U');
check('TC-G4-1 ด่วนติดกันไม่เกิน 4 ขณะมีปกติรอ และด่วนทุกรายการถูกหยิบก่อนปกติรายการที่ 3', picked.length === 20 && maxRun <= 4 && lastU < thirdN, `${ord} maxRun=${maxRun}`);
check('G4 ลำดับหยิบ = UUUUNUUUUNUUNNNNNNNN', ord === 'UUUUNUUUUNUUNNNNNNNN', ord);
check('G4 data-seq ต่อเนื่อง 1..20', picked.every((p, i) => +p.seq === i + 1), picked.map((p) => p.seq).join(','));

// ---------------------------------------------------------------- G5
console.log('== G5 ส่งไม่เกิน 3 ครั้ง');
await reset();
r = await submit(S.staff1, ['[[neu:90]] fail2 ลองซ้ำ', '[[neu:90]] poison พัง', '[[neu:90]] ปกติ'].join('\n'));
w = await waitDone(S.staff1, r.ids);
m = byId(w.rows);
check('TC-G5-1 fail2 → OK data-attempts=3', m[r.ids[0]]?.status === 'OK' && m[r.ids[0]]?.attempts === '3', JSON.stringify(m[r.ids[0]]));
check('TC-G5-2 poison → ERROR data-attempts=3', m[r.ids[1]]?.status === 'ERROR' && m[r.ids[1]]?.attempts === '3', JSON.stringify(m[r.ids[1]]));
check('G5 ปกติ → OK data-attempts=1', m[r.ids[2]]?.status === 'OK' && m[r.ids[2]]?.attempts === '1');

// ---------------------------------------------------------------- G6
console.log('== G6 เพดานคิวปกติ 200');
await reset(); await pause(true);
let acc = 0;
for (const n of [30, 30, 30, 30, 30, 20]) { const y = await submit(S.staff1, lines(n, (i) => `ค้างคิว ${acc + i + 1}`)); if (y.status === 201) acc += n; }
check('G6 ค้างปกติ 170 รายการ', acc === 170, String(acc));
x = await submit(S.staff1, lines(29, (i) => `ชุด 29 ที่ ${i + 1}`));
check('TC-G6-1 P + n = 199 → รับ', x.status === 201, `${x.status} ${x.retry ?? ''}`);
x = await submit(S.staff1, 'ชุดที่ทำให้ครบ 200');
check('TC-G6-2 P + n = 200 → รับ', x.status === 201, `${x.status} ${x.retry ?? ''}`);
x = await submit(S.staff1, 'ชุดที่ทำให้เกิน 201');
check('TC-G6-3 P + n = 201 → 429 Retry-After: 60', x.status === 429 && x.retry === '60' && !!x.body.message, `${x.status} ${x.retry} ${x.body.message ?? ''}`);
x = await submit(S.staff1, '[[neg:90]] ด่วนตอนคิวเต็ม', true);
check('TC-G6-4 ชุดด่วน 1 ตอนคิวเต็ม → รับ', x.status === 201, String(x.status));
const tel0 = await html('/telemetry', S.admin1);
const pend = tagsOf(tel0, 'telemetry-pending')[0]?.count;
check('telemetry-pending = จำนวนปกติที่ค้าง', +pend === acc + 29 + (BUG_MODE ? 0 : 1), String(pend));

// ---------------------------------------------------------------- G9 G10 G11 (+ G8)
console.log('== G9 G10 G11 รายงาน');
await reset();
const reportRow = async (unit) => tagsOf(await html('/report', S.reviewer1), 'report-row').find((x) => x.unit === unit);
const runBatch = async (cookie, text) => { const y = await submit(cookie, text); await waitDone(S.reviewer1, y.ids); return y; };
const okLine = (i) => `[[pos:90]] ดีมาก ${i}`, alertLine = (i) => `[[neg:95]] แย่มาก ${i}`;
await runBatch(S.staff1, [0, 1, 2].map(okLine).concat([0, 1].map(alertLine)).join('\n'));
await runBatch(S.staff2, 'ดี\nโอ');
let ru = await reportRow('U1');
check('TC-G9-1 OK 3 + ALERT 2 → 60.0 ไม่แดง', ru?.['ok-rate'] === '60.0' && ru?.alert === 'none', JSON.stringify(ru));
let ru2 = await reportRow('U2');
check('TC-G9-4 INVALID อย่างเดียว → NA', ru2?.['ok-rate'] === 'NA' && ru2?.['n-invalid'] === '2', JSON.stringify(ru2));
await runBatch(S.staff1, [okLine(3), alertLine(2)].join('\n'));
ru = await reportRow('U1');
check('TC-G9-2 OK 4 + ALERT 3 → 57.1 แดง', ru?.['ok-rate'] === '57.1' && ru?.alert === 'red', JSON.stringify(ru));
const g9last = await runBatch(S.staff1, okLine(4));
ru = await reportRow('U1');
check('TC-G9-3 OK 5 + ALERT 3 → 62.5 ไม่แดง', ru?.['ok-rate'] === '62.5' && ru?.alert === 'none', JSON.stringify(ru));
const rpHtml = await html('/report', S.reviewer1);
const csvHref = rpHtml.match(/href="([^"]*)"[^>]*data-testid="report-export-csv"/)?.[1]?.replace(/&amp;/g, '&');
const csvRes = await get(csvHref || '/api/report?format=csv', S.reviewer1);
const csv = (await csvRes.text()).trim().split(/\r?\n/);
const rowsRep = tagsOf(rpHtml, 'report-row');
const today = tagsOf(rpHtml, 'report-date')[0] ?? {};
const dateVal = rpHtml.match(/data-testid="report-date"[^>]*value="([^"]*)"|value="([^"]*)"[^>]*data-testid="report-date"/)?.slice(1).find(Boolean);
check('TC-G11-1 CSV หัวคอลัมน์ date,unit,total,ok,warn,alert,invalid,error,ok_rate', csv[0] === 'date,unit,total,ok,warn,alert,invalid,error,ok_rate', csv[0]);
const csvMatch = rowsRep.length >= 2 && rowsRep.every((rr) => csv.includes(`${dateVal},${rr.unit},${rr.total},${rr['n-ok']},${rr['n-warn']},${rr['n-alert']},${rr['n-invalid']},${rr['n-error']},${rr['ok-rate']}`));
check('TC-G11-1 ตัวเลขใน CSV ตรงกับ report-row', csvMatch && /text\/csv/.test(csvRes.headers.get('content-type') ?? ''), `${dateVal} ${JSON.stringify(today)}\n${csv.join('\n')}`);

console.log('== G8 แก้ผล (ผู้ตรวจทาน · เหตุผล ≥ 10 ตัวอักษร)');
const target = g9last.ids[0]; // OK
const doOverride = async (reason, st) => {
  const page = await html(`/results?override=${target}`, S.reviewer1);
  const aid = page.match(/name="(\$ACTION_ID_[^"]+)"/)?.[1];
  const fd = new FormData();
  if (aid) fd.set(aid, '');
  fd.set('item', target); fd.set('status', st); fd.set('reason', reason); fd.set('sort', 'new');
  const rr = await fetch(`${BASE}/results?override=${target}`, { method: 'POST', headers: { cookie: S.reviewer1 }, body: fd, redirect: 'manual' });
  const loc = rr.headers.get('location') ?? rr.headers.get('x-action-redirect') ?? '';
  return { aid: !!aid, status: rr.status, loc };
};
const cur = async () => (await rowsOf(S.reviewer1)).find((y) => y.id === target);
let o = await doOverride('sarcasm 1', 'WARN');
const errPage = await html(`/results?override=${target}&error=REASON_TOO_SHORT`, S.reviewer1);
check('TC-G8-1 เหตุผล 9 ตัว (sarcasm 1) → ปฏิเสธ', (await cur())?.status === 'OK' && o.aid && /REASON_TOO_SHORT/.test(o.loc), JSON.stringify(o));
check('G8 override-error แสดงข้อความ', /data-testid="override-error"[^>]*>[^<]+</.test(errPage));
o = await doOverride('  sarcasm 1  ', 'WARN');
check('TC-G8-4 "  sarcasm 1  " (ตัดหัวท้าย = 9) → ปฏิเสธ', (await cur())?.status === 'OK', JSON.stringify(o));
o = await doOverride('sarcasm 12', 'WARN');
let c2 = await cur();
check('TC-G8-2 เหตุผล 10 ตัว (sarcasm 12) → รับ · data-original-status คงเดิม', c2?.status === 'WARN' && c2?.['original-status'] === 'OK', JSON.stringify(c2));
o = await doOverride('sarcasm 123', 'ALERT');
c2 = await cur();
check('TC-G8-3 เหตุผล 11 ตัว (sarcasm 123) → รับ', c2?.status === 'ALERT' && c2?.['original-status'] === 'OK', JSON.stringify(c2));
const hist = await html(`/results?override=${target}`, S.reviewer1);
check('G8 เก็บประวัติการแก้ (2 รายการ)', (hist.match(/<li>/g) || []).length >= 2 && /reviewer1/.test(hist));
ru = await reportRow('U1');
check('G9 ใช้สถานะหลังแก้ (OK 4 + ALERT 4 → 50.0 แดง)', ru?.['ok-rate'] === '50.0' && ru?.alert === 'red', JSON.stringify(ru));
check('G8 staff ไม่เห็นปุ่ม override-open', !/data-testid="override-open"/.test(await html('/results', S.staff1)));
const fdS = new FormData(); fdS.set('item', target); fdS.set('status', 'OK'); fdS.set('reason', 'staff พยายามแก้ผล');
const aidS = hist.match(/name="(\$ACTION_ID_[^"]+)"/)?.[1]; if (aidS) fdS.set(aidS, '');
await fetch(`${BASE}/results?override=${target}`, { method: 'POST', headers: { cookie: S.staff1 }, body: fdS, redirect: 'manual' });
check('G8 staff ส่ง override ตรง ๆ → ไม่เปลี่ยน', (await cur())?.status === 'ALERT');

// ---------------------------------------------------------------- G12
console.log('== G12 สิทธิ์');
const rs2 = await rowsOf(S.staff2), rs1 = await rowsOf(S.staff1), rrv = await rowsOf(S.reviewer1);
check('TC-G12-1 staff2 เปิด /results ไม่เห็น U1', rs2.length > 0 && rs2.every((y) => y.unit === 'U2'), rs2.map((y) => y.unit).join(','));
check('G12 staff1 เห็นเฉพาะ U1 · reviewer เห็นทุกหน่วย', rs1.every((y) => y.unit === 'U1') && rrv.length === rs1.length + rs2.length);
const adm = await submit(S.admin1, 'admin ส่งงาน');
check('TC-G12-2 admin1 ส่งงาน → ถูกปฏิเสธ 403', adm.status === 403, String(adm.status));
const t3 = await get('/telemetry', S.staff1);
check('TC-G12-3 staff1 เปิด /telemetry → /login หรือ 403', t3.status === 403 || (t3.status >= 300 && t3.status < 400 && (t3.headers.get('location') ?? '').includes('/login')), `${t3.status} ${t3.headers.get('location')}`);
check('G12 reviewer ส่งงาน → 403', (await submit(S.reviewer1, 'reviewer ส่งงาน')).status === 403);
check('G12 ไม่ล็อกอิน POST /api/batches → 401', (await submit('', 'ไม่ล็อกอิน')).status === 401);
check('G12 staff เปิด /report ไม่ได้', (await get('/report', S.staff1)).status >= 300);
check('G12 staff /api/report → 403', (await get('/api/report?format=csv', S.staff1)).status === 403);
check('G12 admin เปิด /results ไม่ได้', (await get('/results', S.admin1)).status >= 300);
check('G12 reviewer เปิด /telemetry ไม่ได้', (await get('/telemetry', S.reviewer1)).status >= 300);
check('test API ไม่มี X-Test-Key → 403', (await fetch(`${BASE}/api/test/reset`, { method: 'POST' })).status === 403);

// ---------------------------------------------------------------- LB (V15) + 30 รายการ ≤ 60 วินาที
console.log('== TC-LB-1 30 ข้อความ · upstream 2 ตัว');
await reset();
r = await submit(S.staff1, lines(30, (i) => `[[pos:${60 + i}]] กระจายโหลด ${i + 1}`));
w = await waitDone(S.staff1, r.ids, 120000);
check(`NFR-08 30 ข้อความได้สถานะสุดท้ายใน ≤ 60 วินาที (${w.secs.toFixed(1)} s)`, !w.timeout && w.secs <= 60);
const tel = await html('/telemetry', S.admin1);
const ups = tagsOf(tel, 'upstream-row');
check('TC-LB-1 upstream-row 2 แถว data-count > 0 ทั้งคู่', ups.length === 2 && ups.every((u) => +u.count > 0), JSON.stringify(ups));
check('telemetry-pending = 0 และไม่แสดงข้อความลูกค้า', tagsOf(tel, 'telemetry-pending')[0]?.count === '0' && !tel.includes('กระจายโหลด'));

// ---------------------------------------------------------------- FO (V16)
if (!SKIP_FO) {
  console.log('== TC-FO-1 หยุด mock-ai-1 แล้วงานยังจบ');
  await reset();
  execSync('docker compose stop mock-ai-1', { cwd: APP_DIR, stdio: 'inherit' });
  try {
    await sleep(10000);
    r = await submit(S.staff1, lines(20, (i) => `[[neu:80]] ระหว่าง upstream ล่ม ${i + 1}`));
    w = await waitDone(S.staff1, r.ids, 120000);
    check(`TC-FO-1 20 ข้อความไม่เป็น ERROR (${w.secs.toFixed(1)} s)`, !w.timeout && w.rows.length === 20 && w.rows.every((y) => y.status === 'OK'), w.rows.map((y) => y.status).join(','));
    const ft = tagsOf(await html('/telemetry', S.admin1), 'upstream-row');
    console.log('   upstream-row หลังหยุด mock-ai-1: ' + ft.map((u) => `${u.upstream}=${u.state}/${u.count}`).join(' · '));
    check('TC-FO-1 ทุกรายการตอบจาก :8001', w.rows.every((y) => /:8001$/.test(y.upstream)), w.rows.map((y) => y.upstream).join(','));
  } finally {
    execSync('docker compose start mock-ai-1', { cwd: APP_DIR, stdio: 'inherit' });
  }
}
await reset();

// ---------------------------------------------------------------- NGINX log
console.log('== logs/nginx_access.log ตรง log_format hw');
const log = readFileSync(new URL('../logs/nginx_access.log', import.meta.url), 'utf8').trim().split('\n').filter(Boolean);
const reLog = /^[0-9a-f]{32}\|\d+\.\d{3}\|[^|]*\|[^|]*\|\d+\.\d{3}\|\d{3}\|[A-Z]+\|\/[^|]*\|hw-37b-01an7l$/;
const bad = log.filter((l) => !reLog.test(l));
const posts = log.filter((l) => l.split('|')[6] === 'POST');
check(`log ทุกบรรทัด 9 ฟิลด์ตาม log_format hw (${log.length} บรรทัด)`, log.length > 0 && bad.length === 0, bad.slice(0, 2).join(' // '));
check('log POST ใช้ /v1/chat/completions และ upstream พอร์ต 8001/8002', posts.length > 0 && posts.every((l) => l.split('|')[7] === '/v1/chat/completions' && /:800[12]/.test(l.split('|')[2])));
const lastIds = new Set(log.map((l) => l.split('|')[0]));
check('data-request-id ของเว็บพบใน nginx_access.log', w.rows.every((y) => lastIds.has(y['request-id'])));
check('log ไม่มีข้อความลูกค้า', !log.some((l) => /ระหว่าง upstream|กระจายโหลด|ส่งช้า/.test(l)));

// ---------------------------------------------------------------- สรุป
const failTc = [...new Set(failed.map(tcOf))];
console.log(`\nสรุป: ผ่าน ${okN} · ไม่ผ่าน ${failed.length}`);
if (failed.length) console.log('ไม่ผ่าน: ' + failed.join(' | '));
if (BUG_MODE) {
  const same = failTc.length === EXPECTED_BUG_FAILS.length && EXPECTED_BUG_FAILS.every((t) => failTc.includes(t));
  console.log(`BUG_MODE=1: Test Case ที่ไม่ผ่าน = ${failTc.join(', ') || '-'} · คาด ${EXPECTED_BUG_FAILS.join(', ')} → ${same ? 'ตรง' : 'ไม่ตรง'}`);
  process.exit(same ? 0 : 1);
}
process.exit(failed.length ? 1 : 0);

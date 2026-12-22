#!/usr/bin/env node
// Smoke test SiteGate (โหมดจำลอง) — ใช้ Node ≥ 22 ไม่ต้องติดตั้งแพ็กเกจ
//   node scripts/smoke.mjs            (เว็บที่ http://127.0.0.1:3430, docker compose รันอยู่)
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3430';
const TK = process.env.TEST_KEY || 'hw-test-key';
const PASS = 'Hw-test-pass';
let okN = 0, failN = 0;
const check = (name, cond, extra = '') => {
  if (cond) { okN++; console.log(`PASS ${name}`); } else { failN++; console.log(`FAIL ${name} ${extra}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PNG = (n = 0) => { const b = Buffer.alloc(Math.max(n, 16)); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b); return b; };

async function login(u, p = PASS) {
  const r = await fetch(`${BASE}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: u, password: p }) });
  const c = (r.headers.get('set-cookie') || '').split(';')[0];
  return { status: r.status, cookie: c, body: await r.json().catch(() => ({})) };
}
const get = (path, cookie) => fetch(BASE + path, { headers: cookie ? { cookie } : {}, redirect: 'manual' });
async function submit(cookie, names, { urgent = false, size = 0, bytes } = {}) {
  const fd = new FormData();
  for (const n of names) fd.append('files', new Blob([bytes ?? PNG(size)], { type: 'image/png' }), n);
  if (urgent) fd.set('urgent', '1');
  const r = await fetch(`${BASE}/api/batches`, { method: 'POST', headers: { cookie }, body: fd });
  return { status: r.status, retry: r.headers.get('retry-after'), body: await r.json().catch(() => ({})) };
}
const test = (path, body) => fetch(`${BASE}${path}`, { method: 'POST', headers: { 'X-Test-Key': TK, 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
const reset = async () => { const r = await test('/api/test/reset'); if (r.status !== 200) throw new Error('reset ' + r.status); };
const pause = (p) => test('/api/test/dispatcher', { paused: p });

function parseRows(html) {
  const rows = [];
  for (const m of html.matchAll(/<tr[^>]*data-testid="result-row"[^>]*>/g)) {
    const a = {};
    for (const x of m[0].matchAll(/data-([a-z-]+)="([^"]*)"/g)) a[x[1]] = x[2];
    rows.push(a);
  }
  return rows;
}
async function rowsOf(cookie) { return parseRows(await (await get('/results', cookie)).text()); }
const FINAL = ['OK', 'WARN', 'ALERT', 'INVALID', 'ERROR'];
async function waitDone(cookie, n, ms = 90000) {
  const t0 = Date.now();
  for (;;) {
    const rows = await rowsOf(cookie);
    if (rows.length >= n && rows.every((r) => FINAL.includes(r.status))) return { rows, secs: (Date.now() - t0) / 1000 };
    if (Date.now() - t0 > ms) return { rows, secs: (Date.now() - t0) / 1000, timeout: true };
    await sleep(500);
  }
}
const byName = (rows) => Object.fromEntries(rows.map((r) => [r.item, r]));

// ---------------------------------------------------------------- V1
console.log('== V1 health + ล็อกอิน 4 บัญชี');
const h = await fetch(`${BASE}/api/health`);
check('health 200 {"status":"ok"}', h.status === 200 && (await h.json()).status === 'ok');
const S = {};
for (const [u, home] of [['staff1', '/submit'], ['staff2', '/submit'], ['reviewer1', '/results'], ['admin1', '/telemetry']]) {
  const r = await login(u);
  S[u] = r.cookie;
  check(`login ${u}`, r.status === 200 && !!r.cookie && r.body.home === home, JSON.stringify(r.body));
}
check('login รหัสผิด → 401', (await login('staff1', 'wrong')).status === 401);
check('ไม่ล็อกอิน /results → redirect /login', (await get('/results')).headers.get('location')?.startsWith('/login'));
for (const p of ['/login', '/submit', '/results', '/report', '/telemetry']) {
  const cookie = p === '/login' ? '' : { '/submit': S.staff1, '/results': S.reviewer1, '/report': S.reviewer1, '/telemetry': S.admin1 }[p];
  const t = await (await get(p, cookie)).text();
  check(`${p} มี build-stamp 1 อัน`, (t.match(/data-testid="build-stamp"/g) || []).length === 1);
}

// ---------------------------------------------------------------- R1–R4 / G7
console.log('== R1–R4 ค่าขอบ + G7');
await reset();
const R = {
  // [ชื่อไฟล์, สถานะที่คาด]
  'p3_nh0_nm0_nv0.png': 'OK', 'p3_nh1_nm0_nv0.png': 'ALERT',                       // R1
  'p5_nh0_nm1_nv0.png': 'WARN', 'p5_nh0_nm2_nv0.png': 'ALERT',                     // R2
  'p4_nh0_nm0_nv2.png': 'WARN', 'p4_nh0_nm0_nv3.png': 'ALERT', 'p4_nh0_nm0_nv1.png': 'WARN', // R3 (50% = WARN, >50% = ALERT)
  'p0_nh0_nm0_nv0.png': 'INVALID', 'p1_nh0_nm0_nv0.png': 'OK', 'p15_nh0_nm0_nv0.png': 'OK', 'p16_nh0_nm0_nv0.png': 'INVALID', // R4
  'p16_nh1_nm0_nv0.png': 'INVALID', 'p5_nh0_nm1_nv3.png': 'ALERT', 'p6_nh0_nm1_nv0_a.png': 'WARN', 'p6_nh1_nm1_nv0_b.png': 'ALERT', // G7
  'other_name.png': 'OK',
};
let r = await submit(S.staff1, Object.keys(R));
check('ส่งชุด R1–R4 → 201', r.status === 201, JSON.stringify(r.body));
let w = await waitDone(S.staff1, Object.keys(R).length);
const m = byName(w.rows);
for (const [n, exp] of Object.entries(R)) check(`สถานะ ${n} = ${exp}`, m[n]?.status === exp, `ได้ ${m[n]?.status}`);
const ru = await (await get('/api/report?format=csv', S.reviewer1)).text();
console.log('CSV:\n' + ru);
// G9: U1 ok=7? คำนวณจาก R
const cnt = { OK: 0, WARN: 0, ALERT: 0, INVALID: 0 };
for (const e of Object.values(R)) cnt[e]++;
const rate = (Math.floor((cnt.OK / (cnt.OK + cnt.WARN + cnt.ALERT)) * 1000 + 0.5) / 10).toFixed(1);
check('G11 หัว CSV', ru.split('\n')[0] === 'date,unit,total,ok,warn,alert,invalid,error,ok_rate');
check('G9 แถว U1 ตรงกับค่าคาด', ru.split('\n').some((l) => l.split(',')[1] === 'U1' && l.endsWith(`${Object.keys(R).length},${cnt.OK},${cnt.WARN},${cnt.ALERT},${cnt.INVALID},0,${rate}`)), `คาด ok_rate ${rate}`);
check('G9 U2 ไม่มีงาน → NA', ru.split('\n').some((l) => /^\d{4}-\d\d-\d\d,U2,0,0,0,0,0,0,NA$/.test(l)));
const rp = await (await get('/report', S.reviewer1)).text();
check('G10 U1 data-alert=red (OK < 90%)', /data-testid="report-row"[^>]*data-unit="U1"[^>]*data-alert="red"/.test(rp));
check('G10 U2 data-alert=none', /data-testid="report-row"[^>]*data-unit="U2"[^>]*data-alert="none"/.test(rp));

// ---------------------------------------------------------------- G1 G2 G3
console.log('== G1 G2 G3');
await reset();
check('G1: 0 ไฟล์ → 400', (await submit(S.staff1, [])).status === 400);
check('G1: 31 ไฟล์ → 400', (await submit(S.staff1, Array.from({ length: 31 }, (_, i) => `g1_${i}.png`))).status === 400);
check('G1/V8: ไม่มีรายการถูกบันทึกหลังปฏิเสธ', (await rowsOf(S.staff1)).length === 0);
await pause(true);
check('G1: 30 ไฟล์ → 201', (await submit(S.staff1, Array.from({ length: 30 }, (_, i) => `g1b_${i}.png`))).status === 201);
check('G2: .txt → 400', (await submit(S.staff1, ['a.txt'])).status === 400);
check('G2: นามสกุล .png แต่ไบต์ไม่ใช่ภาพ → 400', (await submit(S.staff1, ['fake.png'], { bytes: Buffer.from('hello world, not an image') })).status === 400);
check('G2: 5,242,880 ไบต์ → 201', (await submit(S.staff1, ['big_ok.png'], { size: 5242880 })).status === 201);
check('G2: 5,242,881 ไบต์ → 400', (await submit(S.staff1, ['big_bad.png'], { size: 5242881 })).status === 400);
check('G3: ด่วน 6 → 400', (await submit(S.staff1, Array.from({ length: 6 }, (_, i) => `u6_${i}.png`), { urgent: true })).status === 400);
check('G3: ด่วน 5 → 201', (await submit(S.staff1, Array.from({ length: 5 }, (_, i) => `u5_${i}.png`), { urgent: true })).status === 201);
check('G2: ไม่บันทึกรายการของชุดที่ถูกปฏิเสธ', (await rowsOf(S.staff1)).length === 30 + 1 + 5);

// ---------------------------------------------------------------- G4
console.log('== G4 ด่วน:ปกติ 4:1 + seq');
await reset(); await pause(true);
await submit(S.staff1, Array.from({ length: 10 }, (_, i) => `n${String(i).padStart(2, '0')}.png`));
await sleep(50);
await submit(S.staff1, Array.from({ length: 5 }, (_, i) => `u${i}.png`), { urgent: true });
await submit(S.staff1, ['u5.png'], { urgent: true });
await pause(false);
w = await waitDone(S.staff1, 16);
const ord = w.rows.filter((x) => x.seq !== '').sort((a, b) => a.seq - b.seq).map((x) => (x.urgent === 'true' ? 'U' : 'N')).join('');
check('G4 ลำดับหยิบ = UUUUNUUNNNNNNNNN', ord === 'UUUUNUUNNNNNNNNN', ord);
const seqs = w.rows.map((x) => +x.seq).sort((a, b) => a - b);
check('G4 seq เรียงต่อเนื่อง 1..16', seqs.every((s, i) => s === i + 1), seqs.join(','));
// ---------------------------------------------------------------- G5
console.log('== G5 ลองซ้ำ 3 ครั้ง');
await reset();
await submit(S.staff1, ['fail2_x.png', 'poison_x.png', 'p3_nh0_nm0_nv0_ok.png']);
w = await waitDone(S.staff1, 3);
const g5 = byName(w.rows);
check('G5 fail2 → OK, attempts=3', g5['fail2_x.png']?.status === 'OK' && g5['fail2_x.png']?.attempts === '3', JSON.stringify(g5['fail2_x.png']));
check('G5 poison → ERROR, attempts=3', g5['poison_x.png']?.status === 'ERROR' && g5['poison_x.png']?.attempts === '3', JSON.stringify(g5['poison_x.png']));
check('G5 ปกติ attempts=1', g5['p3_nh0_nm0_nv0_ok.png']?.attempts === '1');
// ---------------------------------------------------------------- G6
console.log('== G6 คิวเต็ม 200');
await reset(); await pause(true);
let acc = 0;
for (let i = 0; i < 7; i++) { const n = i < 6 ? 30 : 20; const x = await submit(S.staff1, Array.from({ length: n }, (_, k) => `q${i}_${k}.png`)); if (x.status === 201) acc += n; }
check('G6 รับ 200 รายการแรก', acc === 200, String(acc));
r = await submit(S.staff1, ['q_over.png']);
check('G6 รายการที่ 201 → 429 + Retry-After 60', r.status === 429 && r.retry === '60', `${r.status} ${r.retry}`);
r = await submit(S.staff1, ['u_ok.png'], { urgent: true });
check('G6 ชุดด่วนข้ามเพดาน → 201', r.status === 201);
await reset();

// ---------------------------------------------------------------- 30 รายการ + upstream 2 ตัว (V15) + G8 + G12
console.log('== 30 รายการ ≤ 60 วินาที + upstream 2 ตัว');
await reset();
r = await submit(S.staff1, Array.from({ length: 30 }, (_, i) => `p${(i % 6) + 1}_nh0_nm0_nv0_s${i}.png`));
w = await waitDone(S.staff1, 30, 120000);
check(`30 รายการเสร็จใน ≤ 60 วินาที (${w.secs.toFixed(1)}s)`, !w.timeout && w.secs <= 60);
const tel = await (await get('/telemetry', S.admin1)).text();
const ups = [...tel.matchAll(/data-testid="upstream-row"[^>]*>/g)].map((x) => x[0]);
check('V15 upstream-row ≥ 2 และ data-count > 0 ทุกตัว', ups.length >= 2 && ups.every((u) => +(u.match(/data-count="(\d+)"/)?.[1] ?? 0) > 0), ups.join(' '));
check('telemetry-pending = 0', /data-testid="telemetry-pending"[^>]*data-count="0"/.test(tel));

console.log('== G8 แก้ผล');
const target = w.rows[0];
const ov = (reason, st = 'ALERT') => async () => {
  const html = await (await get(`/results?override=${target['id']}`, S.reviewer1)).text();
  const aid = html.match(/name="(\$ACTION_ID_[^"]+)"/)?.[1];
  const fd = new FormData();
  if (aid) fd.set(aid, '');
  fd.set('item', target.id); fd.set('status', st); fd.set('reason', reason);
  const rr = await fetch(`${BASE}/results?override=${target.id}`, { method: 'POST', headers: { cookie: S.reviewer1 }, body: fd, redirect: 'manual' });
  return { aid: !!aid, st: rr.status };
};
const cur = async () => (await rowsOf(S.reviewer1)).find((x) => x.id === target.id);
const o9 = await ov('123456789')();
check('G8 เหตุผล 9 ตัว → ไม่เปลี่ยน', (await cur()).status === target.status, JSON.stringify(o9));
await ov('1234567890')();
let c2 = await cur();
check('G8 เหตุผล 10 ตัว → รับ, original-status คงเดิม', c2.status === 'ALERT' && c2['original-status'] === target['original-status'], JSON.stringify(c2));
await ov('เหตุผลที่ยาวกว่าสิบตัวอักษร', 'WARN')();
check('G8 เหตุผล 11+ ตัว → รับ', (await cur()).status === 'WARN');
const stDeny = await fetch(`${BASE}/results?override=${target.id}`, { headers: { cookie: S.staff1 }, redirect: 'manual' });
check('G8 staff ไม่เห็นปุ่มแก้ผล', !/data-testid="override-open"/.test(await stDeny.text()));

console.log('== G12 สิทธิ์');
const mk = async (c) => (await rowsOf(c));
await submit(S.staff2, ['p3_nh0_nm0_nv0_u2.png']);
await waitDone(S.reviewer1, 31);
const r1 = await mk(S.staff1), r2 = await mk(S.staff2), rr = await mk(S.reviewer1);
check('G12 staff1 เห็นเฉพาะ U1', r1.length === 30 && r1.every((x) => x.unit === 'U1'));
check('G12 staff2 เห็นเฉพาะ U2', r2.length === 1 && r2.every((x) => x.unit === 'U2'));
check('G12 reviewer เห็นทุกหน่วย', rr.length === 31);
check('G12 staff เปิด /report ไม่ได้', (await get('/report', S.staff1)).status >= 300);
check('G12 staff เรียก /api/report → 403', (await get('/api/report?format=csv', S.staff1)).status === 403);
check('G12 admin ส่งงานไม่ได้ → 403', (await submit(S.admin1, ['a.png'])).status === 403);
check('G12 reviewer ส่งงานไม่ได้ → 403', (await submit(S.reviewer1, ['a.png'])).status === 403);
check('G12 ไม่ล็อกอิน POST /api/batches → 401', (await submit('', ['a.png'])).status === 401);
check('G12 reviewer เปิด /telemetry ไม่ได้', (await get('/telemetry', S.reviewer1)).status >= 300);
check('G12 admin เปิด /results ไม่ได้', (await get('/results', S.admin1)).status >= 300);
check('test API ไม่มี key → 403', (await fetch(`${BASE}/api/test/reset`, { method: 'POST' })).status === 403);

// ---------------------------------------------------------------- V16
console.log('== V16 หยุด mock-ai-1 แล้วงานยังจบ');
await reset();
execSync('docker compose stop mock-ai-1', { stdio: 'inherit' });
try {
  await submit(S.staff1, Array.from({ length: 12 }, (_, i) => `p4_nh0_nm0_nv0_f${i}.png`));
  w = await waitDone(S.staff1, 12, 90000);
  check(`V16 งานจบครบโดยไม่เป็น ERROR (${w.secs.toFixed(1)}s)`, !w.timeout && w.rows.every((x) => x.status === 'OK'), w.rows.map((x) => x.status).join(','));
  const t2 = await (await get('/telemetry', S.admin1)).text();
  console.log([...t2.matchAll(/data-testid="upstream-row"[^>]*>/g)].map((x) => x[0]).join('\n'));
} finally {
  execSync('docker compose start mock-ai-1', { stdio: 'inherit' });
}
await reset();

// ---------------------------------------------------------------- log
console.log('== NGINX log_format hw');
const log = readFileSync(new URL('../logs/nginx_access.log', import.meta.url), 'utf8').trim().split('\n');
const re = /^[0-9a-f]{32}\|\d+\.\d{3}\|[^|]*\|[^|]*\|\d+\.\d{3}\|\d{3}\|POST\|\/v1\/detect\|hw-37a-qc99yz$/;
const bad = log.filter((l) => !re.test(l) && !/\|GET\|\/lb\/health\|/.test(l));
check(`log ทุกบรรทัดตรง log_format hw (${log.length} บรรทัด)`, log.length > 0 && bad.length === 0, bad.slice(0, 2).join(' // '));

console.log(`\nสรุป: ผ่าน ${okN} · ไม่ผ่าน ${failN}`);
process.exit(failN ? 1 : 0);

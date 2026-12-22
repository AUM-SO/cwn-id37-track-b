#!/usr/bin/env node
// Exploratory probes for hw/test/CHARTERS.md (mock mode). Prints EXPECTED before FOUND.
//   node hw/test/explore/probes.mjs > hw/test/explore/probes-output.txt
import { execFileSync } from 'node:child_process';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3430';
const P = process.env.PROJECT || 'voc37b';
const TK = { 'X-Test-Key': 'hw-test-key', 'content-type': 'application/json' };
const FINAL = ['OK', 'WARN', 'ALERT', 'INVALID', 'ERROR'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (...a) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const post = (p, body) => fetch(BASE + p, { method: 'POST', headers: TK, body: JSON.stringify(body ?? {}) });
const login = async (u) => {
  const r = await fetch(`${BASE}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: u, password: 'Hw-test-pass' }) });
  return (r.headers.get('set-cookie') || '').split(';')[0];
};
const submit = async (cookie, text, urgent = false) => {
  const r = await fetch(`${BASE}/api/batches`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ text, urgent }) });
  return { status: r.status, msg: (await r.json().catch(() => ({}))).message ?? '' };
};
const page = async (cookie, p) => (await fetch(BASE + p, { headers: { cookie } })).text();
const rows = async (cookie) => [...(await page(cookie, '/results')).matchAll(/<tr[^>]*data-testid="result-row"[^>]*>/g)]
  .map((m) => Object.fromEntries([...m[0].matchAll(/data-([a-z-]+)="([^"]*)"/g)].map((x) => [x[1], x[2]])));
const settle = async (cookie, n) => {
  for (let i = 0; i < 120; i++) { const r = await rows(cookie); if (r.length >= n && r.every((x) => FINAL.includes(x.status))) return r; await sleep(500); }
  return rows(cookie);
};
const say = (ch, exp, found) => console.log(`${ch} | EXPECTED: ${exp} | FOUND: ${found}`);
const fresh = async () => { await post('/api/test/reset'); };

const s1 = await login('staff1'), rv = await login('reviewer1'), ad = await login('admin1');

// CH-1 paste shapes
let r;
for (const [k, label, text, exp] of [
  ['1a', 'ขึ้นบรรทัดใหม่ท้ายสุด 1 ครั้ง', 'ใช้ดีมาก\n', '201 เป็น 1 รายการ'],
  ['1b', 'CRLF จาก Windows', 'ใช้ดีมาก\r\nส่งไวมาก', '201 เป็น 2 รายการ'],
  ['1c', 'บรรทัดที่มีแต่ช่องว่าง', 'ใช้ดีมาก\n   \nส่งไวมาก', '400 บอกเลขบรรทัด'],
  ['1d', 'emoji 500 ตัว (code point นอก BMP)', '😀'.repeat(500), '201 (นับ code point ไม่ใช่ UTF-16)'],
  ['1e', 'emoji 501 ตัว', '😀'.repeat(501), '400'],
  ['1f', 'ชุดด่วน 6 ข้อความ', Array(6).fill('ด่วนมาก').join('\n'), '400 พร้อมข้อความ'],
]) {
  await fresh(); r = await submit(s1, text, k === '1f');
  say(`CH-${k} ${label}`, exp, `HTTP ${r.status} · ${(await rows(s1)).length} แถว ${r.msg && `"${r.msg}"`}`);
}

// CH-2 mock prefix and confidence edges
await fresh();
const probes = ['[[neg:0]] ส่งช้ามาก', '[[neg:100]] ส่งช้ามาก', '[[NEG:85]] ส่งช้ามาก', '[[pos:0]] ใช้ดีมาก', '[[neg:85]]ส่งช้ามาก', '55'];
await submit(s1, probes.join('\n'));
let rs = await settle(s1, probes.length);
const st = (i) => rs.find((x) => x.item === String(i + 1))?.status;
say('CH-2a neg 0 · neg 100', 'WARN · ALERT', `${st(0)} · ${st(1)}`);
say('CH-2b label ตัวใหญ่ NEG:85', 'ALERT (แปลงเป็นตัวเล็กก่อนเทียบ)', st(2));
say('CH-2c pos 0', 'WARN', st(3));
say('CH-2d ส่วนนำไม่มีช่องว่างตาม', 'ไม่ 500 · ได้สถานะสุดท้าย', st(4));
say('CH-2e "55" (2 ตัวอักษร ตัวอย่างของคุณแพร)', 'INVALID', st(5));
await fresh(); r = await submit(s1, '[[neg:85]]');
say('CH-2f มีแต่ส่วนนำ ไม่มีข้อความ (L = 0)', '400', `HTTP ${r.status} "${r.msg}"`);

// CH-3 dispatcher order
await fresh(); await post('/api/test/dispatcher', { paused: true });
await submit(s1, Array(5).fill('ด่วนหนึ่ง').join('\n'), true); await submit(s1, Array(3).fill('ด่วนสอง').join('\n'), true);
await post('/api/test/dispatcher', { paused: false });
rs = (await settle(s1, 8)).sort((a, b) => a.seq - b.seq);
say('CH-3a ด่วนล้วน 8 รายการ ไม่มีปกติรอ', 'seq 1..8 ต่อเนื่อง', `seq=${rs.map((x) => x.seq).join(',')}`);
await fresh(); await submit(s1, '[[neu:90]] fail2 ด่วน', true); rs = await settle(s1, 1);
say('CH-3b fail2 ในชุดด่วน', 'OK attempts=3', `${rs[0].status} attempts=${rs[0].attempts}`);

// CH-4 access and privacy
await fresh(); await submit(s1, 'ลับเฉพาะ สมหญิง 0811111111'); await settle(s1, 1);
say('CH-4a ข้อความลูกค้าใน /telemetry ของ admin1', 'ไม่พบ', (await page(ad, '/telemetry')).includes('สมหญิง') ? 'พบ' : 'ไม่พบ');
const logs = ['web', 'nginx', 'mock-ai-0', 'mock-ai-1'].map((s) => { try { return docker('logs', '--tail', '2000', `${P}-${s}-1`); } catch { return ''; } }).join('\n');
say('CH-4b ข้อความลูกค้าใน docker logs', 'ไม่พบ', logs.includes('สมหญิง') ? 'พบ' : 'ไม่พบ');
for (const [k, label, c, p] of [['4c', 'admin1 เปิด /results', ad, '/results'], ['4d', 'staff1 ดาวน์โหลด CSV', s1, '/api/report?format=csv'], ['4e', 'admin1 เปิด /report', ad, '/report']]) {
  const x = await fetch(BASE + p, { headers: { cookie: c }, redirect: 'manual' });
  say(`CH-${k} ${label}`, 'redirect /login หรือ 401/403', `HTTP ${x.status} ${x.headers.get('location') ?? ''}`);
}
say('CH-4f test API ไม่มี key', '401 หรือ 403', `HTTP ${(await fetch(`${BASE}/api/test/reset`, { method: 'POST' })).status}`);
say('CH-4g ส่งงานโดยไม่ล็อกอิน', '401', `HTTP ${(await submit('', 'ทดสอบ')).status}`);

// CH-5 report
await fresh(); await submit(s1, '[[neg:90]] ส่งช้ามาก\nใช้ดีมาก'); await settle(s1, 2);
const rate = async () => (await page(rv, '/report')).match(/data-unit="U1"[^>]*data-ok-rate="([^"]+)"/)?.[1];
say('CH-5a รายงาน OK 1 · ALERT 1', '50.0', await rate());
const csv = Buffer.from(await (await fetch(`${BASE}/api/report?format=csv`, { headers: { cookie: rv } })).arrayBuffer());
say('CH-5b CSV ของวันนี้', 'หัวคอลัมน์ตาม G11 เป็นไบต์แรก · U1 = 50.0', csv.toString('utf8').trim().split(/\r?\n/).join(' / '));

// CH-6 failover
await fresh(); docker('stop', `${P}-mock-ai-1-1`);
try {
  await submit(s1, Array(10).fill('หลังเครื่องหยุด').join('\n')); rs = await settle(s1, 10);
  const ups = [...(await page(ad, '/telemetry')).matchAll(/<[^>]*data-testid="upstream-row"[^>]*>/g)].map((m) => `${m[0].match(/data-upstream="([^"]*)"/)?.[1]}=${m[0].match(/data-state="([^"]*)"/)?.[1]}`);
  say('CH-6a หยุด mock-ai-1 แล้วส่ง 10', '0 ERROR', `${rs.filter((x) => x.status === 'ERROR').length} ERROR · attempts สูงสุด ${Math.max(...rs.map((x) => +x.attempts))}`);
  say('CH-6b telemetry ระหว่างหยุด', 'ตัวที่หยุดเป็น down', ups.join(' · '));
} finally { docker('start', `${P}-mock-ai-1-1`); }
await fresh();

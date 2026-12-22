// VoiceOfCustomer · Playwright suite for every Test Case in hw/test/TEST-PLAN.md (mock mode).
const { test, expect } = require('@playwright/test');
const { execSync, execFileSync } = require('node:child_process');
const H = require('./helpers');
const { many, reset, pause, login, loginOk, submitUi, submitApi, readRows, waitFinal, rowOf, rowFor } = H;
const TAG = process.env.STUDENT_TAG || 'hw-37b-01an7l';
const WEB = process.env.WEB || 'voc37b-web-1';
const MOCK1 = process.env.MOCK1 || 'voc37b-mock-ai-1-1';

async function expectNothingStored(page) {
  await expect(page.getByTestId('submit-error')).not.toBeEmpty();
  await page.goto('/results');
  expect(await readRows(page)).toHaveLength(0);
}

test.beforeEach(async ({ request }) => { await reset(request); });

// ---------------------------------------------------------------- 2.1 minimum cases of the problem
const RULES = [
  ['TC-R1-1', '[[neg:79]] ส่งช้า', 'WARN'],
  ['TC-R1-2', '[[neg:80]] ส่งช้า', 'ALERT'],
  ['TC-R1-3', '[[neg:81]] ส่งช้า', 'ALERT'],
  ['TC-R2-1', '[[q:10]] มีสีดำไหม', 'WARN'],
  ['TC-R2-2', '[[q:99]] มีสีดำไหม', 'WARN'],
  ['TC-R3-1', '[[pos:49]] ใช้ได้', 'WARN'],
  ['TC-R3-2', '[[pos:50]] ใช้ได้', 'OK'],
  ['TC-R3-3', '[[pos:51]] ใช้ได้', 'OK'],
  ['TC-R3-4', '[[neu:49]] ใช้ได้', 'WARN'],
  ['TC-R3-5', '[[neu:50]] ใช้ได้', 'OK'],
  ['TC-R3-6', '[[neu:51]] ใช้ได้', 'OK'],
  ['TC-R4-1', 'ดี', 'INVALID'],
  ['TC-R4-2', 'ดีๆ', 'OK'],
  ['TC-R4-3', 'ดีนะ', 'OK'],
  ['TC-R4-4', '[[xx:90]] ส่งช้า', 'INVALID'],
  ['TC-PRI-1', '[[neg:95]] แย', 'INVALID'],
  ['TC-MOCK-1', 'สินค้าถึงแล้ว', 'OK'],
];
for (const [id, text, want] of RULES) {
  test(`${id} ${text} → ${want}`, async ({ page }) => {
    const row = await rowFor(page, text);
    expect(row.status).toBe(want);
    expect(row.item).toBe('1');
  });
}

// ---------------------------------------------------------------- login · health
test('TC-AUTH-1 ล็อกอินครบ 4 บัญชี', async ({ page }) => {
  for (const u of ['staff1', 'staff2', 'reviewer1', 'admin1']) {
    await page.context().clearCookies();
    await loginOk(page, u);
    await expect(page.getByTestId('build-stamp')).toBeVisible();
  }
});

test('TC-AUTH-2 รหัสผิดเข้าไม่ได้', async ({ page }) => {
  await login(page, 'staff1', 'wrong-pass');
  await expect(page.getByTestId('login-error')).not.toBeEmpty();
  await expect(page).toHaveURL(/\/login/);
});

test('TC-HEALTH-1 /api/health', async ({ page, request }) => {
  const r = await request.get('/api/health');
  expect(r.status()).toBe(200);
  expect(await r.json()).toEqual({ status: 'ok' });
  await page.goto('/api/health');
});

// ---------------------------------------------------------------- G1 batch size
for (const [id, n, ok] of [['TC-G1-1', 29, true], ['TC-G1-2', 30, true], ['TC-G1-3', 31, false]]) {
  test(`${id} ชุดปกติ ${n} ข้อความ`, async ({ page }) => {
    await loginOk(page, 'staff1');
    const t0 = Date.now();
    const r = await submitUi(page, many('ข้อความปกติ', n));
    if (ok) {
      expect(r.status()).toBe(201);
      const rows = await waitFinal(page, n);
      expect(rows).toHaveLength(n);
      if (n === 30) expect(Date.now() - t0).toBeLessThan(60000);
    } else {
      expect(r.status()).toBe(400);
      await expectNothingStored(page);
    }
  });
}

test('TC-G1-4 กล่องข้อความว่าง → ปฏิเสธ', async ({ page }) => {
  await loginOk(page, 'staff1');
  await page.goto('/submit');
  await page.getByTestId('submit-send').click();
  await expectNothingStored(page);
});

// ---------------------------------------------------------------- G2 message length (code points)
for (const [id, text, note, ok] of [
  ['TC-G2-1', 'ก'.repeat(499), '499 ตัวอักษร', true],
  ['TC-G2-2', 'ก'.repeat(500), '500 ตัวอักษร', true],
  ['TC-G2-3', ['ข้อความดี', 'ก'.repeat(501)], '501 ตัวอักษรในชุด', false],
  ['TC-G2-4', ['บรรทัดแรก', '', 'บรรทัดสาม'], 'บรรทัดว่างแทรก', false],
  ['TC-G2-5', '[[neg:85]] ' + 'ก'.repeat(500), 'ส่วนนำไม่นับในเพดาน 500', true],
]) {
  test(`${id} ${note} → ${ok ? 'รับ' : 'ปฏิเสธทั้งชุด'}`, async ({ page }) => {
    await loginOk(page, 'staff1');
    const r = await submitUi(page, [].concat(text));
    expect(r.status()).toBe(ok ? 201 : 400);
    if (ok) expect((await waitFinal(page, 1))[0].status).toBe(id === 'TC-G2-5' ? 'ALERT' : 'OK');
    else await expectNothingStored(page);
  });
}

// ---------------------------------------------------------------- G3 urgent batch
for (const [id, n, ok] of [['TC-G3-1', 4, true], ['TC-G3-2', 5, true], ['TC-G3-3', 6, false]]) {
  test(`${id} ชุดด่วน ${n} ข้อความ`, async ({ page }) => {
    await loginOk(page, 'staff1');
    const r = await submitUi(page, many('ด่วนจากโพสต์', n), { urgent: true });
    if (ok) {
      expect(r.status()).toBe(201);
      const rows = await waitFinal(page, n);
      expect(rows.every((x) => x.urgent === 'true')).toBe(true);
    } else {
      expect(r.status()).toBe(400);
      await expect(page.getByTestId('submit-error')).not.toBeEmpty();
      await page.goto('/results');
      expect(await readRows(page)).toHaveLength(0);
    }
  });
}

// ---------------------------------------------------------------- G4 4:1 order
test('TC-G4-1 ลำดับด่วน 4 : 1 ด้วย data-seq', async ({ page, request }) => {
  await loginOk(page, 'staff1');
  await pause(request, true);
  expect((await submitUi(page, many('ปกติ', 10))).status()).toBe(201);
  expect((await submitUi(page, many('ด่วนชุดแรก', 5), { urgent: true })).status()).toBe(201);
  expect((await submitUi(page, many('ด่วนชุดสอง', 5), { urgent: true })).status()).toBe(201);
  await pause(request, false);
  const rows = (await waitFinal(page, 20)).sort((a, b) => Number(a.seq) - Number(b.seq));
  expect(rows.map((r) => Number(r.seq))).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  let streak = 0, normalsLeft = 10;
  for (const r of rows) {
    if (r.urgent === 'true') { streak++; if (normalsLeft > 0) expect(streak).toBeLessThanOrEqual(4); }
    else { streak = 0; normalsLeft--; }
  }
  const thirdNormal = rows.filter((r) => r.urgent === 'false')[2];
  for (const u of rows.filter((r) => r.urgent === 'true')) expect(Number(u.seq)).toBeLessThan(Number(thirdNormal.seq));
});

// ---------------------------------------------------------------- G5 retries
test('TC-G5-1 fail2 → OK หลังลอง 3 ครั้ง', async ({ page }) => {
  expect(await rowFor(page, '[[neu:90]] fail2 ลองซ้ำ')).toMatchObject({ status: 'OK', attempts: '3' });
});
test('TC-G5-2 poison → ERROR · รายการอื่นในชุดได้ผล', async ({ page }) => {
  await loginOk(page, 'staff1');
  await submitUi(page, ['[[neu:90]] poison พัง', 'ข้อความปกติ']);
  const rows = await waitFinal(page, 2);
  expect(rowOf(rows, '1')).toMatchObject({ status: 'ERROR', attempts: '3' });
  expect(rowOf(rows, '2')).toMatchObject({ status: 'OK', attempts: '1' });
});

// ---------------------------------------------------------------- G6 queue cap 200
async function fill170(page, request, extra = 0) {
  await pause(request, true);
  for (const [i, n] of [[1, 30], [2, 30], [3, 30], [4, 30], [5, 30], [6, 20 + extra]]) {
    expect((await submitApi(page, many(`ค้างชุด ${i}`, n))).status).toBe(201);
  }
}
for (const [id, pre, n, ok] of [['TC-G6-1', 170, 29, true], ['TC-G6-2', 170, 30, true], ['TC-G6-3', 171, 30, false]]) {
  test(`${id} ค้าง ${pre} แล้วส่ง ${n} (P+n = ${pre + n})`, async ({ page, request }) => {
    await loginOk(page, 'staff1');
    await fill170(page, request, pre - 170);
    const r = await submitUi(page, many('ชุดชนเพดาน', n));
    if (ok) expect(r.status()).toBe(201);
    else {
      expect(r.status()).toBe(429);
      expect(r.headers()['retry-after']).toBe('60');
      await expect(page.getByTestId('submit-error')).not.toBeEmpty();
    }
    await pause(request, false);
  });
}
test('TC-G6-4 คิวปกติเต็ม 200 ชุดด่วนยังรับ', async ({ page, request }) => {
  await loginOk(page, 'staff1');
  await fill170(page, request);
  expect((await submitApi(page, many('ชุดชนเพดาน', 30))).status).toBe(201);
  const r = await submitUi(page, ['ด่วนมาก'], { urgent: true });
  expect(r.status()).toBe(201);
  await pause(request, false);
});

test('TC-G6-5 ค้างปกติ 170 + ด่วน 5 แล้วส่งปกติ 30 → รับ (ด่วนไม่ถูกนับใน P)', async ({ page, request }) => {
  await loginOk(page, 'staff1');
  await pause(request, true);
  for (let i = 0; i < 6; i++) expect((await submitApi(page, many(`ค้าง ${i}`, i === 5 ? 20 : 30))).status).toBe(201);
  expect((await submitApi(page, many('ด่วน', 5), { urgent: true })).status).toBe(201);
  // เว็บที่นับด่วนใน P จะได้ 170 + 5 + 30 = 205 → 429
  expect((await submitUi(page, many('ชุดปกติ', 30))).status()).toBe(201);
  await pause(request, false);
});
test('TC-G6-6 ค้างปกติ 180 แล้วส่ง 29 (209) → 429 · Retry-After 120', async ({ page, request }) => {
  await loginOk(page, 'staff1');
  await pause(request, true);
  for (let i = 0; i < 6; i++) expect((await submitApi(page, many(`ค้าง ${i}`, 30))).status).toBe(201);
  const r = await submitUi(page, many('เกินเพดาน', 29));
  expect(r.status()).toBe(429);
  expect(r.headers()['retry-after']).toBe('120');
  await expect(page.getByTestId('submit-error')).toContainText('2');
  await pause(request, false);
});

// ---------------------------------------------------------------- G8 override
async function overrideFirst(page, reason, status = 'OK') {
  await page.context().clearCookies();
  await loginOk(page, 'reviewer1');
  await page.goto('/results');
  await page.getByTestId('override-open').first().click();
  await page.getByTestId('override-status').selectOption(status);
  await page.getByTestId('override-reason').fill(reason);
  await page.getByTestId('override-submit').click();
  await page.waitForLoadState('networkidle');
}
async function oneAlert(page) {
  await loginOk(page, 'staff1');
  await submitUi(page, ['[[neg:90]] ส่งของช้ามาก']);
  await waitFinal(page, 1);
}
test('TC-G8-1 เหตุผล 9 ตัวอักษร → ปฏิเสธ', async ({ page }) => {
  await oneAlert(page);
  await overrideFirst(page, 'sarcasm 1');
  await expect(page.getByTestId('override-error')).not.toBeEmpty();
  await page.goto('/results');
  expect((await readRows(page))[0].status).toBe('ALERT');
});
for (const [id, reason] of [['TC-G8-2', 'sarcasm 12'], ['TC-G8-3', 'sarcasm 123']]) {
  test(`${id} เหตุผล ${reason.length} ตัวอักษร → รับ`, async ({ page }) => {
    await oneAlert(page);
    await overrideFirst(page, reason);
    await page.goto('/results');
    const r = (await readRows(page))[0];
    expect(r.status).toBe('OK');
    expect(r['original-status']).toBe('ALERT');
  });
}
test('TC-G8-4 เหตุผลมีช่องว่างหัวท้าย (9 ตัวหลังตัด) → ปฏิเสธ', async ({ page }) => {
  await oneAlert(page);
  await overrideFirst(page, '  sarcasm 1  ');
  await expect(page.getByTestId('override-error')).not.toBeEmpty();
});

test('TC-G8-5 เหตุผลภาษาไทย 9 และ 10 ตัว (สระและวรรณยุกต์นับ 1)', async ({ page }) => {
  await oneAlert(page);
  await overrideFirst(page, 'ลูกค้าแซว'); // 9 code points
  await expect(page.getByTestId('override-error')).not.toBeEmpty();
  await overrideFirst(page, 'ลูกค้าแซวๆ'); // 10 code points
  await page.goto('/results');
  expect((await readRows(page))[0]).toMatchObject({ status: 'OK', 'original-status': 'ALERT' });
});

// ---------------------------------------------------------------- G9 · G10 · G11 report
async function reportRow(page, unit = 'U1') {
  await page.context().clearCookies();
  await loginOk(page, 'reviewer1');
  await page.goto('/report');
  const row = page.locator(`[data-testid="report-row"][data-unit="${unit}"]`);
  await expect(row).toBeVisible();
  return row;
}
async function submitMix(page, ok, alert, invalid = 0) {
  await loginOk(page, 'staff1');
  const files = [...many('ใช้ดี', ok), ...many('[[neg:90]] ส่งช้า', alert), ...Array(invalid).fill('ดี')];
  expect((await submitUi(page, files)).status()).toBe(201);
  await waitFinal(page, files.length);
}
test('TC-G9-1 OK 3 + ALERT 2 → 60.0 ไม่แดง', async ({ page }) => {
  await submitMix(page, 3, 2);
  const row = await reportRow(page);
  await expect(row).toHaveAttribute('data-ok-rate', '60.0');
  await expect(row).toHaveAttribute('data-alert', 'none');
});
test('TC-G9-2 OK 4 + ALERT 3 → 57.1 แดง · ไม่นับ INVALID', async ({ page }) => {
  await submitMix(page, 4, 3, 2);
  const row = await reportRow(page);
  await expect(row).toHaveAttribute('data-ok-rate', '57.1');
  await expect(row).toHaveAttribute('data-alert', 'red');
});
test('TC-G9-3 INVALID อย่างเดียว → NA', async ({ page }) => {
  await submitMix(page, 0, 0, 2);
  const row = await reportRow(page);
  await expect(row).toHaveAttribute('data-ok-rate', 'NA');
  await expect(row).toHaveAttribute('data-n-invalid', '2');
});
test('TC-G9-4 แก้ ALERT เป็น OK แล้วอัตราเปลี่ยน', async ({ page }) => {
  await submitMix(page, 1, 1);
  await page.context().clearCookies();
  await loginOk(page, 'reviewer1');
  await page.goto('/results');
  const alertRow = page.locator('[data-testid="result-row"][data-status="ALERT"]');
  await alertRow.getByTestId('override-open').click();
  await page.getByTestId('override-status').selectOption('OK');
  await page.getByTestId('override-reason').fill('ลูกค้าพูดประชดเล่น ๆ');
  await page.getByTestId('override-submit').click();
  await page.waitForLoadState('networkidle');
  const row = await reportRow(page);
  await expect(row).toHaveAttribute('data-ok-rate', '100.0');
});
test('TC-G9-5 OK 1 + ALERT 15 = 6.25 → ปัดครึ่งขึ้นเป็น 6.3', async ({ page }) => {
  await submitMix(page, 1, 15);
  await expect(await reportRow(page)).toHaveAttribute('data-ok-rate', '6.3');
});
async function submitAs(page, user, lines) {
  await page.context().clearCookies();
  await loginOk(page, user);
  expect((await submitUi(page, lines)).status()).toBe(201);
}
async function reportRows(page) {
  await page.context().clearCookies();
  await loginOk(page, 'reviewer1');
  await page.goto('/report');
  return page.$$eval('[data-testid="report-row"]', (els) => els.map((e) => Object.fromEntries([...e.attributes].filter((a) => a.name.startsWith('data-')).map((a) => [a.name.slice(5), a.value]))));
}
test('TC-G9-6 ทุกสถานะ: OK 3 + WARN 1 + ALERT 1 + INVALID 1 + ERROR 1 → 60.0 ไม่นับ INVALID และ ERROR', async ({ page }) => {
  await submitAs(page, 'staff1', ['ใช้ดี 1', 'ใช้ดี 2', 'ใช้ดี 3', '[[q:50]] มีสีดำไหม', '[[neg:90]] ส่งช้า', 'ดี', '[[neu:90]] poison']);
  await waitFinal(page, 7);
  const u1 = (await reportRows(page)).find((r) => r.unit === 'U1');
  expect(u1).toMatchObject({ total: '7', 'n-ok': '3', 'n-warn': '1', 'n-alert': '1', 'n-invalid': '1', 'n-error': '1', 'ok-rate': '60.0', alert: 'none' });
});
test('TC-G9-7 รายงานแยกหน่วยงาน: U1 60.0 ไม่แดง · U2 57.1 แดง · CSV 2 แถวตรงกัน', async ({ page }) => {
  await submitAs(page, 'staff1', [...many('ใช้ดี', 3), ...many('[[neg:90]] ส่งช้า', 2)]);
  await submitAs(page, 'staff2', [...many('ใช้ดี', 4), ...many('[[neg:90]] ส่งช้า', 3), 'ดี', '55']);
  await page.context().clearCookies(); await loginOk(page, 'reviewer1');
  await expect.poll(async () => (await reportRows(page)).reduce((a, r) => a + Number(r.total), 0), { timeout: 30000 }).toBe(14);
  const rows = await reportRows(page);
  expect(rows.find((r) => r.unit === 'U1')).toMatchObject({ total: '5', 'ok-rate': '60.0', alert: 'none' });
  expect(rows.find((r) => r.unit === 'U2')).toMatchObject({ total: '9', 'n-invalid': '2', 'ok-rate': '57.1', alert: 'red' });
  const href = await page.getByTestId('report-export-csv').getAttribute('href');
  const lines = (await (await page.request.get(href)).text()).trim().split(/\r?\n/).slice(1).map((l) => l.split(','));
  expect(lines.find((l) => l[1] === 'U1')[8]).toBe('60.0');
  expect(lines.find((l) => l[1] === 'U2')[8]).toBe('57.1');
});
test('TC-G11-1 CSV ตรงกับ report-row', async ({ page }) => {
  await submitMix(page, 5, 3, 1);
  const row = await reportRow(page);
  const href = await page.getByTestId('report-export-csv').getAttribute('href');
  const csv = await (await page.request.get(href)).text();
  const lines = csv.trim().split(/\r?\n/);
  expect(lines[0]).toBe('date,unit,total,ok,warn,alert,invalid,error,ok_rate');
  const u1 = lines.find((l) => l.split(',')[1] === 'U1').split(',');
  expect(u1[2]).toBe(await row.getAttribute('data-total'));
  expect(u1[3]).toBe(await row.getAttribute('data-n-ok'));
  expect(u1[5]).toBe(await row.getAttribute('data-n-alert'));
  expect(u1[6]).toBe(await row.getAttribute('data-n-invalid'));
  expect(u1[8]).toBe(await row.getAttribute('data-ok-rate'));
  expect(u1[8]).toBe('62.5');
});

// ---------------------------------------------------------------- G12 access
test('TC-G12-1 staff2 ไม่เห็นรายการของ U1', async ({ page }) => {
  await loginOk(page, 'staff1');
  await submitUi(page, ['ข้อความของทีม Facebook']);
  await page.context().clearCookies();
  await loginOk(page, 'staff2');
  await page.goto('/results');
  expect((await readRows(page)).filter((r) => r.unit === 'U1')).toHaveLength(0);
});
test('TC-G12-2 admin1 ส่งงานไม่ได้', async ({ page }) => {
  await loginOk(page, 'admin1');
  await page.goto('/submit');
  await expect(page).toHaveURL(/\/login/);
  const r = await submitApi(page, ['ข้อความปกติ']);
  expect([401, 403]).toContain(r.status);
});
test('TC-G12-3 staff1 เปิด /telemetry ไม่ได้', async ({ page }) => {
  await loginOk(page, 'staff1');
  const resp = await page.goto('/telemetry');
  expect(page.url().includes('/login') || resp.status() === 403).toBe(true);
});
test('TC-G12-4 staff1 ไม่เห็นปุ่มแก้ผล', async ({ page }) => {
  await loginOk(page, 'staff1');
  await submitUi(page, ['ข้อความปกติ']);
  await waitFinal(page, 1);
  await expect(page.getByTestId('override-open')).toHaveCount(0);
});


// ---------------------------------------------------------------- G10 red line at 59.9 / 60.1
async function submitOkAlert(page, ok, alert) {
  await loginOk(page, 'staff1');
  const files = [...many('ใช้ดี', ok), ...many('[[neg:90]] ส่งช้า', alert)];
  for (let i = 0; i < files.length; i += 30) expect((await submitApi(page, files.slice(i, i + 30))).status).toBe(201);
  await waitFinal(page, files.length, 90000);
}
test('TC-G10-1 OK 82 + ALERT 55 → 59.9 แดง', async ({ page }) => {
  await submitOkAlert(page, 82, 55);
  const row = await reportRow(page);
  await expect(row).toHaveAttribute('data-ok-rate', '59.9');
  await expect(row).toHaveAttribute('data-alert', 'red');
});
test('TC-G10-2 OK 83 + ALERT 55 → 60.1 ไม่แดง', async ({ page }) => {
  await submitOkAlert(page, 83, 55);
  const row = await reportRow(page);
  await expect(row).toHaveAttribute('data-ok-rate', '60.1');
  await expect(row).toHaveAttribute('data-alert', 'none');
});

// ---------------------------------------------------------------- G8/G12 override rights
async function alertItemId(page) {
  await loginOk(page, 'staff1');
  await submitUi(page, ['[[neg:90]] ส่งของช้ามาก']);
  const rows = await waitFinal(page, 1);
  return rows[0].id;
}
test('TC-G12-5 admin1 แก้ผลไม่ได้', async ({ page }) => {
  const id = await alertItemId(page);
  await page.context().clearCookies();
  await loginOk(page, 'admin1');
  const resp = await page.goto(`/results?override=${id}`);
  expect(page.url().includes('/login') || resp.status() === 403).toBe(true);
  await expect(page.getByTestId('override-dialog')).toHaveCount(0);
});
test('TC-G12-6 staff1 เปิดกล่องแก้ผลตรงไม่ได้ · สถานะไม่เปลี่ยน', async ({ page }) => {
  const id = await alertItemId(page);
  await page.goto(`/results?override=${id}`);
  await expect(page.getByTestId('override-dialog')).toHaveCount(0);
  await expect(page.getByTestId('override-submit')).toHaveCount(0);
  const r = (await readRows(page))[0];
  expect(r.status).toBe('ALERT');
});

// ---------------------------------------------------------------- load balancing · failover · stamp · big list
async function upstreams(page) {
  await page.context().clearCookies();
  await loginOk(page, 'admin1');
  await page.goto('/telemetry');
  return page.$$eval('[data-testid="upstream-row"]', (els) => els.map((e) => ({ up: e.dataset.upstream, state: e.dataset.state, count: Number(e.dataset.count) })));
}
test('TC-LB-1 ชุด 30 ข้อความกระจาย 2 upstream', async ({ page }) => {
  await loginOk(page, 'staff1');
  await submitUi(page, many('กระจายงาน', 30));
  await waitFinal(page, 30);
  const ups = await upstreams(page);
  expect(ups).toHaveLength(2);
  for (const u of ups) expect(u.count).toBeGreaterThan(0);
});
test('TC-FO-1 หยุด mock-ai-1 แล้ว 20 ข้อความไม่เป็น ERROR', async ({ page }) => {
  execSync(`docker stop ${MOCK1}`, { stdio: 'ignore' });
  try {
    await page.waitForTimeout(10000);
    await loginOk(page, 'staff1');
    await submitUi(page, many('หลังเครื่องหยุด', 20));
    const rows = await waitFinal(page, 20);
    expect(rows.filter((r) => r.status === 'ERROR')).toHaveLength(0);
  } finally {
    execSync(`docker start ${MOCK1}`, { stdio: 'ignore' });
  }
});
test('TC-STAMP-1 build-stamp ทุกหน้า', async ({ page }) => {
  const visits = [['staff1', ['/submit', '/results']], ['reviewer1', ['/results', '/report']], ['admin1', ['/telemetry']]];
  for (const [user, paths] of visits) {
    await page.context().clearCookies();
    await loginOk(page, user);
    for (const p of paths) {
      await page.goto(p);
      const t = await page.getByTestId('build-stamp').innerText();
      expect(t).toContain(TAG);
      expect(t).toContain('mock');
      expect(t).toMatch(/\d{2}:\d{2}/);
    }
  }
  await page.goto('/login');
  await expect(page.getByTestId('build-stamp')).toBeVisible();
});
test('TC-BATCH-1 ชุด 17 ข้อความ: data-item 1…17 ตรงกับบรรทัด · ก่อนถูกหยิบเป็น QUEUED และ data-seq ว่าง', async ({ page, request }) => {
  const cases = [['[[neg:79]] ส่งช้ามาก', 'WARN'], ['[[neg:80]] ส่งช้ามาก', 'ALERT'], ['ดี', 'INVALID'], ['[[pos:50]] ใช้ได้เลย', 'OK'], ['[[q:10]] มีสีดำไหม', 'WARN'], ['[[neu:49]] ก็ธรรมดา', 'WARN'], ['[[xx:90]] ส่งช้ามาก', 'INVALID'],
    ['[[pos:51]] ใช้ได้เลย', 'OK'], ['[[neg:81]] ส่งช้ามาก', 'ALERT'], ['ดีๆ', 'OK'], ['[[q:99]] มีสีดำไหม', 'WARN'], ['[[neu:50]] ก็ธรรมดา', 'OK'], ['[[pos:49]] ใช้ได้เลย', 'WARN'], ['ดีนะ', 'OK'], ['[[neg:95]] แย', 'INVALID'], ['สินค้าถึงแล้ว', 'OK'], ['[[neu:51]] ก็ธรรมดา', 'OK']];
  await loginOk(page, 'staff1');
  await pause(request, true);
  expect((await submitUi(page, cases.map((c) => c[0]))).status()).toBe(201);
  await page.goto('/results');
  const queued = await readRows(page);
  expect(queued.map((r) => r.item).sort((a, b) => a - b)).toEqual(cases.map((_, k) => String(k + 1)).sort((a, b) => a - b));
  expect(queued.every((r) => r.status === 'QUEUED' && r.seq === '' && r.unit === 'U1' && r.urgent === 'false')).toBe(true);
  await pause(request, false);
  const rows = await waitFinal(page, 17);
  for (const [k, [, want]] of cases.entries()) expect(rowOf(rows, String(k + 1)).status, `data-item ${k + 1}`).toBe(want);
  expect(new Set(rows.map((r) => r.seq)).size).toBe(17);
});
test('TC-RES-1 /results แสดง 330 แถวในหน้าเดียว ใหม่อยู่บน', async ({ page }) => {
  test.setTimeout(240000);
  await loginOk(page, 'staff1');
  for (let i = 1; i <= 11; i++) {
    expect((await submitApi(page, many(`รอบ${String(i).padStart(2, '0')} ข้อความ`, 30))).status).toBe(201);
    await waitFinal(page, 30 * i, 60000); // keep the normal queue under the G6 cap of 200
  }
  expect(await waitFinal(page, 330)).toHaveLength(330);
  await expect(page.getByTestId('result-row').first()).toContainText('รอบ11');
  await expect(page.getByTestId('result-row').last()).toContainText('รอบ01');
});
test('TC-RES-2 ?sort=priority ดันข้อความบ่นขึ้นก่อน', async ({ page }) => {
  await loginOk(page, 'staff1');
  await submitUi(page, ['[[neg:90]] บ่นหนัก', '[[q:70]] มีสีดำไหม', 'เฉย ๆ', 'ดี']);
  await waitFinal(page, 4);
  await page.context().clearCookies();
  await loginOk(page, 'reviewer1');
  await page.goto('/results?sort=priority');
  const st = (await readRows(page)).map((r) => r.status);
  expect(st.slice(0, 2)).toEqual(['ALERT', 'WARN']);
  expect(st.slice(2).sort()).toEqual(['INVALID', 'OK']);
});
test('TC-RES-3 ข้อความที่มีแท็ก HTML แสดงเป็นตัวอักษร ไม่ถูกรัน', async ({ page }) => {
  const msg = '<img src=x onerror="window.__xss=1"><b>ส่งช้า</b>';
  await rowFor(page, msg);
  await expect(page.getByTestId('result-row').first()).toContainText(msg);
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
});

// ---------------------------------------------------------------- privacy · API key (US-18 · US-23)
test('TC-PRIV-1 /telemetry ไม่แสดงข้อความลูกค้า', async ({ page }) => {
  await rowFor(page, 'ชื่อสมชาย โทร 0800000000');
  await page.context().clearCookies();
  await loginOk(page, 'admin1');
  await page.goto('/telemetry');
  await expect(page.getByTestId('telemetry-pending')).toBeVisible();
  expect(await page.content()).not.toContain('สมชาย');
});
test('TC-KEY-1 เรียกโมเดลโดยไม่มี key หรือ key ผิด → 401', async ({ page }) => {
  const js = `Promise.all([{}, { Authorization: 'Bearer wrong' }].map((h) => fetch('http://nginx:8080/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify({ model: 'voc', messages: [{ role: 'user', content: 'ทดสอบ' }] }) }).then((r) => r.status))).then((s) => console.log(s.join(',')))`;
  const out = execFileSync('docker', ['exec', WEB, 'node', '-e', js], { encoding: 'utf8' }).trim();
  await page.setContent(`<h1>POST /v1/chat/completions</h1><p>ไม่มี key · key ผิด → ${out}</p>`);
  expect(out).toBe('401,401');
});

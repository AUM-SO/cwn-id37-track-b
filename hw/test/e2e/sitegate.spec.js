// SiteGate · Playwright suite for every Test Case in hw/test/TEST-PLAN.md (mock mode).
const { test, expect } = require('@playwright/test');
const { execSync } = require('node:child_process');
const H = require('./helpers');
const { img, many, reset, pause, login, loginOk, submitUi, submitApi, readRows, waitFinal, rowOf, statusOf, MB5 } = H;

test.beforeEach(async ({ request }) => { await reset(request); });

// ---------------------------------------------------------------- 2.1 minimum cases of the problem
const RULES = [
  ['TC-R1-1', 'p5_nh0_nm0_nv0.jpg', 'OK'],
  ['TC-R1-2', 'p5_nh1_nm0_nv0.jpg', 'ALERT'],
  ['TC-R1-3', 'p5_nh2_nm0_nv0.jpg', 'ALERT'],
  ['TC-R2-1', 'p5_nh0_nm0_nv0_b.jpg', 'OK'],
  ['TC-R2-2', 'p5_nh0_nm1_nv0.jpg', 'WARN'],
  ['TC-R2-3', 'p5_nh0_nm2_nv0.jpg', 'ALERT'],
  ['TC-R2-4', 'p5_nh0_nm3_nv0.jpg', 'ALERT'],
  ['TC-R3-1', 'p4_nh0_nm0_nv1.jpg', 'WARN'],
  ['TC-R3-2', 'p4_nh0_nm0_nv2.jpg', 'WARN'],
  ['TC-R3-3', 'p4_nh0_nm0_nv3.jpg', 'ALERT'],
  ['TC-R4-1', 'p0_nh0_nm0_nv0.jpg', 'INVALID'],
  ['TC-R4-2', 'p1_nh0_nm0_nv0.jpg', 'OK'],
  ['TC-R4-3', 'p2_nh0_nm0_nv0.jpg', 'OK'],
  ['TC-R4-4', 'p15_nh0_nm0_nv0.jpg', 'OK'],
  ['TC-R4-5', 'p16_nh0_nm0_nv0.jpg', 'INVALID'],
  ['TC-R4-6', 'p17_nh0_nm0_nv0.jpg', 'INVALID'],
  ['TC-PRI-1', 'p16_nh1_nm0_nv0.jpg', 'INVALID'],
  ['TC-MOCK-1', 'gate.jpg', 'OK'],
  ['TC-PRI-2', 'p5_nh0_nm1_nv3.jpg', 'ALERT'],
];
for (const [id, file, want] of RULES) {
  test(`${id} ${file} → ${want}`, async ({ page }) => {
    expect(await statusOf(page, file)).toBe(want);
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
  test(`${id} ชุดปกติ ${n} ภาพ`, async ({ page }) => {
    await loginOk(page, 'staff1');
    const t0 = Date.now();
    const r = await submitUi(page, many(`p3_nh0_nm0_nv0_g1`, n));
    if (ok) {
      expect(r.status()).toBe(201);
      const rows = await waitFinal(page, n);
      expect(rows).toHaveLength(n);
      if (n === 30) expect(Date.now() - t0).toBeLessThan(60000);
    } else {
      expect(r.status()).toBe(400);
      await expect(page.getByTestId('submit-error')).not.toBeEmpty();
      await page.goto('/results');
      expect(await readRows(page)).toHaveLength(0);
    }
  });
}

test('TC-G1-4 ไม่เลือกไฟล์', async ({ page }) => {
  await loginOk(page, 'staff1');
  await page.goto('/submit');
  await page.getByTestId('submit-send').click();
  await expect(page.getByTestId('submit-error')).not.toBeEmpty();
  await page.goto('/results');
  expect(await readRows(page)).toHaveLength(0);
});

// ---------------------------------------------------------------- G2 item size and type
for (const [id, size, ok] of [['TC-G2-1', MB5 - 1, true], ['TC-G2-2', MB5, true]]) {
  test(`${id} ภาพ ${size} ไบต์ → รับ`, async ({ page }) => {
    await loginOk(page, 'staff1');
    const r = await submitUi(page, [img('p3_nh0_nm0_nv0_size.jpg', size)]);
    expect(r.status()).toBe(ok ? 201 : 400);
    await waitFinal(page, 1);
  });
}
test('TC-G2-3 มีภาพ 5,242,881 ไบต์ในชุด → ปฏิเสธทั้งชุด', async ({ page }) => {
  await loginOk(page, 'staff1');
  const r = await submitUi(page, [img('p3_nh0_nm0_nv0_a.jpg'), img('p3_nh0_nm0_nv0_big.jpg', MB5 + 1)]);
  expect(r.status()).toBe(400);
  await expect(page.getByTestId('submit-error')).not.toBeEmpty();
  await page.goto('/results');
  expect(await readRows(page)).toHaveLength(0);
});
test('TC-G2-4 มีไฟล์ .gif ในชุด → ปฏิเสธทั้งชุด', async ({ page }) => {
  await loginOk(page, 'staff1');
  const gif = { name: 'gate.gif', mimeType: 'image/gif', buffer: Buffer.from('GIF89a' + '\0'.repeat(64)) };
  const r = await submitUi(page, [img('p3_nh0_nm0_nv0_a.jpg'), gif]);
  expect(r.status()).toBe(400);
  await expect(page.getByTestId('submit-error')).not.toBeEmpty();
  await page.goto('/results');
  expect(await readRows(page)).toHaveLength(0);
});

// ---------------------------------------------------------------- G3 urgent batch
for (const [id, n, ok] of [['TC-G3-1', 4, true], ['TC-G3-2', 5, true], ['TC-G3-3', 6, false]]) {
  test(`${id} ชุดด่วน ${n} ภาพ`, async ({ page }) => {
    await loginOk(page, 'staff1');
    const r = await submitUi(page, many('p3_nh0_nm0_nv0_u', n), { urgent: true });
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
  expect((await submitUi(page, many('p3_nh0_nm0_nv0_n', 10))).status()).toBe(201);
  expect((await submitUi(page, many('p3_nh0_nm0_nv0_ua', 5), { urgent: true })).status()).toBe(201);
  expect((await submitUi(page, many('p3_nh0_nm0_nv0_ub', 5), { urgent: true })).status()).toBe(201);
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
  await loginOk(page, 'staff1');
  await submitUi(page, [img('p2_nh0_nm0_nv0_fail2.jpg')]);
  const r = rowOf(await waitFinal(page, 1), 'p2_nh0_nm0_nv0_fail2.jpg');
  expect(r.status).toBe('OK');
  expect(r.attempts).toBe('3');
});
test('TC-G5-2 poison → ERROR · รายการอื่นในชุดได้ผล', async ({ page }) => {
  await loginOk(page, 'staff1');
  await submitUi(page, [img('p2_nh0_nm0_nv0_poison.jpg'), img('p2_nh0_nm0_nv0.jpg')]);
  const rows = await waitFinal(page, 2);
  expect(rowOf(rows, 'p2_nh0_nm0_nv0_poison.jpg')).toMatchObject({ status: 'ERROR', attempts: '3' });
  expect(rowOf(rows, 'p2_nh0_nm0_nv0.jpg').status).toBe('OK');
});

// ---------------------------------------------------------------- G6 queue cap 200
async function fill170(page, request, extra = 0) {
  await pause(request, true);
  for (const [i, n] of [[1, 30], [2, 30], [3, 30], [4, 30], [5, 30], [6, 20 + extra]]) {
    expect((await submitApi(page, many(`p3_nh0_nm0_nv0_q${i}`, n))).status).toBe(201);
  }
}
for (const [id, pre, n, ok] of [['TC-G6-1', 170, 29, true], ['TC-G6-2', 170, 30, true], ['TC-G6-3', 171, 30, false]]) {
  test(`${id} ค้าง ${pre} แล้วส่ง ${n} (P+n = ${pre + n})`, async ({ page, request }) => {
    await loginOk(page, 'staff1');
    await fill170(page, request, pre - 170);
    const r = await submitUi(page, many('p3_nh0_nm0_nv0_cap', n));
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
  expect((await submitApi(page, many('p3_nh0_nm0_nv0_cap', 30))).status).toBe(201);
  const r = await submitUi(page, [img('p3_nh0_nm0_nv0_urgent.jpg')], { urgent: true });
  expect(r.status()).toBe(201);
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
  await submitUi(page, [img('p5_nh1_nm0_nv0.jpg')]);
  await waitFinal(page, 1);
}
test('TC-G8-1 เหตุผล 9 ตัวอักษร → ปฏิเสธ', async ({ page }) => {
  await oneAlert(page);
  await overrideFirst(page, 'shadow ab');
  await expect(page.getByTestId('override-error')).not.toBeEmpty();
  await page.goto('/results');
  expect((await readRows(page))[0].status).toBe('ALERT');
});
for (const [id, reason] of [['TC-G8-2', 'shadow abc'], ['TC-G8-3', 'shadow abcd']]) {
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
  await overrideFirst(page, '  shadow ab  ');
  await expect(page.getByTestId('override-error')).not.toBeEmpty();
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
  const files = [...many('p3_nh0_nm0_nv0_ok', ok), ...many('p5_nh1_nm0_nv0_al', alert), ...many('p0_nh0_nm0_nv0_iv', invalid)];
  expect((await submitUi(page, files)).status()).toBe(201);
  await waitFinal(page, files.length);
}
test('TC-G9-1 OK 9 + ALERT 1 → 90.0 ไม่แดง', async ({ page }) => {
  await submitMix(page, 9, 1);
  const row = await reportRow(page);
  await expect(row).toHaveAttribute('data-ok-rate', '90.0');
  await expect(row).toHaveAttribute('data-alert', 'none');
});
test('TC-G9-2 OK 8 + ALERT 1 → 88.9 แดง', async ({ page }) => {
  await submitMix(page, 8, 1);
  const row = await reportRow(page);
  await expect(row).toHaveAttribute('data-ok-rate', '88.9');
  await expect(row).toHaveAttribute('data-alert', 'red');
});
test('TC-G9-3 INVALID อย่างเดียว → NA', async ({ page }) => {
  await submitMix(page, 0, 0, 2);
  const row = await reportRow(page);
  await expect(row).toHaveAttribute('data-ok-rate', 'NA');
  await expect(row).toHaveAttribute('data-n-invalid', '2');
});
test('TC-G9-4 แก้ ALERT เป็น OK แล้วอัตราเปลี่ยน', async ({ page }) => {
  await submitMix(page, 8, 1);
  await page.context().clearCookies();
  await loginOk(page, 'reviewer1');
  await page.goto('/results');
  const alertRow = page.locator('[data-testid="result-row"][data-status="ALERT"]');
  await alertRow.getByTestId('override-open').click();
  await page.getByTestId('override-status').selectOption('OK');
  await page.getByTestId('override-reason').fill('helmet visible on review');
  await page.getByTestId('override-submit').click();
  await page.waitForLoadState('networkidle');
  const row = await reportRow(page);
  await expect(row).toHaveAttribute('data-ok-rate', '100.0');
});
test('TC-G11-1 CSV ตรงกับ report-row', async ({ page }) => {
  await submitMix(page, 9, 1);
  const row = await reportRow(page);
  const href = await page.getByTestId('report-export-csv').getAttribute('href');
  const csv = await (await page.request.get(href)).text();
  const lines = csv.trim().split(/\r?\n/);
  expect(lines[0]).toBe('date,unit,total,ok,warn,alert,invalid,error,ok_rate');
  const u1 = lines.find((l) => l.split(',')[1] === 'U1').split(',');
  expect(u1[2]).toBe(await row.getAttribute('data-total'));
  expect(u1[3]).toBe(await row.getAttribute('data-n-ok'));
  expect(u1[5]).toBe(await row.getAttribute('data-n-alert'));
  expect(u1[8]).toBe(await row.getAttribute('data-ok-rate'));
});

// ---------------------------------------------------------------- G12 access
test('TC-G12-1 staff2 ไม่เห็นรายการของ U1', async ({ page }) => {
  await loginOk(page, 'staff1');
  await submitUi(page, [img('p3_nh0_nm0_nv0_u1.jpg')]);
  await page.context().clearCookies();
  await loginOk(page, 'staff2');
  await page.goto('/results');
  expect((await readRows(page)).filter((r) => r.unit === 'U1')).toHaveLength(0);
});
test('TC-G12-2 admin1 ส่งงานไม่ได้', async ({ page }) => {
  await loginOk(page, 'admin1');
  await page.goto('/submit');
  await expect(page).toHaveURL(/\/login/);
  const r = await submitApi(page, [img('p3_nh0_nm0_nv0.jpg')]);
  expect([401, 403]).toContain(r.status);
});
test('TC-G12-3 staff1 เปิด /telemetry ไม่ได้', async ({ page }) => {
  await loginOk(page, 'staff1');
  const resp = await page.goto('/telemetry');
  expect(page.url().includes('/login') || resp.status() === 403).toBe(true);
});
test('TC-G12-4 staff1 ไม่เห็นปุ่มแก้ผล', async ({ page }) => {
  await loginOk(page, 'staff1');
  await submitUi(page, [img('p3_nh0_nm0_nv0.jpg')]);
  await waitFinal(page, 1);
  await expect(page.getByTestId('override-open')).toHaveCount(0);
});


// ---------------------------------------------------------------- G10 red line at 89.9 / 90.1 (added after PLAN-REVIEW R-02)
async function submitOkAlert(page, ok, alert) {
  await loginOk(page, 'staff1');
  const files = [...many('p3_nh0_nm0_nv0_ok', ok), ...many('p5_nh1_nm0_nv0_al', alert)];
  for (let i = 0; i < files.length; i += 30) expect((await submitApi(page, files.slice(i, i + 30))).status).toBe(201);
  await waitFinal(page, files.length, 90000);
}
test('TC-G10-1 OK 62 + ALERT 7 → 89.9 แดง', async ({ page }) => {
  await submitOkAlert(page, 62, 7);
  const row = await reportRow(page);
  await expect(row).toHaveAttribute('data-ok-rate', '89.9');
  await expect(row).toHaveAttribute('data-alert', 'red');
});
test('TC-G10-2 OK 64 + ALERT 7 → 90.1 ไม่แดง', async ({ page }) => {
  await submitOkAlert(page, 64, 7);
  const row = await reportRow(page);
  await expect(row).toHaveAttribute('data-ok-rate', '90.1');
  await expect(row).toHaveAttribute('data-alert', 'none');
});

// ---------------------------------------------------------------- G8/G12 override rights (added after PLAN-REVIEW R-03)
async function alertItemId(page) {
  await loginOk(page, 'staff1');
  await submitUi(page, [img('p5_nh1_nm0_nv0.jpg')]);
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
test('TC-LB-1 ชุด 30 ภาพกระจาย 2 upstream', async ({ page }) => {
  await loginOk(page, 'staff1');
  await submitUi(page, many('p3_nh0_nm0_nv0_lb', 30));
  await waitFinal(page, 30);
  const ups = await upstreams(page);
  expect(ups).toHaveLength(2);
  for (const u of ups) expect(u.count).toBeGreaterThan(0);
});
test('TC-FO-1 หยุด mock-ai-1 แล้ว 20 ภาพไม่เป็น ERROR', async ({ page }) => {
  execSync('docker stop app-mock-ai-1-1', { stdio: 'ignore' });
  try {
    await page.waitForTimeout(10000);
    await loginOk(page, 'staff1');
    await submitUi(page, many('p3_nh0_nm0_nv0_fo', 20));
    const rows = await waitFinal(page, 20);
    expect(rows.filter((r) => r.status === 'ERROR')).toHaveLength(0);
  } finally {
    execSync('docker start app-mock-ai-1-1', { stdio: 'ignore' });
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
      expect(t).toContain('hw-37a-qc99yz');
      expect(t).toContain('mock');
      expect(t).toMatch(/\d{2}:\d{2}/);
    }
  }
  await page.goto('/login');
  await expect(page.getByTestId('build-stamp')).toBeVisible();
});
test('TC-RES-1 /results แสดง 330 แถวในหน้าเดียว ใหม่อยู่บน', async ({ page }) => {
  test.setTimeout(240000);
  await loginOk(page, 'staff1');
  for (let i = 1; i <= 11; i++) {
    expect((await submitApi(page, many(`p3_nh0_nm0_nv0_r${String(i).padStart(2, '0')}`, 30))).status).toBe(201);
    await waitFinal(page, 30 * i, 60000); // keep the normal queue under the G6 cap of 200
  }
  const rows = await waitFinal(page, 330, 200000);
  expect(rows).toHaveLength(330);
  expect(rows[0].item.startsWith('p3_nh0_nm0_nv0_r11')).toBe(true);
  expect(rows[329].item.startsWith('p3_nh0_nm0_nv0_r01')).toBe(true);
});

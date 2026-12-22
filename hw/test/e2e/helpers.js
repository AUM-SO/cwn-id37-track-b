// Shared helpers for the SiteGate Playwright suite (mock mode).
const { expect } = require('@playwright/test');

const PASS = 'Hw-test-pass';
const TEST_KEY = process.env.TEST_KEY || 'hw-test-key';
const FINAL = ['OK', 'WARN', 'ALERT', 'INVALID', 'ERROR'];
const MB5 = 5 * 1024 * 1024;

/** Fake image bytes: correct magic number, padded with zeros to `size` bytes. */
function img(name, size = 2048) {
  const isPng = name.toLowerCase().endsWith('.png');
  const head = isPng ? [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] : [0xff, 0xd8, 0xff, 0xe0];
  const buf = Buffer.alloc(Math.max(size, head.length));
  Buffer.from(head).copy(buf);
  return { name, mimeType: isPng ? 'image/png' : 'image/jpeg', buffer: buf };
}
const many = (prefix, n, ext = 'jpg') =>
  Array.from({ length: n }, (_, i) => img(`${prefix}_${String(i + 1).padStart(3, '0')}.${ext}`));

async function testApi(request, path, body) {
  const r = await request.post(path, { headers: { 'X-Test-Key': TEST_KEY }, data: body ?? {} });
  expect(r.status(), `${path} status · ${await r.text()}`).toBe(200);
}
const reset = (request) => testApi(request, '/api/test/reset');
const pause = (request, paused) => testApi(request, '/api/test/dispatcher', { paused });

async function login(page, user, password = PASS) {
  await page.goto('/login');
  await page.getByTestId('login-username').fill(user);
  await page.getByTestId('login-password').fill(password);
  await page.getByTestId('login-submit').click();
}
async function loginOk(page, user) {
  await login(page, user);
  await expect(page).not.toHaveURL(/\/login/);
}

/** Submit through the UI. Returns after the page leaves /submit (201) or shows submit-error. */
async function submitUi(page, files, { urgent = false } = {}) {
  await page.goto('/submit');
  await page.getByTestId('submit-files').setInputFiles(files);
  if (urgent) await page.getByTestId('submit-urgent').check();
  const resp = page.waitForResponse((r) => r.url().includes('/api/batches') && r.request().method() === 'POST');
  await page.getByTestId('submit-send').click();
  const r = await resp;
  if (r.status() === 201) await page.waitForURL(/\/results/);
  return r;
}

/** Submit through the API with the page's session cookie (used for bulk setup only). */
async function submitApi(page, files, { urgent = false } = {}) {
  const form = new FormData();
  for (const f of files) form.append('files', new Blob([f.buffer], { type: f.mimeType }), f.name);
  if (urgent) form.set('urgent', '1');
  const cookies = await page.context().cookies();
  const r = await fetch(new URL('/api/batches', page.url()).toString(), {
    method: 'POST',
    headers: { cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; ') },
    body: form,
  });
  return { status: r.status, retryAfter: r.headers.get('retry-after') };
}

async function readRows(page) {
  return page.$$eval('[data-testid="result-row"]', (els) =>
    els.map((e) => Object.fromEntries([...e.attributes].filter((a) => a.name.startsWith('data-')).map((a) => [a.name.slice(5), a.value]))),
  );
}

/** Reload /results until at least `n` rows are visible and all are final. */
async function waitFinal(page, n, timeoutMs = 60000) {
  const t0 = Date.now();
  for (;;) {
    await page.goto('/results');
    const rows = await readRows(page);
    if (rows.length >= n && rows.every((r) => FINAL.includes(r.status))) return rows;
    if (Date.now() - t0 > timeoutMs) throw new Error(`not final after ${timeoutMs} ms: ${rows.length} rows`);
    await page.waitForTimeout(700);
  }
}
const rowOf = (rows, item) => rows.find((r) => r.item === item);

/** Submit one file as staff1 and return its final status. */
async function statusOf(page, name) {
  await loginOk(page, 'staff1');
  const r = await submitUi(page, [img(name)]);
  expect(r.status()).toBe(201);
  const rows = await waitFinal(page, 1);
  await expect(page.locator(`[data-testid="result-row"][data-item="${name}"]`)).toBeVisible();
  return rowOf(rows, name).status;
}

module.exports = { PASS, MB5, img, many, reset, pause, login, loginOk, submitUi, submitApi, readRows, waitFinal, rowOf, statusOf };

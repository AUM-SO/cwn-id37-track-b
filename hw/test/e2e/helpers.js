// Shared helpers for the VoiceOfCustomer Playwright suite (mock mode).
const { expect } = require('@playwright/test');

const PASS = 'Hw-test-pass';
const TEST_KEY = process.env.TEST_KEY || 'hw-test-key';
const FINAL = ['OK', 'WARN', 'ALERT', 'INVALID', 'ERROR'];

/** n message lines sharing one body, e.g. many('[[neg:85]] ส่งช้า', 3). */
const many = (text, n) => Array.from({ length: n }, (_, i) => `${text} ${i + 1}`);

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
async function submitUi(page, lines, { urgent = false } = {}) {
  await page.goto('/submit');
  await page.getByTestId('submit-text').fill(Array.isArray(lines) ? lines.join('\n') : lines);
  if (urgent) await page.getByTestId('submit-urgent').check();
  const resp = page.waitForResponse((r) => r.url().includes('/api/batches') && r.request().method() === 'POST');
  await page.getByTestId('submit-send').click();
  const r = await resp;
  if (r.status() === 201) await page.waitForURL(/\/results/);
  return r;
}

/** Submit through the API with the page's session cookie (used for bulk setup only). */
async function submitApi(page, lines, { urgent = false } = {}) {
  const r = await page.request.post('/api/batches', { data: { text: lines.join('\n'), urgent } });
  return { status: r.status(), retryAfter: r.headers()['retry-after'] ?? null };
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

/** Submit one message as staff1 and return its row once final. */
async function rowFor(page, text) {
  await loginOk(page, 'staff1');
  const r = await submitUi(page, [text]);
  expect(r.status()).toBe(201);
  const rows = await waitFinal(page, 1);
  await expect(page.getByTestId('result-row')).toHaveCount(1);
  return rows[0];
}

module.exports = { PASS, many, reset, pause, login, loginOk, submitUi, submitApi, readRows, waitFinal, rowOf, rowFor };

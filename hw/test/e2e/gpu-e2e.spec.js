// C1 · GPU mode end to end: the first 10 items of ORDER from the hidden set go through the web, the Dispatcher,
// NGINX on the rented machine and the trained model on both GPUs. Run once with the web in AI_MODE=gpu:
//   STUDENT_TAG=hw-37b-01an7l VAST_ID=<instance id> npx playwright test gpu-e2e.spec.js   (texts in ./gpu/, not committed)
const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { reset, loginOk, submitUi, waitFinal } = require('./helpers');

const DIR = path.join(__dirname, 'gpu');
const ORDER10 = JSON.parse(fs.readFileSync(path.join(DIR, 'order10.json'), 'utf8')); // [{id, text}]

test('GPU-E2E first 10 of ORDER through the web', async ({ page, request }) => {
  test.setTimeout(240000);
  await reset(request);
  await loginOk(page, 'staff1');
  const r = await submitUi(page, ORDER10.map((x) => x.text));
  expect(r.status()).toBe(201);
  const rows = await waitFinal(page, 10, 150000);
  const stamp = await page.getByTestId('build-stamp').innerText();
  expect(stamp).toContain(process.env.STUDENT_TAG || 'hw-37b-01an7l');
  expect(stamp).toContain('gpu');
  if (process.env.VAST_ID) expect(stamp).toContain(process.env.VAST_ID);
  expect(rows.every((x) => x['request-id'])).toBe(true);
  await page.waitForTimeout(1500);
  await page.getByTestId('build-stamp').scrollIntoViewIfNeeded(); // the build-stamp (bottom corner) must be on screen
  await page.waitForTimeout(2500);
  // the same scene ends on /telemetry: both GPU groups up
  await page.context().clearCookies();
  await loginOk(page, 'admin1');
  await page.goto('/telemetry');
  const ups = await page.$$eval('[data-testid="upstream-row"]', (els) => els.map((e) => ({ up: e.dataset.upstream, state: e.dataset.state, count: Number(e.dataset.count) })));
  await page.waitForTimeout(4000);
  fs.writeFileSync(path.join(DIR, 'e2e-rows.json'), JSON.stringify({ stamp, rows, upstreams: ups }, null, 1));
});

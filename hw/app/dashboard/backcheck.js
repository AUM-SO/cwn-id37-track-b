#!/usr/bin/env node
// VoiceOfCustomer · B14 · evidence step 7.4: ONE continuous video (<= 60 s), recorded within 60 min after the machine
// was destroyed: Vast.ai Billing (the row of this instance: start, end, amount) -> Instances (empty), with a UTC clock,
// the nonce and the tag in the corner; e-mail / account balance / API keys blurred before anything is shown.
//
//   node dashboard/backcheck.js --state ~/.vast_state.json --tag hw-37b-01an7l --nonce 01an7lyf64w2 \
//        --instance <instance id> --out evidence/live/vast_backcheck.mp4
//
// --tag, --nonce and --instance are required (nothing is built in). The Billing row is searched by the instance id
// or the tag. --out *.mp4 converts the Playwright .webm with ffmpeg (H.264, 1280 x 720, crf 28: README size limit
// 10 MB); --out *.webm keeps the raw recording. The storage state stays on our machine and is never committed.
"use strict";
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

function loadPlaywright() {
  for (const m of ["playwright", "playwright-core", "@playwright/test"]) {
    try { return require(m); } catch (_) { /* next */ }
  }
  console.error("ERROR: playwright not found: npm i playwright && npx playwright install chromium");
  process.exit(2);
}

function parseArgs(argv) {
  const a = { out: "vast_backcheck.mp4", billingUrl: "https://cloud.vast.ai/billing/",
              instancesUrl: "https://cloud.vast.ai/instances/", billingS: 14, instancesS: 10 };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i], v = () => argv[++i];
    if (k === "--state") a.state = v();
    else if (k === "--out") a.out = v();
    else if (k === "--tag") a.tag = v();
    else if (k === "--nonce") a.nonce = v();
    else if (k === "--instance") a.instance = v();
    else if (k === "--billing-url") a.billingUrl = v();
    else if (k === "--instances-url") a.instancesUrl = v();
    else if (k === "--billing-s") a.billingS = Number(v());
    else if (k === "--instances-s") a.instancesS = Number(v());
    else { console.error(`unknown option ${k}`); process.exit(2); }
  }
  const miss = ["state", "tag", "nonce", "instance"].filter((k) => !a[k]);
  if (miss.length) {
    console.error(`ERROR: missing ${miss.map((k) => "--" + k).join(" ")}\n` +
      "usage: node dashboard/backcheck.js --state <vast storage state> --tag <tag> --nonce <nonce> --instance <id> [--out vast_backcheck.mp4]");
    process.exit(2);
  }
  if (!/^[0-9]+$/.test(a.instance)) { console.error("ERROR: --instance must be the numeric Vast.ai instance id"); process.exit(2); }
  if (!a.tag.endsWith("-" + a.nonce.slice(0, 6))) { console.error(`ERROR: tag ${a.tag} does not end with nonce6 ${a.nonce.slice(0, 6)}`); process.exit(2); }
  if (!fs.existsSync(a.state)) { console.error(`ERROR: storage state ${a.state} not found`); process.exit(2); }
  return a;
}

const BLUR_CSS = fs.readFileSync(path.join(__dirname, "blur.css"), "utf8");
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function prepare(page, a) {
  await page.addStyleTag({ content: BLUR_CSS + `
    [data-testid="credit-usage-section"]{filter:none !important;-webkit-filter:none !important} /* usage per instance, not the balance */
    #hw-corner{position:fixed;right:12px;bottom:12px;z-index:2147483647;background:#111;color:#fff;
      font:600 15px/1.35 monospace;padding:8px 12px;border-radius:6px;opacity:.92}` });
  return page.evaluate(({ nonce, tag }) => {
    const mail = /[\w.+-]+@[\w-]+\.[\w.]+/;
    const key = /\b[0-9a-f]{32,}\b|\b[A-Za-z0-9_-]{40,}\b/i;
    const bal = /(balance|credit|คงเหลือ)/i;
    let n = 0;
    for (const el of document.querySelectorAll("body *")) {
      const own = [...el.childNodes].filter((x) => x.nodeType === 3).map((x) => x.textContent).join(" ");
      if (mail.test(own) || key.test(own)) { el.classList.add("hw-blur"); n++; }
      if (bal.test(own) && own.length < 60) {
        el.classList.add("hw-blur"); n++;
        if (el.nextElementSibling && el.nextElementSibling.textContent.length < 40) el.nextElementSibling.classList.add("hw-blur");
      }
    }
    for (const i of document.querySelectorAll("input, textarea")) if (mail.test(i.value || "") || key.test(i.value || "")) { i.classList.add("hw-blur"); n++; }
    let c = document.getElementById("hw-corner");
    if (!c) { c = document.createElement("div"); c.id = "hw-corner"; document.body.appendChild(c); }
    const tick = () => { c.textContent = `UTC ${new Date().toISOString().replace("T", " ").slice(0, 19)} · nonce ${nonce} · ${tag}`; };
    tick(); setInterval(tick, 500);
    return n;
  }, { nonce: a.nonce, tag: a.tag });
}

async function main() {
  const a = parseArgs(process.argv);
  const { chromium } = loadPlaywright();
  const outAbs = path.resolve(a.out);
  const dir = path.join(path.dirname(outAbs), ".bc-video");
  fs.mkdirSync(dir, { recursive: true });
  const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || undefined });
  const ctx = await browser.newContext({ storageState: a.state, viewport: { width: 1280, height: 720 },
    recordVideo: { dir, size: { width: 1280, height: 720 } } });
  const page = await ctx.newPage();
  // nothing is visible until the blur is in place (the video starts with a blank page, never with secrets)
  await page.addInitScript(() => { document.documentElement.style.visibility = "hidden"; });

  await page.goto(a.billingUrl, { waitUntil: "domcontentloaded" });
  if (/login|signin|sign-in/i.test(page.url())) throw new Error(`not logged in (at ${page.url()}): refresh --state`);
  await page.getByText(/Invoices|Charges|Billing/).first().waitFor({ timeout: 30000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(2000);
  const m1 = await prepare(page, a);
  await page.evaluate(() => { document.documentElement.style.visibility = "visible"; });
  const row = page.getByText(new RegExp(`${esc(a.tag)}|\\b${esc(a.instance)}\\b`)).first();
  const found = await row.count().then((n) => n > 0).catch(() => false);
  if (found) {
    await row.scrollIntoViewIfNeeded().catch(() => {});
    await row.evaluate((e) => { e.style.outline = "3px solid #d95926"; e.style.outlineOffset = "2px"; }).catch(() => {});
  } else {
    console.error(`WARNING: no Billing row with ${a.tag} or ${a.instance} found (the bill may appear later): check the video`);
  }
  await page.waitForTimeout(a.billingS * 1000);

  await page.evaluate(() => { document.documentElement.style.visibility = "hidden"; });
  await page.goto(a.instancesUrl, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(3000);
  const m2 = await prepare(page, a);
  await page.evaluate(() => { document.documentElement.style.visibility = "visible"; });
  const stillThere = await page.getByText(new RegExp(`${esc(a.tag)}|\\b${esc(a.instance)}\\b`)).count().catch(() => 0);
  if (stillThere) console.error(`WARNING: the Instances page still shows ${a.tag} / ${a.instance}: destroy it before recording`);
  await page.waitForTimeout(a.instancesS * 1000);

  const v = page.video();
  await ctx.close();
  const webm = await v.path();
  await browser.close();
  if (/\.mp4$/i.test(outAbs)) {
    const r = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-i", webm, "-vf", "scale=1280:720", "-c:v", "libx264",
                                   "-crf", "28", "-preset", "slow", "-pix_fmt", "yuv420p", "-an", outAbs], { stdio: "inherit" });
    if (r.status !== 0) {
      const keep = outAbs.replace(/\.mp4$/i, ".webm");
      fs.renameSync(webm, keep);
      throw new Error(`ffmpeg failed (${r.error ? r.error.message : "exit " + r.status}): the recording is kept at ${keep}`);
    }
    fs.unlinkSync(webm);
  } else {
    fs.renameSync(webm, outAbs);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  const mb = fs.statSync(outAbs).size / 1048576;
  console.log(`video -> ${outAbs} (${mb.toFixed(2)} MB${mb > 10 ? " OVER the 10 MB limit: raise -crf" : ""}) · billing row ` +
              `${found ? "found" : "NOT found"} · blurred ${m1} + ${m2} element(s) · instances page ${stillThere ? "NOT empty" : "empty"}`);
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });

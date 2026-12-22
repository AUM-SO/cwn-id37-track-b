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

// The guard + blur live in an init script: it runs at document start on EVERY navigation, hides the page until
// 1.5 s after <body> exists, then re-applies the blur on every DOM mutation and every 100 ms (the Billing page loads
// its numbers late and re-renders), so no frame ever shows an e-mail, a balance or a key.
function installGuard(page, a) {
  const css = BLUR_CSS + `
    [data-testid="credit-usage-section"]{filter:none !important;-webkit-filter:none !important} /* usage per instance, not the balance */
    html:not(.hw-ready){visibility:hidden !important}
    #hw-corner{position:fixed;right:12px;bottom:12px;z-index:2147483647;background:#111;color:#fff;
      font:600 15px/1.35 monospace;padding:8px 12px;border-radius:6px;opacity:.92}`;
  return page.addInitScript(({ nonce, tag, css }) => {
    const mail = /[\w.+-]+@[\w-]+\.[\w.]+/;
    const key = /\b[0-9a-f]{32,}\b|\b[A-Za-z0-9_-]{40,}\b/i;
    const bal = /(balance|credit|คงเหลือ)/i;
    const money = /^\s*\$-?[\d.,]+\s*(\/\s*(Hr|Day))?\s*$/i;
    const ensureStyle = () => { if (document.documentElement && !document.getElementById("hw-style")) { const st = document.createElement("style"); st.id = "hw-style"; st.textContent = css; document.documentElement.appendChild(st); } };
    window.__hwN = 0;
    const apply = () => {
      ensureStyle();
      if (!document.body) return;
      for (const el of document.querySelectorAll("body *")) {
        if (el.classList.contains("hw-blur") || el.id === "hw-corner") continue;
        const own = [...el.childNodes].filter((x) => x.nodeType === 3).map((x) => x.textContent).join(" ");
        const inRows = el.closest("table, [role=row], [role=grid], [data-testid=credit-usage-section], svg");
        if (mail.test(own) || key.test(own) || (bal.test(own) && own.length < 60) ||
            (money.test(own) && !inRows) || (/^\s*Credit:/i.test(el.textContent || "") && (el.textContent || "").length < 30)) {
          el.classList.add("hw-blur"); window.__hwN++;
          if (bal.test(own) && el.nextElementSibling && el.nextElementSibling.textContent.length < 40) el.nextElementSibling.classList.add("hw-blur");
        }
      }
      for (const i of document.querySelectorAll("input, textarea")) if (mail.test(i.value || "") || key.test(i.value || "") || /^-?[\d.]+$/.test(i.value || "")) i.classList.add("hw-blur");
      let c = document.getElementById("hw-corner");
      if (!c) { c = document.createElement("div"); c.id = "hw-corner"; document.body.appendChild(c); }
      const txt = `UTC ${new Date().toISOString().replace("T", " ").slice(0, 19)} · nonce ${nonce} · ${tag}`;
      if (c.textContent !== txt) c.textContent = txt;
    };
    let bodyAt = 0;
    const tick = () => {
      apply(); ensureStyle();
      if (document.body && !bodyAt) bodyAt = Date.now();
      if (bodyAt && Date.now() - bodyAt > 1500) document.documentElement.classList.add("hw-ready");
    };
    new MutationObserver((ms) => { if (ms.every((m) => m.target.id === "hw-corner" || (m.target.parentNode && m.target.parentNode.id === "hw-corner"))) return; apply(); }).observe(document, { childList: true, subtree: true, characterData: true });
    setInterval(tick, 100);
  }, { nonce: a.nonce, tag: a.tag, css });
}

const prepare = (page) => page.evaluate(() => window.__hwN || 0);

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
  await installGuard(page, a);

  await page.goto(a.billingUrl, { waitUntil: "domcontentloaded" });
  if (/login|signin|sign-in/i.test(page.url())) throw new Error(`not logged in (at ${page.url()}): refresh --state`);
  await page.getByText(/Invoices|Charges|Billing/).first().waitFor({ timeout: 30000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(2000);
  const m1 = await prepare(page);
  // not the clock in the corner (it carries the tag too)
  const row = page.getByText(new RegExp(`${esc(a.tag)}|\\b${esc(a.instance)}\\b`)).filter({ hasNotText: /nonce/ }).first();
  const found = await row.count().then((n) => n > 0).catch(() => false);
  if (found) {
    await row.scrollIntoViewIfNeeded().catch(() => {});
    await row.evaluate((e) => { e.style.outline = "3px solid #d95926"; e.style.outlineOffset = "2px"; }).catch(() => {});
  } else {
    console.error(`WARNING: no Billing row with ${a.tag} or ${a.instance} found (the bill may appear later): check the video`);
  }
  await page.waitForTimeout(a.billingS * 1000);

  await page.goto(a.instancesUrl, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(3000);
  const m2 = await prepare(page);
  // the clock in the corner carries the tag too, so it is left out of the search
  const stillThere = await page.evaluate((re) => { const c = document.getElementById("hw-corner"); const t = [...document.body.children].filter((e) => e !== c).map((e) => e.innerText).join(" "); return new RegExp(re).test(t) ? 1 : 0; }, `${esc(a.tag)}|\\b${esc(a.instance)}\\b`).catch(() => 0);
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

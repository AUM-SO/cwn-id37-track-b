#!/usr/bin/env node
// SiteGate · B11 · timelapse frames of the Live Training Dashboard (runs on OUR machine, Playwright + Chromium)
//
//   ssh -N -L 8765:127.0.0.1:8765 -p <port> root@<host> &             # dashboard/server.py runs on the rented machine
//   node dashboard/capture.js --phase train --remote root@<host> --ssh-port <port> --state ~/.vast_state.json
//   node dashboard/capture.js --phase eval  --remote root@<host> --ssh-port <port> --state ~/.vast_state.json
//
// Every 20 s (homework README, evidence step 4):
//   1. reload https://cloud.vast.ai/instances/ with OUR storage state, inject blur.css and mark e-mail / balance /
//      API-key text (.hw-blur) BEFORE the screenshot -> put that screenshot in panel 1 of the dashboard.
//      If the blur cannot be injected, that Vast.ai screenshot is thrown away (never shown unblurred).
//   2. screenshot the dashboard: JPEG quality 70, 1280 x 720 -> <frames>/<phase>_0001.jpg, _0002.jpg ... (continues
//      after the highest number already there; warns when a frame is over 150 KB)
//   3. copy the frame at once to the rented machine: scp -> ~/evidence/evidence/live/timelapse/frames/
//      (a frame that arrives > 60 s after its time is out of the chain: a slow copy is reported)
// Frames are taken only while ~/hw/PHASE (shown by the dashboard) = --phase; stops when it has changed for 3 checks
// in a row (after at least one frame), after --max frames
// (default 180 = 60 min), or on Ctrl-C.
// Options: --url http://127.0.0.1:8765/  --frames ./timelapse/frames  --interval 20  --max 180  --no-vast  --no-copy
//          --remote-dir '~/evidence/evidence/live/timelapse/frames/'  --headful
// Needs: npm i playwright && npx playwright install chromium (or NODE_PATH pointing to an existing playwright).
"use strict";
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

function loadPlaywright() {
  for (const m of ["playwright", "playwright-core"]) {
    try { return require(m); } catch (_) { /* next */ }
  }
  console.error("ERROR: playwright not found: npm i playwright && npx playwright install chromium");
  process.exit(2);
}

function parseArgs(argv) {
  const a = { url: "http://127.0.0.1:8765/", frames: "./timelapse/frames", interval: 20, max: 180, vast: true,
              copy: true, remoteDir: "~/evidence/evidence/live/timelapse/frames/", sshPort: "22", headful: false,
              vastUrl: "https://cloud.vast.ai/instances/" };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i], v = () => argv[++i];
    if (k === "--phase") a.phase = v();
    else if (k === "--url") a.url = v();
    else if (k === "--frames") a.frames = v();
    else if (k === "--interval") a.interval = Number(v());
    else if (k === "--max") a.max = Number(v());
    else if (k === "--state") a.state = v();
    else if (k === "--remote") a.remote = v();
    else if (k === "--ssh-port") a.sshPort = v();
    else if (k === "--remote-dir") a.remoteDir = v();
    else if (k === "--vast-url") a.vastUrl = v();
    else if (k === "--no-vast") a.vast = false;
    else if (k === "--no-copy") a.copy = false;
    else if (k === "--headful") a.headful = true;
    else { console.error(`unknown option ${k}`); process.exit(2); }
  }
  if (!["train", "eval"].includes(a.phase)) { console.error("ERROR: --phase train|eval is required"); process.exit(2); }
  if (a.copy && !a.remote) { console.error("ERROR: --remote user@host is required (or --no-copy for a dry run)"); process.exit(2); }
  if (a.vast && !a.state) { console.error("ERROR: --state <storage-state.json> of your Vast.ai login is required (or --no-vast)"); process.exit(2); }
  return a;
}

const BLUR_CSS = fs.readFileSync(path.join(__dirname, "blur.css"), "utf8");

// runs inside the Vast.ai page: mark every element whose own text is an e-mail, a balance / credit amount or a key
function markSecrets() {
  const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
  const KEY = /\b[a-f0-9]{32,}\b|\b[A-Za-z0-9_-]{40,}\b/;
  const MONEY = /-?\$\s?\d[\d,]*(\.\d+)?/;
  const BAL = /balance|credit|billing/i;
  const PER_HOUR = /\/\s*(hr|h|hour)\b/i;
  let n = 0;
  const mark = (e) => { if (e && !e.classList.contains("hw-blur")) { e.classList.add("hw-blur"); n++; } };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let t = walker.nextNode(); t; t = walker.nextNode()) {
    const s = t.nodeValue.trim(), p = t.parentElement;
    if (!s || !p) continue;
    if (EMAIL.test(s) || KEY.test(s)) { mark(p); continue; }
    if (MONEY.test(s)) {
      const near = [p, p.parentElement, p.parentElement && p.parentElement.parentElement].filter(Boolean);
      const ctx = near.map((e) => (e.innerText || "").slice(0, 160)).join(" ");
      const inTop = p.closest("header, nav, [role=banner], [class*=navbar i], [class*=topbar i], [class*=appbar i]");
      // "/hr" right after the amount (same text, next sibling, or the parent's next sibling) = price per hour: keep
      const after = [t.nextSibling, p.nextSibling, p.parentElement && p.parentElement.nextSibling]
        .map((x) => (x && x.textContent) || "").join(" ").slice(0, 20);
      const perHour = PER_HOUR.test(s) || /^\s*\/\s*(hr|h|hour)\b/i.test(after);
      if ((BAL.test(ctx) || inTop) && !perHour) mark(p);
    }
  }
  for (const i of document.querySelectorAll("input, textarea")) {
    if (EMAIL.test(i.value || "") || KEY.test(i.value || "")) mark(i);
  }
  return n;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const utc = () => new Date().toISOString();

async function main() {
  const a = parseArgs(process.argv);
  const { chromium } = loadPlaywright();
  fs.mkdirSync(a.frames, { recursive: true });
  const re = new RegExp(`^${a.phase}_(\\d{4})\\.jpg$`);
  let seq = Math.max(0, ...fs.readdirSync(a.frames).map((f) => (f.match(re) || [])[1]).filter(Boolean).map(Number));

  const browser = await chromium.launch({ headless: !a.headful, channel: process.env.PW_CHANNEL || undefined }); // PW_CHANNEL=chrome uses the installed Chrome
  const dashCtx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  const dash = await dashCtx.newPage();
  await dash.goto(a.url, { waitUntil: "domcontentloaded" });
  await dash.waitForFunction(() => document.body.dataset.updated, null, { timeout: 30000 });
  let vast = null;
  if (a.vast) {
    const vctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, storageState: a.state });
    vast = await vctx.newPage();
  }

  let stop = false, otherPhase = 0;
  process.on("SIGINT", () => { stop = true; console.error("\n[capture] Ctrl-C: finishing the current frame"); });
  const t0 = Date.now();
  console.error(`[capture] phase=${a.phase} every ${a.interval}s -> ${a.frames} (next #${seq + 1})${a.copy ? ` -> ${a.remote}:${a.remoteDir}` : ""}`);

  for (let k = 0; !stop && seq < a.max; k++) {
    const due = t0 + k * a.interval * 1000;
    if (Date.now() < due) await sleep(due - Date.now());
    if (stop) break;

    // 1. Vast.ai screenshot, blurred before capture
    if (vast) {
      try {
        if (k === 0) await vast.goto(a.vastUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
        else await vast.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
        await vast.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
        if (/login|signin|sign-in/i.test(vast.url())) throw new Error(`not logged in (at ${vast.url()}): refresh --state`);
        await vast.addStyleTag({ content: BLUR_CSS });
        const marked = await vast.evaluate(markSecrets);
        await sleep(250);
        const shot = await vast.screenshot({ type: "jpeg", quality: 60 });
        const ts = utc();
        await dash.evaluate(([d, t]) => window.hwSetVast(d, t), [`data:image/jpeg;base64,${shot.toString("base64")}`, ts]);
        if (k === 0) console.error(`[capture] Vast.ai: blur injected, ${marked} element(s) marked - CHECK the first frame by eye`);
      } catch (err) {
        console.error(`[capture] WARNING Vast.ai screenshot skipped (panel 1 keeps the previous one): ${err.message}`);
      }
    }

    // 2. dashboard frame
    const phase = await dash.evaluate(() => document.body.dataset.phase || "");
    if (phase && phase !== a.phase) {          // a frame is taken only while ~/hw/PHASE is --phase
      otherPhase += 1;
      console.error(`[capture ${utc()}] ~/hw/PHASE is '${phase}', not '${a.phase}': no frame`);
      if (otherPhase >= 3 && seq > 0) { console.error("[capture] phase changed for 3 checks: stop"); break; }
      continue;
    }
    otherPhase = 0;
    seq += 1;
    const name = `${a.phase}_${String(seq).padStart(4, "0")}.jpg`;
    const file = path.join(a.frames, name);
    const tShot = Date.now();
    fs.writeFileSync(file, await dash.screenshot({ type: "jpeg", quality: 70, clip: { x: 0, y: 0, width: 1280, height: 720 } }));
    const kb = fs.statSync(file).size / 1024;

    // 3. copy to the rented machine at once
    let copied = "not copied (--no-copy)";
    if (a.copy) {
      const r = spawnSync("scp", ["-q", "-P", a.sshPort, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", file, `${a.remote}:${a.remoteDir}`],
                          { encoding: "utf8", timeout: 50000 });
      const lag = (Date.now() - tShot) / 1000;
      copied = r.status === 0 ? `copied in ${lag.toFixed(1)}s${lag > 60 ? " (LATE: > 60 s, out of the chain)" : ""}`
                              : `COPY FAILED: ${(r.stderr || r.error || "").toString().trim()}`;
    }
    console.error(`[capture ${utc()}] ${name} ${kb.toFixed(0)} KB${kb > 150 ? " (OVER 150 KB)" : ""} phase=${phase || "-"} ${copied}`);
  }
  await browser.close();
  console.error(`[capture] done: last frame ${a.phase}_${String(seq).padStart(4, "0")}.jpg`);
}

main().catch((e) => { console.error(e); process.exit(1); });

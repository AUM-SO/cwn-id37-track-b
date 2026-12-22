#!/usr/bin/env node
// VoiceOfCustomer · B14 · timelapse frames of the Live Training Dashboard (runs on OUR machine, Playwright + Chromium)
//
//   ssh -N -L 8765:127.0.0.1:8765 -p <port> root@<host> &          # dashboard/server.py runs on the rented machine
//   node dashboard/capture.js --phase train --state ~/.vast_state.json
//   node dashboard/capture.js --phase eval  --state ~/.vast_state.json
//   node dashboard/capture.js --rehearse                             # ~1 min self-test, no GPU machine, no Vast.ai
//
// Homework README, evidence step 4 + K15: one frame every 20 s during phase train / eval, JPEG quality 70, 1280 x 720,
// train_0001.jpg ... / eval_0001.jpg ..., each copied at once to ~/evidence/evidence/live/timelapse/frames/ on the
// rented machine (a frame that arrives > 60 s after its time is out of the chain). K15 accepts 20 +- 5 s between
// frames; this script aims at 20 +- 2 s.
//
// Three loops that never wait for each other:
//   1. frames  fixed schedule t0 + k * interval. At each slot: read the phase shown by the dashboard, screenshot,
//              write the file, hand it to the copy queue, done. A slot that cannot start on time (more than
//              --slot-tolerance late) is SKIPPED and counted, never shot late or in a burst. The loop never awaits
//              the Vast.ai page or a copy.
//   2. Vast.ai panel 1 refreshes in the background every --vast-every s (one refresh at a time, a slow page simply
//              takes longer): load https://cloud.vast.ai/instances/ with OUR storage state, inject blur.css, mark
//              e-mail / balance / API-key text (.hw-blur), CHECK that no e-mail or key is left unblurred, screenshot
//              -> panel 1. Any failure keeps the last good picture (its age is shown on the dashboard).
//   3. copy    async queue, --copy-parallel uploads at once, each attempt with --copy-timeout, retried with back-off
//              until --copy-giveup. --copy http (default): PUT <dashboard url>/upload/<name> through the same SSH
//              tunnel (server.py writes it atomically into the frames folder). --copy scp: async scp to --remote.
//              Lag (shot -> stored) is logged per frame; > 60 s = LATE; never stored = FAILED. The counters are
//              shown on the dashboard (panel 1) and printed at the end; the queue is drained before exit.
// Frames are taken only while the dashboard's phase (~/hw/PHASE) = --phase; stops when it has been another phase for
// 3 slots in a row (after at least one frame), after --max frames (default 180 = 60 min), or on Ctrl-C.
// Per-frame log: --log (default <frames>/../capture-log.jsonl).
//
// Options: --url http://127.0.0.1:8765/  --frames ./timelapse/frames  --interval 20  --max 180  --slot-tolerance 1
//          --state <vast storage state>  --vast-url https://cloud.vast.ai/instances/  --vast-every 20
//          --vast-timeout 60  --no-vast  --copy http|scp|none  --upload-url <url>  --remote root@host  --ssh-port 22
//          --remote-dir '~/evidence/evidence/live/timelapse/frames/'  --copy-parallel 3  --copy-timeout 25
//          --copy-late 60  --copy-giveup 300  --headful
// --rehearse: starts server.py --demo (made-up data), a stand-in Vast.ai page that answers after --rehearse-vast-s
//          (40) and a stand-in upload target that answers after --rehearse-copy-s (15) (its first answer for frame 2
//          is an instant 503, to exercise the retry), takes --rehearse-frames (3) frames at --interval (20) and
//          checks: every gap between frames = interval +- --tolerance (2) s, every frame stored within 60 s with the
//          same sha256, LATE = FAILED = 0, the retry happened, panel 1 got a picture with e-mail / balance / key
//          blurred and the price per hour readable. Exit 0 = PASS, 1 = FAIL.
// Needs: npm i playwright && npx playwright install chromium (or NODE_PATH pointing to an existing playwright).
"use strict";
const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { spawn } = require("child_process");

function loadPlaywright() {
  for (const m of ["playwright", "playwright-core", "@playwright/test"]) {
    try { return require(m); } catch (_) { /* next */ }
  }
  console.error("ERROR: playwright not found: npm i playwright && npx playwright install chromium");
  process.exit(2);
}

function parseArgs(argv) {
  const a = { url: "http://127.0.0.1:8765/", frames: "./timelapse/frames", interval: 20, max: 180, slotTol: 1,
              vast: true, vastUrl: "https://cloud.vast.ai/instances/", vastEvery: 20, vastTimeout: 60,
              copy: "http", uploadUrl: null, remote: null, sshPort: "22",
              remoteDir: "~/evidence/evidence/live/timelapse/frames/", copyParallel: 3, copyTimeout: 25,
              copyLate: 60, copyGiveup: 300, headful: false, log: null,
              rehearse: false, rFrames: 3, rCopyS: 15, rVastS: 40, tolerance: 2 };
  const num = (k, v) => { const x = Number(v); if (!Number.isFinite(x)) { console.error(`${k} needs a number`); process.exit(2); } return x; };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i], v = () => argv[++i];
    switch (k) {
      case "--phase": a.phase = v(); break;
      case "--url": a.url = v(); break;
      case "--frames": a.frames = v(); break;
      case "--interval": a.interval = num(k, v()); break;
      case "--max": a.max = num(k, v()); break;
      case "--slot-tolerance": a.slotTol = num(k, v()); break;
      case "--state": a.state = v(); break;
      case "--vast-url": a.vastUrl = v(); break;
      case "--vast-every": a.vastEvery = num(k, v()); break;
      case "--vast-timeout": a.vastTimeout = num(k, v()); break;
      case "--no-vast": a.vast = false; break;
      case "--copy": a.copy = v(); break;
      case "--no-copy": a.copy = "none"; break;
      case "--upload-url": a.uploadUrl = v(); break;
      case "--remote": a.remote = v(); break;
      case "--ssh-port": a.sshPort = v(); break;
      case "--remote-dir": a.remoteDir = v(); break;
      case "--copy-parallel": a.copyParallel = num(k, v()); break;
      case "--copy-timeout": a.copyTimeout = num(k, v()); break;
      case "--copy-late": a.copyLate = num(k, v()); break;
      case "--copy-giveup": a.copyGiveup = num(k, v()); break;
      case "--log": a.log = v(); break;
      case "--headful": a.headful = true; break;
      case "--rehearse": a.rehearse = true; break;
      case "--rehearse-frames": a.rFrames = num(k, v()); break;
      case "--rehearse-copy-s": a.rCopyS = num(k, v()); break;
      case "--rehearse-vast-s": a.rVastS = num(k, v()); break;
      case "--tolerance": a.tolerance = num(k, v()); break;
      default: console.error(`unknown option ${k} (see the top of capture.js)`); process.exit(2);
    }
  }
  if (a.rehearse) { a.phase = a.phase || "train"; return a; }
  if (!["train", "eval"].includes(a.phase)) { console.error("ERROR: --phase train|eval is required"); process.exit(2); }
  if (!["http", "scp", "none"].includes(a.copy)) { console.error("ERROR: --copy http|scp|none"); process.exit(2); }
  if (a.copy === "scp" && !a.remote) { console.error("ERROR: --copy scp needs --remote user@host"); process.exit(2); }
  if (a.vast && !a.state) { console.error("ERROR: --state <storage-state.json> of your Vast.ai login is required (or --no-vast)"); process.exit(2); }
  if (a.interval <= 0 || a.max < 1) { console.error("ERROR: --interval > 0 and --max >= 1"); process.exit(2); }
  return a;
}

const BLUR_CSS = fs.readFileSync(path.join(__dirname, "blur.css"), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const iso = (t = Date.now()) => new Date(t).toISOString();
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
function withTimeout(p, ms, what) {
  let timer;
  return Promise.race([p, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${what}: no answer in ${ms} ms`)), ms); })])
    .finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------- runs inside the Vast.ai page
// mark every element whose own text is an e-mail, a balance / credit amount or a key (price per hour stays readable)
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

// last safety net before a Vast.ai picture is used: any visible e-mail or key whose element (or an ancestor) is not
// blurred -> the picture is thrown away
function unblurredSecrets() {
  const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
  const KEY = /\b[a-f0-9]{32,}\b|\b[A-Za-z0-9_-]{40,}\b/;
  const hidden = (e) => {
    for (let x = e; x && x.nodeType === 1; x = x.parentElement) {
      const cs = getComputedStyle(x);
      if (cs.filter.includes("blur") || cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") return true;
    }
    return false;
  };
  const bad = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let t = walker.nextNode(); t; t = walker.nextNode()) {
    const s = t.nodeValue.trim();
    if (s && (EMAIL.test(s) || KEY.test(s)) && t.parentElement && !hidden(t.parentElement)) bad.push(s.slice(0, 3) + "...");
  }
  for (const i of document.querySelectorAll("input, textarea")) {
    if ((EMAIL.test(i.value || "") || KEY.test(i.value || "")) && !hidden(i) && getComputedStyle(i).color !== "rgba(0, 0, 0, 0)") bad.push("input");
  }
  return bad;
}

// ---------------------------------------------------------------- copy queue (loop 3)
class CopyQueue {
  constructor(a, onChange) {
    this.a = a; this.onChange = onChange;
    this.waiting = []; this.active = 0; this.results = []; this.idle = [];
    this.uploadUrl = a.uploadUrl || new URL("upload/", a.url).toString();
  }
  get pending() { return this.waiting.length + this.active; }
  push(job) { this.waiting.push(job); this.onChange(); this._pump(); }
  _pump() {
    while (this.active < this.a.copyParallel && this.waiting.length) {
      const job = this.waiting.shift();
      this.active++;
      this._run(job).then((res) => {
        this.active--; this.results.push(res); this.onChange(res); this._pump();
        if (!this.pending) { this.idle.splice(0).forEach((r) => r()); }
      });
    }
  }
  drain() { return this.pending ? new Promise((r) => this.idle.push(r)) : Promise.resolve(); }
  async _run(job) {
    const a = this.a, giveup = job.tShot + a.copyGiveup * 1000;
    let attempt = 0, lastErr = "";
    for (;;) {
      attempt++;
      const budget = Math.min(a.copyTimeout * 1000, giveup - Date.now());
      if (budget <= 0) break;
      try {
        const remote = await (a.copy === "scp" ? this._scp(job, budget) : this._http(job, budget));
        const lag = (Date.now() - job.tShot) / 1000;
        return { ...job.meta, status: lag <= a.copyLate ? "OK" : "LATE", lag_s: +lag.toFixed(3), attempts: attempt,
                 remote_received_utc: remote && remote.received_utc, remote_sha_ok: remote ? remote.sha256 === job.sha : null };
      } catch (err) {
        lastErr = err.message;
        if (err.fatal) break;
        console.error(`[capture ${iso()}] copy ${job.meta.name} attempt ${attempt} failed: ${lastErr} (retrying)`);
        await sleep(Math.min(5000, 1000 * 2 ** (attempt - 1)));
      }
    }
    return { ...job.meta, status: "FAILED", lag_s: null, attempts: attempt, error: lastErr };
  }
  async _http(job, budget) {
    const res = await fetch(this.uploadUrl + job.meta.name, { method: "PUT", body: job.buf,
      headers: { "content-type": "image/jpeg" }, signal: AbortSignal.timeout(budget) });
    const body = await res.text();
    if (res.status === 200) return JSON.parse(body);
    const e = new Error(`HTTP ${res.status} ${body.slice(0, 160)}`);
    e.fatal = res.status === 409 || res.status === 400;     // other bytes under that name / bad name: no retry
    throw e;
  }
  _scp(job, budget) {
    const a = this.a;
    return new Promise((resolve, reject) => {
      const p = spawn("scp", ["-q", "-P", a.sshPort, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", job.file,
                              `${a.remote}:${a.remoteDir}`], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      p.stderr.on("data", (d) => { err += d; });
      const timer = setTimeout(() => { p.kill("SIGKILL"); }, budget);
      p.on("error", (e) => { clearTimeout(timer); reject(e); });
      p.on("close", (code, sig) => {
        clearTimeout(timer);
        if (code === 0) resolve(null);
        else reject(new Error(sig ? `scp killed after ${budget} ms` : `scp exit ${code}: ${err.trim().slice(0, 160)}`));
      });
    });
  }
}

// ---------------------------------------------------------------- capture run
async function capture(a, hooks = {}) {
  const { chromium } = loadPlaywright();
  fs.mkdirSync(a.frames, { recursive: true });
  const logPath = a.log || path.join(path.dirname(path.resolve(a.frames)), "capture-log.jsonl");
  const re = new RegExp(`^${a.phase}_(\\d{4})\\.jpg$`);
  let seq = Math.max(0, ...fs.readdirSync(a.frames).map((f) => (f.match(re) || [])[1]).filter(Boolean).map(Number));
  const firstSeq = seq;

  const browser = await chromium.launch({ headless: !a.headful, channel: process.env.PW_CHANNEL || undefined });
  const dashCtx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  const dash = await dashCtx.newPage();
  await dash.goto(a.url, { waitUntil: "domcontentloaded" });
  await dash.waitForFunction(() => document.body.dataset.updated, null, { timeout: 30000 });
  let vast = null;
  if (a.vast) {
    const vctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, ...(a.state ? { storageState: a.state } : {}) });
    vast = await vctx.newPage();
  }

  const st = { stop: false, frames: 0, skipped: 0, otherPhase: 0, shots: [], vastAt: null, vastOk: 0, vastFail: 0,
               vastMarked: null, blurCheck: [], copyRes: [] };
  const counts = () => {
    const r = queue ? queue.results : [];
    return { phase: a.phase, frames: st.frames, copied: r.filter((x) => x.status === "OK").length,
             pending: queue ? queue.pending : 0, late: r.filter((x) => x.status === "LATE").length,
             failed: r.filter((x) => x.status === "FAILED").length, skipped: st.skipped,
             vast_age_s: st.vastAt ? Math.round((Date.now() - st.vastAt) / 1000) : null };
  };
  const pushStats = () => { dash.evaluate((c) => window.hwSetCapture && window.hwSetCapture(c), counts()).catch(() => {}); };
  const logStream = fs.createWriteStream(logPath, { flags: "a" });
  const queue = a.copy === "none" ? null : new CopyQueue(a, (res) => {
    pushStats();
    if (!res) return;
    logStream.write(JSON.stringify(res) + "\n");
    const tag = res.status === "OK" ? `stored in ${res.lag_s.toFixed(1)}s` :
      res.status === "LATE" ? `LATE: stored ${res.lag_s.toFixed(1)}s after the shot (> ${a.copyLate}s: out of the chain)` :
      `FAILED after ${res.attempts} attempt(s): ${res.error}`;
    console.error(`[capture ${iso()}] copy ${res.name} ${tag}${res.remote_sha_ok === false ? " (SHA256 DIFFERS on the machine)" : ""}`);
  });

  let sigints = 0;
  const onSig = () => {
    sigints++; st.stop = true;
    if (sigints > 1) { console.error("[capture] second Ctrl-C: exit without draining the copy queue"); process.exit(130); }
    console.error("\n[capture] Ctrl-C: no new frame; draining the copy queue (Ctrl-C again to quit at once)");
  };
  process.on("SIGINT", onSig);
  const sleepUntil = async (t) => { while (!st.stop && Date.now() < t) await sleep(Math.min(250, t - Date.now())); };

  // ---- loop 2: Vast.ai panel, background refresh
  async function vastLoop() {
    for (let k = 0; !st.stop; k++) {
      const tStart = Date.now();
      try {
        const opt = { waitUntil: "domcontentloaded", timeout: a.vastTimeout * 1000 };
        if (k === 0) await vast.goto(a.vastUrl, opt); else await vast.reload(opt);
        await vast.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
        if (/login|signin|sign-in/i.test(vast.url())) throw new Error(`not logged in (at ${vast.url()}): refresh --state`);
        await vast.addStyleTag({ content: BLUR_CSS });
        const marked = await vast.evaluate(markSecrets);
        await sleep(250);
        const leaks = await vast.evaluate(unblurredSecrets);
        if (leaks.length) throw new Error(`${leaks.length} e-mail / key text(s) still unblurred: picture thrown away`);
        if (hooks.afterBlur) st.blurCheck.push(await hooks.afterBlur(vast));
        const shot = await vast.screenshot({ type: "jpeg", quality: 60, timeout: 15000 });
        const ts = iso();
        await dash.evaluate(([d, t]) => window.hwSetVast(d, t), [`data:image/jpeg;base64,${shot.toString("base64")}`, ts]);
        st.vastAt = Date.now(); st.vastOk++; st.vastMarked = marked;
        if (st.vastOk === 1) console.error(`[capture ${ts}] Vast.ai: page in ${((Date.now() - tStart) / 1000).toFixed(1)}s, blur injected, ${marked} element(s) marked - CHECK the first frame by eye`);
        pushStats();
      } catch (err) {
        st.vastFail++;
        if (!st.stop) console.error(`[capture ${iso()}] WARNING Vast.ai refresh failed (panel 1 keeps the previous picture): ${err.message.split("\n")[0]}`);
      }
      await sleepUntil(tStart + a.vastEvery * 1000);
    }
  }

  // ---- loop 1: frames on a fixed schedule
  async function frameLoop() {
    const t0 = Date.now() + 1000;
    console.error(`[capture] phase=${a.phase} t0=${iso(t0)} every ${a.interval}s -> ${a.frames} (next #${seq + 1}) · ` +
      `copy ${a.copy}${queue ? ` -> ${a.copy === "scp" ? `${a.remote}:${a.remoteDir}` : queue.uploadUrl}` : ""} · log ${logPath}`);
    for (let k = 0; !st.stop && seq < a.max; k++) {
      const due = t0 + k * a.interval * 1000;
      await sleepUntil(due);
      if (st.stop) break;
      const late = Date.now() - due;
      if (late > a.slotTol * 1000) {            // never shoot late: wait for the next slot of the schedule
        st.skipped++;
        console.error(`[capture ${iso()}] slot ${k} SKIPPED: ${late} ms late`);
        pushStats();
        continue;
      }
      let phase = "";
      try {
        phase = await withTimeout(dash.evaluate(() => document.body.dataset.phase || ""), 3000, "dashboard phase");
      } catch (err) { console.error(`[capture ${iso()}] WARNING ${err.message}`); }
      if (phase && phase !== a.phase) {
        st.otherPhase++;
        console.error(`[capture ${iso()}] ~/hw/PHASE is '${phase}', not '${a.phase}': no frame`);
        if (st.otherPhase >= 3 && st.frames > 0) { console.error("[capture] phase changed for 3 slots: stop"); break; }
        continue;
      }
      st.otherPhase = 0;
      const name = `${a.phase}_${String(seq + 1).padStart(4, "0")}.jpg`;
      const file = path.join(a.frames, name);
      const tShot = Date.now();
      let buf;
      try {
        buf = await dash.screenshot({ type: "jpeg", quality: 70, clip: { x: 0, y: 0, width: 1280, height: 720 },
                                      timeout: Math.max(2000, a.interval * 500) });
      } catch (err) {
        st.skipped++;
        console.error(`[capture ${iso()}] slot ${k} SKIPPED: screenshot failed: ${err.message.split("\n")[0]}`);
        continue;
      }
      seq++; st.frames++;
      const meta = { name, slot: k, due_utc: iso(due), shot_utc: iso(tShot), offset_ms: tShot - due, bytes: buf.length };
      st.shots.push({ ...meta, t: tShot });
      const sha = sha256(buf);
      fsp.writeFile(file, buf).catch((e) => console.error(`[capture] ERROR writing ${file}: ${e.message}`));
      const kb = buf.length / 1024;
      const gap = st.shots.length > 1 ? ` gap ${((tShot - st.shots[st.shots.length - 2].t) / 1000).toFixed(2)}s` : "";
      console.error(`[capture ${iso(tShot)}] ${name} ${kb.toFixed(0)} KB${kb > 150 ? " (OVER 150 KB)" : ""}${gap} phase=${phase || "-"}`);
      if (queue) queue.push({ meta: { ...meta, sha256: sha }, buf, file, sha, tShot });
      else logStream.write(JSON.stringify({ ...meta, sha256: sha, status: "NOT_COPIED" }) + "\n");
      pushStats();
    }
  }

  const vastP = vast ? vastLoop() : Promise.resolve();
  await frameLoop();
  st.stop = true;
  if (queue && queue.pending) console.error(`[capture ${iso()}] draining the copy queue: ${queue.pending} frame(s)`);
  if (queue) await queue.drain();
  await withTimeout(vastP, 5000, "Vast.ai loop").catch(() => {});
  pushStats();
  await sleep(200);
  const finalShot = hooks.keepBrowser ? await dash.screenshot({ type: "jpeg", quality: 70 }) : null;
  await new Promise((r) => logStream.end(r));
  await browser.close().catch(() => {});
  process.removeListener("SIGINT", onSig);

  // ---- report
  const gaps = st.shots.slice(1).map((s, i) => (s.t - st.shots[i].t) / 1000);
  const c = counts();
  const out = { frames: st.frames, first: firstSeq + 1, last: seq, skipped: st.skipped, gaps,
                gap_min: gaps.length ? Math.min(...gaps) : null, gap_max: gaps.length ? Math.max(...gaps) : null,
                out_2s: gaps.filter((g) => Math.abs(g - a.interval) > 2).length,
                out_5s: gaps.filter((g) => Math.abs(g - a.interval) > 5).length,
                copied: c.copied, late: c.late, failed: c.failed, results: queue ? queue.results : [],
                vast_ok: st.vastOk, vast_fail: st.vastFail, vast_marked: st.vastMarked, blur_check: st.blurCheck,
                final_shot: finalShot, log: logPath };
  console.error(`[capture ${iso()}] done: ${out.frames} frame(s) ${a.phase}_${String(out.first).padStart(4, "0")}..` +
    `${String(out.last).padStart(4, "0")} · skipped slots ${out.skipped} · gaps ${out.gap_min === null ? "-" : `${out.gap_min.toFixed(2)}..${out.gap_max.toFixed(2)}s`}` +
    ` (outside ${a.interval}+-2s: ${out.out_2s}, outside +-5s: ${out.out_5s}) · copy OK ${out.copied} · LATE ${out.late} · FAILED ${out.failed}` +
    ` · Vast.ai refresh ok ${out.vast_ok} / failed ${out.vast_fail}`);
  if (out.late || out.failed) console.error(`[capture] WARNING ${out.late} LATE + ${out.failed} FAILED frame(s): see ${logPath}`);
  return out;
}

// ---------------------------------------------------------------- --rehearse
function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

const FAKE_VAST = `<!doctype html><html><head><meta charset="utf-8"><title>Instances (stand-in)</title>
<style>body{font:14px sans-serif;background:#f6f7f9;color:#111;margin:0} header{display:flex;justify-content:space-between;
padding:10px 16px;background:#fff;border-bottom:1px solid #ddd} table{margin:16px;border-collapse:collapse;background:#fff}
td,th{padding:8px 14px;border-bottom:1px solid #eee;text-align:left}</style></head><body>
<header><b>vast.ai (rehearsal stand-in)</b><span><span data-secret class="account-user">someone@example.com</span>
 &nbsp; <span>Balance: <span data-secret>$123.45</span></span></span></header>
<table><tr><th>Instance</th><th>Label</th><th>GPU</th><th>Uptime</th><th>Price</th></tr>
<tr><td>99887766</td><td>hw-37b-01an7l</td><td>2x RTX 4090</td><td>1h 02m</td><td><span data-price>$0.712</span>/hr</td></tr></table>
<p>API key: <code data-secret>${"ab12".repeat(16)}</code></p></body></html>`;

async function rehearse(a) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "voc-capture-rehearse-"));
  const recvDir = path.join(tmp, "received");
  fs.mkdirSync(recvDir);
  const children = [];
  const cleanup = () => { for (const c of children) try { c.kill(); } catch (_) {} };
  process.on("exit", cleanup);

  // dashboard with made-up data (server.py --demo)
  const py = process.env.PYTHON || "python3";
  const srv = spawn(py, [path.join(__dirname, "server.py"), "--demo", path.join(tmp, "demo"), "--port", "0"],
                    { stdio: ["ignore", "pipe", "inherit"] });
  children.push(srv);
  const dashUrl = await new Promise((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error("server.py --demo did not start in 15 s")), 15000);
    srv.on("error", (e) => { clearTimeout(t); reject(new Error(`cannot start ${py} server.py: ${e.message}`)); });
    srv.stdout.on("data", (d) => {
      buf += d;
      const m = buf.match(/(http:\/\/127\.0\.0\.1:\d+\/)/);
      if (m) { clearTimeout(t); resolve(m[1]); }
    });
  });

  // stand-in Vast.ai page: answers after rVastS seconds
  let vastHits = 0;
  const vastSrv = http.createServer((req, res) => {
    vastHits++;
    setTimeout(() => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(FAKE_VAST); }, a.rVastS * 1000);
  });
  vastSrv.keepAliveTimeout = 1000;
  const vastPort = await listen(vastSrv);

  // stand-in upload target: stores after rCopyS seconds; the first attempt of frame 2 gets an instant 503
  const tries = {};
  const upSrv = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url.replace(/^\/upload\//, ""));
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      tries[name] = (tries[name] || 0) + 1;
      if (/_0002\.jpg$/.test(name) && tries[name] === 1) { res.writeHead(503); res.end("rehearsal: first try refused"); return; }
      setTimeout(() => {
        const body = Buffer.concat(chunks);
        fs.writeFileSync(path.join(recvDir, name), body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ name, bytes: body.length, sha256: sha256(body), received_utc: iso() }));
      }, a.rCopyS * 1000);
    });
  });
  const upPort = await listen(upSrv);

  const ra = { ...a, url: dashUrl, frames: path.join(tmp, "frames"), max: a.rFrames, vast: true, state: null,
               vastUrl: `http://127.0.0.1:${vastPort}/`, vastEvery: a.interval, vastTimeout: Math.max(60, a.rVastS + 20),
               copy: "http", uploadUrl: `http://127.0.0.1:${upPort}/upload/`, log: path.join(tmp, "capture-log.jsonl") };
  console.error(`[rehearse] dashboard ${dashUrl} (demo data) · Vast.ai stand-in answers after ${a.rVastS}s · ` +
    `upload stand-in stores after ${a.rCopyS}s (frame 2: first try refused) · ${a.rFrames} frames every ${a.interval}s · tmp ${tmp}`);
  const t0 = Date.now();
  const out = await capture(ra, {
    keepBrowser: true,
    afterBlur: (page) => page.evaluate(() => {
      const blurred = (e) => { for (let x = e; x; x = x.parentElement) if (getComputedStyle(x).filter.includes("blur")) return true; return false; };
      return { secrets_blurred: [...document.querySelectorAll("[data-secret]")].every(blurred),
               price_readable: !blurred(document.querySelector("[data-price]")) };
    }),
  });
  vastSrv.close(); upSrv.close(); cleanup();
  if (out.final_shot) fs.writeFileSync(path.join(tmp, "dashboard_final.jpg"), out.final_shot);

  const tol = a.tolerance;
  const checks = [];
  const ck = (ok, what) => checks.push([ok, what]);
  ck(out.frames === a.rFrames && out.skipped === 0, `${a.rFrames} frames taken (got ${out.frames}), skipped slots ${out.skipped}`);
  ck(out.gaps.length === a.rFrames - 1 && out.gaps.every((g) => Math.abs(g - a.interval) <= tol),
     `every gap = ${a.interval} +- ${tol} s: [${out.gaps.map((g) => g.toFixed(3)).join(", ")}]`);
  const stored = out.results.filter((r) => r.status === "OK");
  ck(stored.length === a.rFrames && out.late === 0 && out.failed === 0,
     `every frame stored within ${a.copyLate} s (OK ${stored.length} · LATE ${out.late} · FAILED ${out.failed}); lag ` +
     `[${out.results.map((r) => (r.lag_s === null ? "-" : r.lag_s.toFixed(1))).join(", ")}] s`);
  const same = out.results.every((r) => {
    const f = path.join(recvDir, r.name);
    return fs.existsSync(f) && sha256(fs.readFileSync(f)) === r.sha256;
  });
  ck(same, "received bytes = taken bytes (sha256) for every frame");
  const retried = out.results.find((r) => /_0002\.jpg$/.test(r.name));
  ck(a.rFrames < 2 || (retried && retried.attempts >= 2 && retried.status === "OK"), `refused upload retried (frame 2: ${retried ? retried.attempts : 0} attempts)`);
  ck(out.vast_ok >= 1 && vastHits >= 1, `Vast.ai stand-in (${a.rVastS} s per load) reached panel 1 (${out.vast_ok} picture(s), ${vastHits} load(s)) without delaying a frame`);
  ck(out.blur_check.length > 0 && out.blur_check.every((b) => b.secrets_blurred && b.price_readable),
     `e-mail / balance / API key blurred, price per hour readable (${out.vast_marked} element(s) marked)`);
  const tookS = (Date.now() - t0) / 1000;
  console.error("\n[rehearse] results");
  for (const [ok, what] of checks) console.error(`  ${ok ? "PASS" : "FAIL"}  ${what}`);
  const pass = checks.every((c) => c[0]);
  console.error(`[rehearse] ${pass ? "PASS" : "FAIL"} in ${tookS.toFixed(1)} s · frames ${ra.frames} · log ${ra.log} · ` +
                `last dashboard view ${path.join(tmp, "dashboard_final.jpg")}`);
  console.log(JSON.stringify({ rehearse: pass ? "PASS" : "FAIL", interval_s: a.interval, tolerance_s: tol,
    gaps_s: out.gaps.map((g) => +g.toFixed(3)), copy_lag_s: out.results.map((r) => r.lag_s), late: out.late,
    failed: out.failed, copy_delay_s: a.rCopyS, vast_delay_s: a.rVastS, seconds: +tookS.toFixed(1), tmp }));
  return pass;
}

async function main() {
  const a = parseArgs(process.argv);
  if (a.rehearse) process.exit((await rehearse(a)) ? 0 : 1);
  const out = await capture(a);
  process.exit(out.failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });

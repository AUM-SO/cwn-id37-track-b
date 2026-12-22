// VoiceOfCustomer · Live Training Dashboard (track B) · polls /api/state every 2 s (nvidia-smi refreshed <= every 5 s)
// capture.js calls window.hwSetVast(dataUrl, isoUtc) with the latest blurred Vast.ai screenshot and
// window.hwSetCapture(stats) with the timelapse counters (frames · copied · pending · LATE · FAILED).
"use strict";
const POLL_MS = 2000;
const COLORS = { s1: "#3987e5", s2: "#d95926", s3: "#199e70", critical: "#d03b3b", good: "#0ca30c" };
const NS = "http://www.w3.org/2000/svg";
const gpuHist = {};             // index -> [[t_ms, util]]
let lastState = null;

const $ = (id) => document.getElementById(id);
const fmt = (v, d = 3) => (v === null || v === undefined || Number.isNaN(v) ? "-" : Number(v).toFixed(d));
function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}
function text(parent, x, y, s, attrs = {}) {
  const t = el("text", { x, y, ...attrs }, parent);
  t.textContent = s;
  return t;
}
function niceTicks(lo, hi, n = 4) {
  if (!(hi > lo)) { hi = lo + 1; }
  const raw = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(10));
  return out;
}

// one y axis per chart; series = [{name, color, pts:[[x,y]], markers, label}]
function lineChart(svg, series, o = {}) {
  svg.replaceChildren();
  const W = +svg.getAttribute("width"), H = +svg.getAttribute("height");
  const m = { l: 38, r: o.right ?? 52, t: 8, b: 20 };
  const all = series.flatMap((s) => s.pts).filter((p) => p[0] !== null && p[1] !== null);
  if (!all.length) { text(svg, W / 2, H / 2, o.empty || "no data yet", { class: "nodata", "text-anchor": "middle" }); return; }
  let x0 = o.xmin ?? Math.min(...all.map((p) => p[0])), x1 = o.xmax ?? Math.max(...all.map((p) => p[0]));
  if (x1 <= x0) x1 = x0 + 1;
  let y0 = o.ymin ?? Math.min(...all.map((p) => p[1])), y1 = o.ymax ?? Math.max(...all.map((p) => p[1]));
  if (o.ymin === undefined) { const pad = (y1 - y0 || Math.abs(y1) || 1) * 0.08; y0 -= pad; y1 += pad; }
  const yt = niceTicks(y0, y1, 4);
  if (o.ymin === undefined) { y0 = Math.min(y0, yt[0]); }
  const X = (v) => m.l + ((v - x0) / (x1 - x0)) * (W - m.l - m.r);
  const Y = (v) => H - m.b - ((v - y0) / (y1 - y0)) * (H - m.t - m.b);
  for (const v of yt) {
    if (v < y0 || v > y1) continue;
    el("line", { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v), class: "grid" }, svg);
    text(svg, m.l - 4, Y(v) + 3, o.yfmt ? o.yfmt(v) : String(v), { "text-anchor": "end" });
  }
  el("line", { x1: m.l, x2: W - m.r, y1: H - m.b, y2: H - m.b, class: "axis" }, svg);
  for (const v of (o.xtickValues || niceTicks(x0, x1, o.xticks || 4))) {
    if (v < x0 || v > x1) continue;
    text(svg, X(v), H - m.b + 13, o.xfmt ? o.xfmt(v) : String(v), { "text-anchor": "middle" });
  }
  const labels = [];
  for (const s of series) {
    const pts = s.pts.filter((p) => p[0] !== null && p[1] !== null);
    if (!pts.length) continue;
    el("path", { d: pts.map((p, i) => `${i ? "L" : "M"}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(""),
                 class: "line", stroke: s.color }, svg);
    if (s.markers) {
      for (const p of pts) {
        const c = el("circle", { cx: X(p[0]), cy: Y(p[1]), r: 4, fill: s.color, stroke: "#1a1a19", "stroke-width": 2 }, svg);
        el("title", {}, c).textContent = `${s.name}: ${fmt(p[1], 4)} at ${o.xname || "x"} ${p[0]}`;
      }
    }
    const last = pts[pts.length - 1];
    labels.push({ y: Y(last[1]), x: X(last[0]), s, v: last[1] });
  }
  // direct labels at the right end, pushed apart so they never overlap
  labels.sort((a, b) => a.y - b.y);
  for (let i = 1; i < labels.length; i++) if (labels[i].y - labels[i - 1].y < 12) labels[i].y = labels[i - 1].y + 12;
  for (const L of labels) {
    el("rect", { x: W - m.r + 6, y: L.y - 4, width: 8, height: 8, rx: 2, fill: L.s.color }, svg);
    text(svg, W - m.r + 17, L.y + 3, `${L.s.label || L.s.name} ${fmt(L.v, o.vd ?? 3)}`, { class: "lab" });
  }
}

function renderGpus(gpus, utc) {
  const box = $("gpu-rows");
  box.replaceChildren();
  $("gpu-ts").textContent = gpus.length ? `read ${utc.slice(11, 19)} UTC` : "nvidia-smi not available";
  const now = Date.now();
  for (const g of gpus) {
    const color = g.index === 0 ? COLORS.s1 : COLORS.s2;
    (gpuHist[g.index] ||= []).push([now, g.util]);
    gpuHist[g.index] = gpuHist[g.index].filter((p) => now - p[0] <= 300000);
    const memPct = g.mem_total ? (100 * g.mem_used) / g.mem_total : 0;
    const row = document.createElement("div");
    row.className = "gpu";
    row.innerHTML =
      `<div class="name"><span class="key" style="background:${color}"></span><b>GPU ${g.index}</b> ${g.name.replace("NVIDIA ", "")}</div>` +
      `<div class="meter"><div class="lbl"><span>util</span><b>${g.util.toFixed(0)} %</b></div><div class="bar"><i style="width:${g.util}%;background:${color}"></i></div></div>` +
      `<div class="meter"><div class="lbl"><span>memory</span><b>${(g.mem_used / 1024).toFixed(1)} / ${(g.mem_total / 1024).toFixed(1)} GiB</b></div><div class="bar"><i style="width:${memPct}%;background:${color}"></i></div></div>`;
    box.appendChild(row);
  }
  const series = gpus.map((g) => ({ name: `GPU ${g.index}`, color: g.index === 0 ? COLORS.s1 : COLORS.s2,
    pts: gpuHist[g.index].map((p) => [(p[0] - now) / 1000, p[1]]) }));
  lineChart($("gpu-hist"), series, { ymin: 0, ymax: 100, xmin: -300, xmax: 0, right: 74, vd: 0, xtickValues: [-300, -240, -180, -120, -60, 0],
    xfmt: (v) => (v === 0 ? "now" : `${v / 60}m`), empty: "no GPU data" });
}

function renderTrain(t) {
  const L = t.last || {};
  $("train-last").textContent = L.step !== null && L.step !== undefined
    ? `${(L.ts_utc || "").slice(11, 19)} · step ${L.step} · epoch ${fmt(L.epoch, 2)} · loss ${fmt(L.train_loss, 4)} · lr ${L.lr === null ? "-" : Number(L.lr).toExponential(2)}`
    : "train-log.csv not started";
  const val = t.val || [];
  lineChart($("loss"), [
    { name: "train loss", label: "train", color: COLORS.s1, pts: t.train || [] },
    { name: "val loss", label: "val", color: COLORS.s2, pts: val.map((v) => [v[0], v[2]]), markers: true },
  ], { xname: "step", right: 74, empty: "waiting for train-log.csv" });
  lineChart($("metric"), [
    { name: "val macro_f1", label: "macro_f1", color: COLORS.s3, pts: val.map((v) => [v[1], v[3]]), markers: true },
  ], { ymin: 0, ymax: 1, xname: "epoch", right: 96, empty: "waiting for val-log.csv",
       yfmt: (v) => String(v), xtickValues: val.length ? [...new Set(val.map((v) => v[1]))] : undefined });
}

function renderEval(e) {
  const rows = $("eval-rows");
  rows.replaceChildren();
  const total = e.total;
  const ups = new Set();
  [["baseline", "baseline_predictions.jsonl", COLORS.s1], ["trained", "predictions.jsonl", COLORS.s2]].forEach(([k, file, color]) => {
    const r = e[k];
    const done = r ? r.done : 0, errors = r ? r.errors : 0;
    if (r) Object.keys(r.per_upstream).forEach((u) => ups.add(u));
    const pct = total ? Math.min(100, (100 * done) / total) : 0;
    const div = document.createElement("div");
    div.className = "evalrow";
    div.innerHTML =
      `<div class="who"><span class="key" style="background:${color}"></span><b>${k}</b><br><span class="muted" style="font-size:10px">${file}</span></div>` +
      `<div class="bar"><i style="width:${pct}%;background:${color}"></i></div>` +
      `<div class="count">${r ? done : "-"} <small>/ ${total ?? "?"}</small></div>` +
      `<div class="err ${errors ? "bad" : ""}"><span class="dot" style="background:${errors ? COLORS.critical : COLORS.good}"></span>${errors ? "⚠ " : ""}errors ${r ? errors : "-"}</div>`;
    rows.appendChild(div);
  });
  const list = [...ups].sort();
  const t = $("ups");
  if (!list.length) { t.innerHTML = `<tr><td class="muted">no answers yet</td></tr>`; return; }
  const short = (u) => u.replace("127.0.0.1:", ":");
  const labs = ["pos", "neu", "neg", "q", "other"];
  t.innerHTML = `<tr><th>file</th>${list.map((u) => `<th>${short(u)}</th>`).join("")}${labs.map((l, i) => `<th class="${i ? "" : "sep"}">${l}</th>`).join("")}</tr>` +
    ["baseline", "trained"].map((k) => `<tr><td>${k}</td>${list.map((u) => `<td>${e[k] ? (e[k].per_upstream[u] || 0) : "-"}</td>`).join("")}` +
      `${labs.map((l, i) => `<td class="${i ? "" : "sep"}">${e[k] && e[k].labels ? e[k].labels[l] : "-"}</td>`).join("")}</tr>`).join("");
}

async function poll() {
  try {
    const r = await fetch("/api/state", { cache: "no-store" });
    const s = await r.json();
    lastState = s;
    $("tag").textContent = s.tag || "-";
    $("nonce").textContent = s.nonce || "-";
    $("sha").textContent = s.evidence_sha || "-";
    $("phase").textContent = s.phase || "-";
    $("demo").hidden = !s.demo;
    renderGpus(s.gpus || [], s.utc);
    renderTrain(s.train || {});
    renderEval(s.eval || {});
    document.body.dataset.updated = s.utc;
    document.body.dataset.phase = s.phase || "";
  } catch (err) {
    document.body.dataset.error = String(err);
  }
}

function tick() {
  $("clock").textContent = new Date().toISOString().slice(11, 19) + " UTC";
}

window.hwSetVast = function (dataUrl, isoUtc) {
  const img = $("vast-img");
  img.src = dataUrl;
  img.style.display = "block";
  $("vast-empty").style.display = "none";
  $("vast-ts").textContent = `captured ${isoUtc.slice(11, 19)} UTC · email / balance / API key blurred`;
};

window.hwSetCapture = function (c) {
  const bad = (c.late || 0) + (c.failed || 0);
  const box = $("cap-status");
  box.className = `capline${bad ? " bad" : ""}`;
  box.innerHTML = `timelapse <b>${c.phase}</b> · frames <b>${c.frames}</b> · copied <b>${c.copied}</b> · pending ${c.pending}` +
    ` · <span class="${c.late ? "warn" : ""}">${c.late ? "⚠ " : ""}late ${c.late}</span> · <span class="${c.failed ? "warn" : ""}">${c.failed ? "⚠ " : ""}failed ${c.failed}</span>` +
    ` · skipped slots ${c.skipped}` + (c.vast_age_s !== null && c.vast_age_s !== undefined ? ` · Vast.ai picture ${c.vast_age_s}s old` : "");
};

tick();
setInterval(tick, 250);
poll();
setInterval(poll, POLL_MS);

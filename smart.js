import { inkColor, makeAnalyzer } from "./layout.js";
// smart.js - optional "smart" engine (Gemini vision + text). Fast, accurate, and it paints only the text areas of an image.
// The key stays on this device (localStorage). Text/images are sent to Google ONLY when this engine is selected.
const KEY = "hub_tr_gemini_key";
const MODEL_KEY = "hub_tr_gemini_model";
const DEFAULT_MODEL = "gemini-flash-latest"; // alias that follows the current Flash model; can be overridden in localStorage
const NAMES = { ar: "Arabic (Modern Standard)", en: "English", es: "Spanish", it: "Italian", fr: "French", de: "German" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const getKey = () => { try { return localStorage.getItem(KEY) || ""; } catch (e) { return ""; } };
export const setKey = (k) => { try { k ? localStorage.setItem(KEY, k.trim()) : localStorage.removeItem(KEY); } catch (e) {} };
export const hasKey = () => !!getKey();
const model = () => { try { return localStorage.getItem(MODEL_KEY) || DEFAULT_MODEL; } catch (e) { return DEFAULT_MODEL; } };

async function call(parts, schema, retries = 3, fast = false) {
  const body = { contents: [{ role: "user", parts }], generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: schema } };
  if (fast) body.generationConfig.thinkingConfig = { thinkingBudget: 0 }; // reading a picture does not need long thinking: 3-10x faster
  let last = null;
  for (let a = 0; a <= retries; a++) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model()}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": getKey() },
        body: JSON.stringify(body),
      });
      if (r.status === 429 || r.status >= 500) { last = new Error("HTTP " + r.status + " (busy, or the free-tier limit was reached)"); await sleep(900 * (a + 1) * (a + 1)); continue; }
      if (!r.ok) {
        let m = "";
        try { m = (await r.json()).error.message; } catch (e) {}
        if (r.status === 400 && body.generationConfig.thinkingConfig && /think/i.test(m)) { delete body.generationConfig.thinkingConfig; a--; continue; } // this model cannot switch thinking off
        const e = new Error(`Gemini ${r.status}: ${m}`.slice(0, 220));
        e.fatal = true;
        throw e;
      }
      const j = await r.json();
      const t = ((j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || []).map((p) => p.text || "").join("");
      return JSON.parse(t.replace(/^\s*```(?:json)?|```\s*$/g, "").trim());
    } catch (e) {
      if (e.fatal) throw e;
      last = e;
      await sleep(400);
    }
  }
  throw last || new Error("Connection failed");
}

// texts -> translations (null where a sentence failed). Batched, 3 requests in parallel.
export async function translateTexts(list, src, tgt, onTick) {
  const out = new Array(list.length).fill(null);
  const batches = [];
  let cur = [], chars = 0;
  list.forEach((s, i) => {
    if (cur.length && (cur.length >= 40 || chars + s.length > 5000)) { batches.push(cur); cur = []; chars = 0; }
    cur.push(i); chars += s.length;
  });
  if (cur.length) batches.push(cur);
  const schema = { type: "ARRAY", items: { type: "STRING" } };
  let done = 0, next = 0, fatal = null;
  const run = async () => {
    while (next < batches.length && !fatal) {
      const g = batches[next++];
      const prompt =
        `Translate each item from ${NAMES[src]} to ${NAMES[tgt]}. The items come from one document (often university lecture slides): translate the meaning, not word by word, use the standard technical terms of the field consistently, keep acronyms, and never skip or merge an item. Be accurate and natural; keep numbers, names, code and formatting. ` +
        `Return a JSON array of exactly ${g.length} strings in the same order, nothing else.\n` + JSON.stringify(g.map((i) => list[i]));
      try {
        let res = await call([{ text: prompt }], schema);
        if (!Array.isArray(res) || res.length !== g.length) res = await call([{ text: prompt }], schema, 1);
        if (Array.isArray(res) && res.length === g.length) g.forEach((i, k) => { const s = String(res[k] || "").trim(); out[i] = s || null; });
      } catch (e) {
        if (e.fatal) fatal = e;
      }
      done += g.length;
      onTick && onTick(Math.min(done, list.length), list.length);
    }
  };
  await Promise.all([run(), run(), run()]);
  if (fatal) throw fatal;
  return out;
}

// canvas -> [{ box_2d:[ymin,xmin,ymax,xmax] (0-1000), text, translation }]
export async function readAndTranslate(canvas, src, tgt) {
  const k = Math.min(1, 1800 / Math.max(canvas.width, canvas.height));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(canvas.width * k));
  c.height = Math.max(1, Math.round(canvas.height * k));
  c.getContext("2d").drawImage(canvas, 0, 0, c.width, c.height);
  const b64 = c.toDataURL("image/jpeg", 0.88).split(",")[1];
  c.width = c.height = 0;
  const schema = {
    type: "ARRAY",
    items: {
      type: "OBJECT",
      properties: { box_2d: { type: "ARRAY", items: { type: "INTEGER" } }, container_2d: { type: "ARRAY", items: { type: "INTEGER" } }, text: { type: "STRING" }, translation: { type: "STRING" } },
      required: ["box_2d", "text", "translation"],
    },
  };
  const prompt =
    `Find every piece of readable text in this image (labels, captions, paragraphs, titles, axis names, arrow names, copyright lines). ` +
    `If the image is a diagram, flowchart, DFD, UML, chart or schematic, give EACH label as its own entry (never merge labels of different shapes or arrows). ` +
    `Give EACH printed line of a paragraph or list its own entry: first translate the whole sentence, then give every line its own part of that translation. Only a label wrapped inside one shape is ONE entry. For each entry give box_2d = [ymin, xmin, ymax, xmax] normalized 0-1000, drawn tightly around the original text only, ` +
    `the exact original text, and its accurate natural translation from ${NAMES[src]} to ${NAMES[tgt]} (short and compact for labels, so it fits next to the drawing). ` +
    `When the text sits INSIDE a shape of the drawing (circle, box, bubble, table cell, button) also give container_2d = [ymin, xmin, ymax, xmax] of that whole shape; otherwise leave container_2d empty. ` +
    `Include rotated (vertical) axis titles, with a box around the whole vertical text. Arrows, lines and curves are NOT text: never report them or invent symbols for them. ` +
    `Skip text that is already in ${NAMES[tgt]}, pure numbers, math symbols and logos. Return a JSON array; return [] if there is no text.`;
  const res = await call([{ text: prompt }, { inline_data: { mime_type: "image/jpeg", data: b64 } }], schema, 3, true);
  return (Array.isArray(res) ? res : []).filter(
    (r) => r && Array.isArray(r.box_2d) && r.box_2d.length === 4 && r.box_2d.every((n) => Number.isFinite(+n)) && (r.translation || "").trim()
  );
}

function sample(ctx, x, y, w, h, W, H, m = 5) {
  const x0 = Math.max(0, x - m), y0 = Math.max(0, y - m), x1 = Math.min(W, x + w + m), y1 = Math.min(H, y + h + m);
  const data = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
  const bw = x1 - x0;
  const ring = [[], [], []];
  const inner = [];
  for (let j = 0; j < y1 - y0; j += 1) {
    for (let i = 0; i < bw; i += 1) {
      const px = x0 + i, py = y0 + j;
      const o = (j * bw + i) * 4;
      const inBox = px >= x && px < x + w && py >= y && py < y + h;
      if (!inBox) { ring[0].push(data[o]); ring[1].push(data[o + 1]); ring[2].push(data[o + 2]); }
      else if (((i + j) & 3) === 0) inner.push([data[o], data[o + 1], data[o + 2]]);
    }
  }
  const med = (a) => { if (!a.length) return 255; const s = a.slice().sort((p, q) => p - q); return s[s.length >> 1]; };
  const bg = [med(ring[0]), med(ring[1]), med(ring[2])];
  const spread = (a) => { if (a.length < 2) return 0; const s = a.slice().sort((p, q) => p - q); return s[Math.floor(s.length * 0.9)] - s[Math.floor(s.length * 0.1)]; };
  const flat = Math.max(spread(ring[0]), spread(ring[1]), spread(ring[2])) < 26;
  const dist = (p) => Math.abs(p[0] - bg[0]) + Math.abs(p[1] - bg[1]) + Math.abs(p[2] - bg[2]);
  inner.sort((p, q) => dist(q) - dist(p));
  const top = inner.slice(0, Math.max(1, Math.floor(inner.length * 0.08)));
  let fg = top.length ? [0, 1, 2].map((c) => Math.round(top.reduce((s, p) => s + p[c], 0) / top.length)) : [0, 0, 0];
  const lum = (c) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
  if (Math.abs(lum(fg) - lum(bg)) < 90) fg = lum(bg) > 140 ? [20, 24, 36] : [245, 247, 252];
  return { bg: `rgb(${bg.join(",")})`, bgv: bg, fg: `rgb(${fg.join(",")})`, flat };
}

function wrap(ctx, text, maxW) {
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const w of words) {
    const t = line ? line + " " + w : w;
    if (line && ctx.measureText(t).width > maxW) { lines.push(line); line = w; } else line = t;
  }
  if (line) lines.push(line);
  return lines;
}

// paints ONLY inside each text box: a patch in the local background colour, then the translation. Everything else stays untouched.
export function paint(canvas, regions, tgt, fontStack) {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const W = canvas.width, H = canvas.height;
  const rtl = tgt === "ar";
  let n = 0;
  for (const r of regions) {
    let [y0, x0, y1, x1] = r.box_2d.map(Number);
    x0 = (x0 / 1000) * W; x1 = (x1 / 1000) * W; y0 = (y0 / 1000) * H; y1 = (y1 / 1000) * H;
    if (!(x1 > x0 && y1 > y0)) continue;
    const pad = Math.max(2, Math.round(Math.min(x1 - x0, y1 - y0) * 0.08));
    const x = Math.max(0, Math.floor(x0 - pad)), y = Math.max(0, Math.floor(y0 - pad));
    const w = Math.min(W - x, Math.ceil(x1 - x0 + pad * 2)), h = Math.min(H - y, Math.ceil(y1 - y0 + pad * 2));
    if (w < 6 || h < 6) continue;
    const { bg, fg, flat } = sample(ctx, x, y, w, h, W, H);
    ctx.save();
    ctx.globalAlpha = flat ? 1 : 0.9;
    ctx.fillStyle = bg;
    ctx.fillRect(x, y, w, h);
    ctx.restore();
    const text = String(r.translation).trim();
    ctx.direction = rtl ? "rtl" : "ltr";
    ctx.fillStyle = fg;
    ctx.textBaseline = "top";
    let size = Math.min(h * 0.9, 72), lines = [], lh = 0;
    for (; size >= 8; size *= 0.92) {
      ctx.font = `500 ${size}px ${fontStack}`;
      lines = wrap(ctx, text, w - 4);
      lh = size * 1.22;
      if (lines.length * lh <= h * 1.04 && lines.every((l) => ctx.measureText(l).width <= w - 2)) break;
    }
    const top = y + Math.max(0, (h - lines.length * lh) / 2);
    const center = lines.length <= 2;
    ctx.textAlign = center ? "center" : rtl ? "right" : "left";
    const tx = center ? x + w / 2 : rtl ? x + w - 2 : x + 2;
    lines.forEach((l, i) => ctx.fillText(l, tx, top + i * lh));
    n++;
  }
  ctx.direction = "ltr";
  ctx.textAlign = "left";
  return n;
}

function inkRatio(ctx, x, y, w, h, bg) {
  if (w < 1 || h < 1) return 1;
  const d = ctx.getImageData(x, y, w, h).data;
  let n = 0, tot = 0;
  for (let i = 0; i < d.length; i += 16) {
    tot++;
    if (Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 50) n++;
  }
  return tot ? n / tot : 1;
}
function medianColor(ctx, x, y, w, h) {
  const d = ctx.getImageData(x, y, Math.max(1, w), Math.max(1, h)).data;
  const ch = [[], [], []];
  for (let i = 0; i < d.length; i += 16) { ch[0].push(d[i]); ch[1].push(d[i + 1]); ch[2].push(d[i + 2]); }
  const med = (a) => (a.length ? a.sort((p, q) => p - q)[a.length >> 1] : 255);
  return [med(ch[0]), med(ch[1]), med(ch[2])];
}
const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

// the ORIGINAL text stays; the translation goes in the best free spot next to it (below, above, right, left), never cutting the picture.
// If a block is at the bottom edge the picture is extended downward. Returns the canvas to use (may be a new, taller one).
// regions: [{ box_2d:[ymin,xmin,ymax,xmax] 0-1000, text, translation, lines? }]
export function paintUnder(canvasIn, regions, tgt, fontStack) {
  // small pictures are enlarged first (up to 2x) so there is more room around every label; boxes are relative, so nothing moves
  let canvas = canvasIn;
  const mx = Math.max(canvas.width, canvas.height);
  let k = mx < 1800 ? Math.min(2, 1800 / mx) : 1;
  k = Math.min(k, Math.sqrt(16e6 / Math.max(1, canvas.width * canvas.height)));
  if (k > 1.1) {
    const c = document.createElement("canvas");
    c.width = Math.round(canvas.width * k);
    c.height = Math.round(canvas.height * k);
    const x = c.getContext("2d");
    x.imageSmoothingEnabled = true;
    x.imageSmoothingQuality = "high";
    x.drawImage(canvasIn, 0, 0, c.width, c.height);
    canvasIn.width = canvasIn.height = 0;
    canvas = c;
  }
  const W = canvas.width, H0 = canvas.height;
  const ctx0 = canvas.getContext("2d", { willReadFrequently: true });
  const rtl = tgt === "ar";
  const used = [];
  const plan = [];
  let extra = 0;
  for (const r of regions) {
    let [y0, x0, y1, x1] = r.box_2d.map(Number);
    x0 = Math.max(0, (x0 / 1000) * W); x1 = Math.min(W, (x1 / 1000) * W); y0 = Math.max(0, (y0 / 1000) * H0); y1 = Math.min(H0, (y1 / 1000) * H0);
    const w = x1 - x0, h = y1 - y0;
    if (!(w > 6 && h > 6)) continue;
    if (h > H0 * 0.4 || w * h > 0.35 * W * H0) continue; // too big to be a label: a recognition mistake
    const text = String(r.translation).trim();
    const chars = String(r.text || text).length;
    const nOrig = r.lines > 0 ? r.lines : Math.max(1, Math.round(Math.sqrt(0.5 * Math.max(chars, 1) * h / w)));
    const f0 = Math.max(10, Math.min((h / nOrig) * 0.66, 60));
    const maxW = Math.min(W - 4, Math.max(w * 1.15, f0 * 8));
    ctx0.direction = rtl ? "rtl" : "ltr";
    const lay = (width) => {
      let f = f0, lines = [];
      for (; f >= 9; f *= 0.93) {
        ctx0.font = `500 ${f}px ${fontStack}`;
        lines = wrap(ctx0, text, width - 4);
        if (lines.every((l) => ctx0.measureText(l).width <= width - 2)) break;
      }
      return { f, lines, lh: f * 1.22, T: Math.ceil(lines.length * f * 1.22 + 4) };
    };
    const bgv = sample(ctx0, Math.floor(x0), Math.floor(y0), Math.ceil(w), Math.ceil(h), W, H0).bgv;
    const cands = [];
    const main = lay(maxW);
    const cx = Math.round(Math.min(Math.max(2, (x0 + x1) / 2 - maxW / 2), W - maxW - 2));
    cands.push({ ...main, x: cx, y: Math.round(y1 + 3), w: Math.round(maxW), below: true });
    cands.push({ ...main, x: cx, y: Math.round(y0 - 3 - main.T), w: Math.round(maxW) });
    cands.push({ ...main, x: cx, y: Math.round(y1 + 3 + main.T * 0.6), w: Math.round(maxW) });
    cands.push({ ...main, x: cx, y: Math.round(y1 + 3 + main.T * 1.2), w: Math.round(maxW) });
    const rw = Math.min(maxW, W - x1 - 8);
    if (rw >= f0 * 6) { const L = lay(rw); cands.push({ ...L, x: Math.round(x1 + 6), y: Math.round(y0), w: Math.round(rw) }); }
    const lw = Math.min(maxW, x0 - 8);
    if (lw >= f0 * 6) { const L = lay(lw); cands.push({ ...L, x: Math.round(x0 - 8 - lw), y: Math.round(y0), w: Math.round(lw) }); }
    let pick = null, best = null;
    for (const c of cands) {
      const rect = { x: c.x, y: c.y, w: c.w, h: c.T };
      if (c.below && rect.y + rect.h > H0 && rect.y <= H0 && rect.x >= 0 && rect.x + rect.w <= W && !used.some((u) => hit(u, rect))) {
        // the label is at the bottom edge: the picture grows downward and the translation goes right under the label
        extra = Math.max(extra, rect.y + rect.h - H0 + 4);
        pick = { c, rect, patch: false };
        break;
      }
      const inside = rect.x >= 0 && rect.x + rect.w <= W && rect.y >= 0 && rect.y + rect.h <= H0;
      if (!inside || used.some((u) => hit(u, rect))) continue;
      const ink = inkRatio(ctx0, rect.x, rect.y, rect.w, rect.h, medianColor(ctx0, rect.x, rect.y, rect.w, rect.h)); // against the spot's own background (empty grey areas count as free)
      if (ink < 0.03) { pick = { c, rect, patch: false }; break; }
      if (!best || ink < best.ink) best = { c, rect, ink };
    }
    if (!pick) {
      const b = cands[0];
      if (b.y + b.T > H0) {
        extra = Math.max(extra, b.y + b.T - H0 + 4);
        pick = { c: b, rect: { x: b.x, y: b.y, w: b.w, h: b.T }, patch: false };
      } else if (best) pick = { c: best.c, rect: best.rect, patch: true };
      else pick = { c: b, rect: { x: b.x, y: b.y, w: b.w, h: b.T }, patch: true };
    }
    used.push(pick.rect);
    plan.push({ spot: pick.rect, patch: pick.patch, lines: pick.c.lines, f: pick.c.f, lh: pick.c.lh });
  }
  let canvasOut = canvas;
  if (extra > 0) {
    extra = Math.min(Math.ceil(extra), Math.ceil(H0 * 0.5));
    const c2 = document.createElement("canvas");
    c2.width = W;
    c2.height = H0 + extra;
    const x2 = c2.getContext("2d", { willReadFrequently: true });
    x2.drawImage(canvas, 0, 0);
    x2.fillStyle = pageColour(canvas, W, H0); x2.fillRect(0, H0, W, extra); // the new strip has the page's own colour
    canvas.width = canvas.height = 0;
    canvasOut = c2;
  }
  const ctx = canvasOut.getContext("2d", { willReadFrequently: true });
  const HH = canvasOut.height;
  for (const p of plan) {
    const { spot, lines, f, lh } = p;
    const sw = Math.min(spot.w, W - spot.x);
    const sh = Math.min(spot.h, HH - spot.y);
    if (sw < 4 || sh < 4) continue;
    const s = sample(ctx, spot.x, spot.y, sw, sh, W, HH);
    if (p.patch) {
      ctx.save();
      ctx.globalAlpha = 0.93;
      ctx.fillStyle = s.bg;
      ctx.fillRect(spot.x, spot.y, sw, sh);
      ctx.restore();
    }
    const light = 0.299 * s.bgv[0] + 0.587 * s.bgv[1] + 0.114 * s.bgv[2] > 140;
    ctx.fillStyle = light ? "rgb(30,85,150)" : "rgb(150,195,255)";
    ctx.direction = rtl ? "rtl" : "ltr";
    ctx.font = `500 ${f}px ${fontStack}`;
    ctx.textBaseline = "top";
    ctx.textAlign = "center";
    lines.forEach((l, i) => ctx.fillText(l, spot.x + sw / 2, spot.y + 2 + i * lh));
  }
  ctx.direction = "ltr";
  ctx.textAlign = "left";
  return canvasOut;
}

// ---------------------------------------------------------------------------------------------------------------------
// paintBeside: the drawing is NEVER cut, stretched or painted over. Every label keeps its original text; its translation is
// written in the nearest EMPTY spot (below, above, right, left, corners, then a little further). Empty = no lines, shapes or text
// there, found with an "edge map" (integral image) so each check costs almost nothing. A label with no empty place around it gets a
// small number, and the numbered list is written in a strip added under the picture. Returns the canvas (taller if a strip was added).
// regions: [{ box_2d:[ymin,xmin,ymax,xmax] 0-1000, container_2d?, text, translation, lines? }]
// opts.keepSize: do not enlarge small pictures (used for PDF pages, whose size is tied to the page)
// ---------------------------------------------------------------------------------------------------------------------
// the frame around a label: a dark line on all four sides, close by, with enough height for a second line
function boxOf(ctx, t, W, H) {
  // a 3px band, so a slightly slanted hand-drawn frame still counts as one line
  const dark = (x, y, w, h) => {
    const flat = h === 1;
    if (flat) { y -= 1; h = 3; } else { x -= 1; w = 3; }
    if (x < 0 || y < 0 || x + w > W || y + h > H) return false;
    const d = ctx.getImageData(x, y, w, h).data;
    const len = flat ? w : h, on = new Uint8Array(len);
    for (let i = 0; i < w * h; i++) if (d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114 < 130) on[flat ? i % w : Math.floor(i / w)] = 1;
    return on.reduce((n, v) => n + v, 0) > len * 0.9;
  };
  const x0 = Math.floor(t.x0), x1 = Math.ceil(t.x1), y0 = Math.floor(t.y0), y1 = Math.ceil(t.y1), w = x1 - x0, h = y1 - y0;
  const find = (from, step, max, test) => { for (let k = 1; k <= max; k++) if (test(from + step * k)) return from + step * k; return null; };
  const top = find(y0, -1, h * 2, (y) => dark(x0, y, w, 1)), bot = find(y1, 1, h * 2, (y) => dark(x0, y, w, 1));
  if (top === null || bot === null || bot - top < h * 1.9) return null;
  const left = find(x0, -1, Math.max(w, h * 6), (x) => dark(x, y0, 1, h)), right = find(x1, 1, Math.max(w, h * 6), (x) => dark(x, y0, 1, h));
  if (left === null || right === null) return null;
  return { x0: left + 3, y0: top + 3, x1: right - 3, y1: bot - 3 };
}
function busyMap(ctx, W, H) {
  const G = 2, gw = Math.ceil(W / G), gh = Math.ceil(H / G);
  const d = ctx.getImageData(0, 0, W, H).data;
  const L = (x, y) => { const o = (y * W + x) * 4; return d[o] * 0.299 + d[o + 1] * 0.587 + d[o + 2] * 0.114; };
  const I = new Int32Array((gw + 1) * (gh + 1));
  for (let j = 0; j < gh; j++) {
    let run = 0;
    const y = Math.min(H - 1, j * G), yu = Math.max(0, y - 1);
    for (let i = 0; i < gw; i++) {
      const x = Math.min(W - 1, i * G), xl = Math.max(0, x - 1);
      const l = L(x, y);
      if (Math.abs(l - L(xl, y)) + Math.abs(l - L(x, yu)) > 36) run++;
      I[(j + 1) * (gw + 1) + i + 1] = I[j * (gw + 1) + i + 1] + run;
    }
  }
  // share of edge pixels inside a pixel rectangle (0 = completely empty)
  return (x0, y0, x1, y1) => {
    const a = Math.max(0, Math.floor(x0 / G)), b = Math.max(0, Math.floor(y0 / G));
    const c = Math.min(gw, Math.ceil(x1 / G)), e = Math.min(gh, Math.ceil(y1 / G));
    if (c <= a || e <= b) return 0;
    return (I[e * (gw + 1) + c] - I[b * (gw + 1) + c] - I[e * (gw + 1) + a] + I[b * (gw + 1) + a]) / ((c - a) * (e - b));
  };
}

export function paintBeside(canvasIn, regions, tgt, fontStack, opts = {}) {
  let canvas = canvasIn;
  if (!opts.keepSize) {
    const mx = Math.max(canvas.width, canvas.height);
    let k = mx < 1800 ? Math.min(2, 1800 / mx) : 1;
    k = Math.min(k, Math.sqrt(16e6 / Math.max(1, canvas.width * canvas.height)));
    if (k > 1.1) {
      const c = document.createElement("canvas");
      c.width = Math.round(canvas.width * k);
      c.height = Math.round(canvas.height * k);
      const x = c.getContext("2d");
      x.imageSmoothingEnabled = true;
      x.imageSmoothingQuality = "high";
      x.drawImage(canvasIn, 0, 0, c.width, c.height);
      canvasIn.width = canvasIn.height = 0;
      canvas = c;
    }
  }
  const W = canvas.width, H0 = canvas.height;
  const ctx0 = canvas.getContext("2d", { willReadFrequently: true });
  const rtl = tgt === "ar";
  const busy = busyMap(ctx0, W, H0);
  const fmin = Math.max(9, W * 0.0085);

  // 1) the labels: text box, the shape around it (if the AI gave one), size of the writing
  const labs = [];
  for (const r of regions) {
    const norm = (b) => { let [y0, x0, y1, x1] = b.map(Number); return { x0: Math.max(0, (x0 / 1000) * W), x1: Math.min(W, (x1 / 1000) * W), y0: Math.max(0, (y0 / 1000) * H0), y1: Math.min(H0, (y1 / 1000) * H0) }; };
    const t = norm(r.box_2d);
    const w = t.x1 - t.x0, h = t.y1 - t.y0;
    if (!(w > 6 && h > 6)) continue;
    if (h > H0 * 0.4 || w * h > 0.35 * W * H0) continue; // too big to be a label: a recognition mistake
    let a = { ...t };
    if (Array.isArray(r.container_2d) && r.container_2d.length === 4 && r.container_2d.every((n) => Number.isFinite(+n))) {
      const c = norm(r.container_2d);
      const cw = c.x1 - c.x0, ch = c.y1 - c.y0;
      const holds = c.x0 <= t.x0 + 4 && c.x1 >= t.x1 - 4 && c.y0 <= t.y0 + 4 && c.y1 >= t.y1 - 4;
      if (holds && cw * ch < 0.3 * W * H0 && cw < 0.7 * W && ch < 0.5 * H0) a = c; // the translation goes OUTSIDE the shape, not on top of it
    }
    const text = String(r.translation).trim();
    const chars = String(r.text || text).length;
    const nOrig = r.lines > 0 ? r.lines : Math.max(1, Math.round(Math.sqrt(0.5 * Math.max(chars, 1) * h / w)));
    const f0 = Math.max(fmin, Math.min((h / nOrig) * 0.83, 56)); // ~ the SAME size as the original writing (line pitch x 0.83)
    const color = inkColor(ctx0.getImageData(Math.floor(t.x0), Math.floor(t.y0), Math.ceil(w), Math.ceil(h)).data); // read before anything is painted
    labs.push({ t, a, text, f0, w, h, color, under: r.under });
  }
  labs.sort((p, q) => p.t.y0 - q.t.y0 || p.t.x0 - q.t.x0);
  const pad = 3;
  const avoid = [];
  for (const l of labs) {
    avoid.push({ x0: l.t.x0 - pad, y0: l.t.y0 - pad, x1: l.t.x1 + pad, y1: l.t.y1 + pad });
    if (l.a !== undefined && (l.a.x0 < l.t.x0 - 4 || l.a.x1 > l.t.x1 + 4 || l.a.y0 < l.t.y0 - 4 || l.a.y1 > l.t.y1 + 4)) l.hasShape = true;
  }
  const hit = (A, B) => A.x0 < B.x1 && B.x0 < A.x1 && A.y0 < B.y1 && B.y0 < A.y1;

  // 2) every label: all candidate spots around it, the emptiest and nearest wins
  const placed = [];
  const legend = [];
  let extNeed = 0;
  // one oversized box (a bad reading) must not produce giant writing
  const sizes = labs.map((l) => l.f0).sort((p, q) => p - q);
  if (sizes.length > 3) for (const l of labs) l.f0 = Math.min(l.f0, sizes[sizes.length >> 1] * 1.6);
  for (const l of labs) if (l.f0 > W * 0.026) l.f0 = Math.max(W * 0.022, l.f0 * 0.55); // a big heading: smaller, so it sits under it and not inside the drawing
  // writing on a strongly coloured fill is inside a shape: nothing is written next to it there, it goes to the list
  const coloured = (b) => {
    const d = ctx0.getImageData(Math.floor(b.x0), Math.floor(b.y0), Math.max(1, Math.floor(b.x1 - b.x0)), Math.max(1, Math.floor(b.y1 - b.y0))).data;
    let n = 0, all = 0;
    for (let i = 0; i < d.length; i += 16, all++) if (Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]) > 70) n++;
    return n > all * 0.5;
  };
  labs.forEach((l, idx) => {
    ctx0.direction = rtl ? "rtl" : "ltr";
    const lay = (width, f) => {
      let lines = [], ff = f;
      for (; ff >= fmin * 0.9; ff *= 0.94) {
        ctx0.font = `500 ${ff}px ${fontStack}`;
        lines = wrap(ctx0, l.text, width - 4);
        if (lines.every((s) => ctx0.measureText(s).width <= width - 2)) break;
      }
      let ww = 0;
      for (const s of lines) ww = Math.max(ww, ctx0.measureText(s).width);
      return { f: ff, lines, lh: ff * 1.2, w: Math.ceil(Math.min(width, ww + 6)), h: Math.ceil(lines.length * ff * 1.2 + 4) };
    };
    // "under" (the copyright notice): ONE small line centred right below the original, nowhere else
    if (l.under) {
      const maxW = Math.min(W - 8, l.w * 1.2);
      let f = l.f0, tw = 0;
      for (; ; f *= 0.95) {
        ctx0.font = `500 ${f}px ${fontStack}`;
        tw = ctx0.measureText(l.text).width;
        if (tw <= maxW - 6 || f <= 8) break;
      }
      const w = Math.ceil(tw + 6), h = Math.ceil(f * 1.2 + 4);
      const x0 = Math.max(2, Math.min(W - w - 2, (l.t.x0 + l.t.x1) / 2 - w / 2));
      const R = { x0, y0: l.t.y1 + 1, x1: x0 + w, y1: l.t.y1 + 1 + h };
      placed.push(R);
      l.out = { R, L: { f, lines: [l.text], lh: f * 1.2, w, h } };
      return;
    }
    // in place (pictures): the original word is replaced by its translation INSIDE the same box/shape, same size and colour, only on a plain background
    if (opts.inPlace) {
      const T = l.t, C = l.hasShape ? l.a : null;
      const px = Math.max(2, l.h * 0.12);
      let R, bgc, fgc, room, ok = false;
      if (C) {
        // a box around the word: its inside is repainted in the box's own colour (the frame itself is never touched)
        R = { x0: C.x0 + 3, y0: C.y0 + 3, x1: C.x1 - 3, y1: C.y1 - 3 };
        if (R.x1 - R.x0 > 8 && R.y1 - R.y0 > 8) {
          const m = medianColor(ctx0, Math.floor(R.x0), Math.floor(R.y0), Math.floor(R.x1 - R.x0), Math.floor(R.y1 - R.y0));
          ok = inkRatio(ctx0, Math.floor(R.x0), Math.floor(R.y0), Math.floor(R.x1 - R.x0), Math.floor(R.y1 - R.y0), m) <= 0.4;
          const sm = sample(ctx0, Math.floor(T.x0), Math.floor(T.y0), Math.ceil(T.x1 - T.x0), Math.ceil(T.y1 - T.y0), W, H0, 1);
          bgc = `rgb(${m.join(",")})`; fgc = sm.fg; room = R;
        }
      } else {
        R = { x0: Math.max(0, T.x0 - px), y0: Math.max(0, T.y0 - px), x1: Math.min(W, T.x1 + px), y1: Math.min(H0, T.y1 + px) };
        const sm = sample(ctx0, Math.floor(R.x0), Math.floor(R.y0), Math.ceil(R.x1 - R.x0), Math.ceil(R.y1 - R.y0), W, H0, 2);
        ok = sm.flat; bgc = sm.bg; fgc = sm.fg;
        room = { x0: Math.max(2, T.x0 - l.h * 0.6), x1: Math.min(W - 2, T.x1 + l.h * 0.6), y0: R.y0, y1: R.y1 };
      }
      if (ok) {
        const maxW = Math.max(R.x1 - R.x0, room.x1 - room.x0), maxH = Math.max(R.y1 - R.y0, room.y1 - room.y0);
        let L = null;
        for (let f = l.f0; f >= l.f0 * 0.72 && f >= fmin * 0.9; f *= 0.94) {
          ctx0.font = `600 ${f}px ${fontStack}`;
          const lines = wrap(ctx0, l.text, maxW - 4);
          const ww = Math.max(...lines.map((s) => ctx0.measureText(s).width));
          if (ww <= maxW - 2 && lines.length * f * 1.2 + 2 <= maxH) { L = { f, lines, lh: f * 1.2, w: Math.ceil(ww + 6), h: Math.ceil(lines.length * f * 1.2 + 2) }; break; }
        }
        if (L) {
          const cxm = C ? (C.x0 + C.x1) / 2 : (T.x0 + T.x1) / 2, cym = C ? (C.y0 + C.y1) / 2 : (T.y0 + T.y1) / 2;
          const F = { x0: Math.max(2, Math.min(W - 2 - L.w, cxm - L.w / 2)), y0: Math.max(0, cym - L.h / 2), x1: 0, y1: 0 };
          F.x1 = F.x0 + L.w; F.y1 = F.y0 + L.h;
          const U = C ? R : { x0: Math.min(F.x0, R.x0), y0: Math.min(F.y0, R.y0), x1: Math.max(F.x1, R.x1), y1: Math.max(F.y1, R.y1) };
          // the part of the patch beyond the original text must be empty AND the same colour as the background (never a white patch on a coloured page)
          const bgArr = bgc.match(/\d+/g).map(Number);
          const extra = C ? [] : [[U.x0, U.y0, R.x0, U.y1], [R.x1, U.y0, U.x1, U.y1], [R.x0, U.y0, R.x1, R.y0], [R.x0, R.y1, R.x1, U.y1]];
          const clean = extra.every(([a, b, c, d]) => {
            if (c - a < 2 || d - b < 2) return true;
            if (busy(a, b, c, d) >= 0.02) return false;
            return inkRatio(ctx0, Math.floor(a), Math.floor(b), Math.floor(c - a), Math.floor(d - b), bgArr) <= 0.06; // no pixel of another colour (page edge, line, text)
          });
          const clash = avoid.some((o, k) => k !== idx && hit(U, o)) || placed.some((p) => hit(U, p));
          if (clean && !clash) { l.inplace = { U, F, L, bg: bgc, fg: fgc }; placed.push(U); return; }
        }
      }
    }
    l.box = boxOf(ctx0, l.t, W, H0);
    // frame detection failed but the reader gave the shape around the word: use that shape (if it has room for a second line)
    if (!l.box && l.hasShape && l.a.y1 - l.a.y0 >= l.h * 1.9 && !coloured(l.a)) l.box = { x0: l.a.x0 + 3, y0: l.a.y0 + 3, x1: l.a.x1 - 3, y1: l.a.y1 - 3 };
    if (l.box) { placed.push(l.box); return; } // a framed box with room: the translation goes inside it
    const base = Math.min(W - 4, Math.max(l.a.x1 - l.a.x0, l.f0 * 9) * 1.15);
    const widths = [...new Set([Math.round(base), Math.round(base * 0.7), Math.round(base * 1.5), Math.round(Math.min(W - 4, base * 2.2))])].filter((v) => v >= l.f0 * 4 && v <= W - 4);
    const A = l.a, cx = (A.x0 + A.x1) / 2, cy = (A.y0 + A.y1) / 2;
    const own = avoid[idx];
    const others = avoid.filter((_, k) => k !== idx);
    let best = null;
    for (const wd of widths) {
      const L = lay(wd, l.f0);
      const g = 3 + L.f * 0.25;
      const spots = [
        // x, y of the top-left corner of the translation
        [cx - L.w / 2, A.y1 + g], [cx - L.w / 2, A.y0 - g - L.h], [A.x1 + g, cy - L.h / 2], [A.x0 - g - L.w, cy - L.h / 2],
        [A.x0, A.y1 + g], [A.x1 - L.w, A.y1 + g], [A.x0, A.y0 - g - L.h], [A.x1 - L.w, A.y0 - g - L.h],
        [A.x1 + g, A.y1 + g * 0.5], [A.x0 - g - L.w, A.y1 + g * 0.5], [A.x1 + g, A.y0 - L.h - g * 0.5], [A.x0 - g - L.w, A.y0 - L.h - g * 0.5],
        // one step further away
        ...[1.8, 2.6].flatMap((k) => [[cx - L.w / 2, A.y1 + g + L.h * k], [cx - L.w / 2, A.y0 - g - L.h * (k + 1)]]),
        [cx - L.w / 2, A.y1 + g + L.h * 0.9], [cx - L.w / 2, A.y0 - g - L.h * 1.9], [A.x1 + g + L.w * 0.3, cy - L.h / 2 + L.h * 0.9], [A.x0 - g - L.w * 1.3, cy - L.h / 2 + L.h * 0.9],
      ];
      spots.forEach(([sx, sy], n) => {
        sx = Math.max(2, Math.min(W - L.w - 2, sx));
        const R = { x0: sx, y0: sy, x1: sx + L.w, y1: sy + L.h };
        if (R.y0 < 0 || R.y0 >= H0) return;
        const ext = Math.max(0, R.y1 - H0); // below the picture: it can grow downward
        if (ext > 0 && n !== 0 && n !== 4 && n !== 5) return;
        if (hit(R, own) || (l.hasShape && hit(R, A))) return;
        if (others.some((o) => hit(R, o)) || placed.some((p) => hit(R, p))) return;
        // checked tile by tile: one thin line or arrow under the text is enough to refuse the spot
        const T = Math.max(10, L.f);
        let bz = 0;
        for (let ty = R.y0; ty < Math.min(R.y1, H0); ty += T)
          for (let tx = R.x0; tx < R.x1; tx += T) bz = Math.max(bz, busy(tx, ty, Math.min(R.x1, tx + T), Math.min(R.y1, H0, ty + T)));
        // directly under the label is what the person wants: it is accepted even when that spot is a little busy
        const under = n === 0 || n === 4 || n === 5;
        if (bz > (under ? 0.14 : 0.05)) return;
        const dist = Math.hypot((R.x0 + R.x1) / 2 - cx, (R.y0 + R.y1) / 2 - cy) / W;
        const score = bz * 8 + dist * 1.5 + (n === 0 ? 0 : under ? 0.05 : 0.35) + (wd === widths[0] ? 0 : 0.01);
        if (!best || score < best.score) best = { score, bz, R, L, ext };
      });
      if (best && best.score < 0.2) break; // a good spot (under the label) was found: no need to look further
    }
    if (best && !(!l.hasShape && coloured(l.t))) {
      placed.push(best.R);
      extNeed = Math.max(extNeed, best.ext);
      l.out = best;
    } else {
      // no empty place: NO numbers and NO list. A smaller translation still goes next to its own label, on the spot that hides the least
      const area = (R, o) => Math.max(0, Math.min(R.x1, o.x1) - Math.max(R.x0, o.x0)) * Math.max(0, Math.min(R.y1, o.y1) - Math.max(R.y0, o.y0));
      let pick = null;
      for (const k of [0.85, 0.7, 0.6]) {
        const f = Math.max(fmin, l.f0 * k);
        const L = lay(Math.min(W - 4, Math.max(l.t.x1 - l.t.x0, f * 7)), f);
        const spots = [[cx - L.w / 2, l.t.y1 + 1], [cx - L.w / 2, l.t.y0 - L.h - 1], [l.t.x1 + 3, cy - L.h / 2], [l.t.x0 - L.w - 3, cy - L.h / 2], [cx - L.w / 2, A.y1 + 2], [cx - L.w / 2, A.y0 - L.h - 2]];
        spots.forEach(([sx, sy], n) => {
          const x0 = Math.max(2, Math.min(W - L.w - 2, sx)), y0 = Math.max(0, sy);
          const R = { x0, y0, x1: x0 + L.w, y1: y0 + L.h };
          const size = Math.max(1, L.w * L.h);
          let over = 0; // covering other writing is the worst thing
          for (const o of avoid) over += area(R, o);
          for (const p of placed) over += area(R, p);
          const bz = y0 < H0 ? busy(R.x0, y0, R.x1, Math.min(H0, R.y1)) : 0;
          const score = (over / size) * 10 + bz * 4 + (n === 0 ? 0 : 0.15) + (0.85 - k);
          if (!pick || score < pick.score) pick = { score, R, L, ext: Math.max(0, R.y1 - H0) };
        });
      }
      placed.push(pick.R);
      extNeed = Math.max(extNeed, pick.ext);
      l.out = pick;
    }
  });

  // 3) the list for the labels that found no empty place + growth of the picture
  const lf = Math.max(fmin, Math.min(W * 0.016, 26));
  let legendH = 0;
  const legendLines = [];
  if (legend.length) {
    ctx0.direction = rtl ? "rtl" : "ltr";
    ctx0.font = `500 ${lf}px ${fontStack}`;
    for (const l of legend) {
      const parts = wrap(ctx0, `${l.num}. ${l.text}`, W - 24);
      parts.forEach((s) => legendLines.push(s));
    }
    legendH = Math.ceil(legendLines.length * lf * 1.3 + lf * 1.2);
  }
  let extra = Math.ceil(extNeed + 4) * (extNeed > 0 ? 1 : 0) + legendH;
  extra = Math.min(extra, Math.ceil(H0 * 0.6));
  let out = canvas;
  if (extra > 0) {
    const c2 = document.createElement("canvas");
    c2.width = W;
    c2.height = H0 + extra;
    const x2 = c2.getContext("2d", { willReadFrequently: true });
    x2.drawImage(canvas, 0, 0);
    x2.fillStyle = pageColour(canvas, W, H0); x2.fillRect(0, H0, W, extra); // the new strip has the page's own colour
    canvas.width = canvas.height = 0;
    out = c2;
  }
  const ctx = out.getContext("2d", { willReadFrequently: true });
  const HH = out.height;
  const bgOf = (R) => {
    const d = ctx.getImageData(Math.max(0, Math.floor(R.x0)), Math.max(0, Math.floor(R.y0)), Math.max(1, Math.min(W, Math.ceil(R.x1 - R.x0))), Math.max(1, Math.min(HH - Math.floor(R.y0), Math.ceil(R.y1 - R.y0))));
    const ch = [[], [], []];
    for (let i = 0; i < d.data.length; i += 16) { ch[0].push(d.data[i]); ch[1].push(d.data[i + 1]); ch[2].push(d.data[i + 2]); }
    const med = (a) => (a.length ? a.sort((p, q) => p - q)[a.length >> 1] : 255);
    return [med(ch[0]), med(ch[1]), med(ch[2])];
  };
  const ink = (bg) => (0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2] > 140 ? ["rgb(30,85,150)", `rgba(${bg.join(",")},0.85)`] : ["rgb(150,195,255)", `rgba(${bg.join(",")},0.85)`]);
  const draw = (lines, x, y, w, f, lh, bg, color) => {
    const [auto, halo] = ink(bg);
    const fg = color || auto;
    ctx.direction = rtl ? "rtl" : "ltr";
    ctx.font = `500 ${f}px ${fontStack}`;
    ctx.textBaseline = "top";
    ctx.textAlign = "center";
    ctx.lineJoin = "round";
    ctx.lineWidth = Math.max(2, f * 0.22);
    ctx.strokeStyle = halo; // a thin outline in the background colour keeps it readable without painting a box over the drawing
    ctx.fillStyle = fg;
    lines.forEach((s, i) => { ctx.strokeText(s, x + w / 2, y + 2 + i * lh); ctx.fillText(s, x + w / 2, y + 2 + i * lh); });
  };
  // in place: erase the original label (flat background only) and write the translation in the same spot
  for (const l of labs) {
    if (!l.inplace) continue;
    const { U, F, L, bg, fg } = l.inplace;
    ctx.fillStyle = bg;
    ctx.fillRect(Math.floor(U.x0), Math.floor(U.y0), Math.ceil(U.x1 - U.x0), Math.ceil(U.y1 - U.y0));
    ctx.direction = rtl ? "rtl" : "ltr";
    ctx.font = `600 ${L.f}px ${fontStack}`;
    ctx.textBaseline = "top";
    ctx.textAlign = "center";
    ctx.fillStyle = fg;
    L.lines.forEach((s, i) => ctx.fillText(s, (F.x0 + F.x1) / 2, F.y0 + 1 + i * L.lh));
  }
  // inside a box: the original word moves up a little (same pixels) and the translation is written under it; the frame is not touched
  for (const l of labs) {
    if (!l.box) continue;
    const B = l.box, bw = B.x1 - B.x0, th = Math.ceil(l.h) + 4;
    const word = ctx.getImageData(B.x0, Math.floor(l.t.y0) - 2, bw, th);
    const bg = bgOf({ x0: B.x0, y0: B.y0, x1: B.x1, y1: B.y0 + 3 });
    ctx.fillStyle = `rgb(${bg.join(",")})`;
    ctx.fillRect(B.x0, B.y0, bw, B.y1 - B.y0);
    ctx.direction = rtl ? "rtl" : "ltr";
    let f = l.h * 0.8;
    for (; f > 7; f *= 0.93) { ctx.font = `600 ${f}px ${fontStack}`; if (ctx.measureText(l.text).width <= bw - 6 && th + f * 1.3 <= B.y1 - B.y0) break; }
    const top = B.y0 + Math.max(0, Math.floor((B.y1 - B.y0 - th - f * 1.3) / 2));
    ctx.putImageData(word, B.x0, top);
    draw([l.text], B.x0, top + th - 2, bw, f, f * 1.2, bg, l.color);
  }
  for (const l of labs) {
    if (!l.out) continue;
    const { R, L } = l.out;
    draw(L.lines, R.x0, R.y0, R.x1 - R.x0, L.f, L.lh, bgOf({ x0: R.x0, y0: R.y0, x1: R.x1, y1: Math.min(R.y1, HH) }), l.color);
  }
  // number badges (small, in the corner of the label) + the list
  for (const l of legend) {
    const r = Math.max(8, lf * 0.62);
    const bx = Math.min(W - r - 1, Math.max(r + 1, l.a.x0 - r * 1.2)), by = Math.min(H0 - r - 1, Math.max(r + 1, l.a.y0 - r * 0.2));
    ctx.beginPath();
    ctx.arc(bx, by, r, 0, Math.PI * 2);
    ctx.fillStyle = "rgb(30,85,150)";
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.direction = "ltr";
    ctx.font = `700 ${r * 1.2}px ${fontStack}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(l.num), bx, by + 1);
  }
  if (legendLines.length) {
    const y0 = H0 + Math.ceil(extNeed > 0 ? extNeed + 4 : 0);
    const bg = bgOf({ x0: 0, y0: y0, x1: W, y1: Math.min(HH, y0 + 8) });
    ctx.fillStyle = `rgb(${bg.join(",")})`;
    ctx.fillRect(0, y0, W, HH - y0);
    const [fg] = ink(bg);
    ctx.direction = rtl ? "rtl" : "ltr";
    ctx.font = `500 ${lf}px ${fontStack}`;
    ctx.textBaseline = "top";
    ctx.textAlign = rtl ? "right" : "left";
    ctx.fillStyle = fg;
    legendLines.forEach((s, i) => ctx.fillText(s, rtl ? W - 12 : 12, y0 + lf * 0.5 + i * lf * 1.3));
  }
  ctx.direction = "ltr";
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  return out;
}

// the page's background: the middle value of a band just above its bottom edge (an edge line or shadow is skipped)
function pageColour(canvas, W, H) {
  const h = Math.max(1, Math.min(40, H - 6));
  const d = canvas.getContext("2d").getImageData(0, Math.max(0, H - 6 - h), W, h).data;
  const bg = [0, 1, 2].map((c) => {
    const v = [];
    for (let i = c; i < d.length; i += 64) v.push(d[i]);
    return v.sort((a, b) => a - b)[v.length >> 1];
  });
  return `rgb(${bg.join(",")})`;
}

// pictures and scanned pages: a new gap is opened right under a line ONLY where the whole row is empty (nothing gets cut).
// Everything else (labels inside drawings, table cells) is written beside its label by paintBeside.
export function openUnder(canvas, regions, tgt, fontStack) {
  const W = canvas.width, H = canvas.height;
  const px = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const an = makeAnalyzer(px, W, H);
  const lum = (i) => px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114;
  const empty = (y) => {
    if (y < 3 || y > H - 4 || !an.plainRow(y, 0.9, 60)) return false;
    let steps = 0;
    for (let x = 1; x < W; x++) {
      const i = (y * W + x) * 4;
      if (Math.abs(lum(i) - lum(i - 4)) > 6 && ++steps > 4) return false; // letters (even their soft edges) or drawing lines cross the row
      if (Math.abs(lum(i) - lum(i - 4 * W)) > 10 || Math.abs(lum(i) - lum(i + 4 * W)) > 10) return false; // something starts or ends right here
    }
    return true;
  };
  const boxes = regions.map((r) => {
    const [a, b, c, d] = r.box_2d.map(Number);
    return { r, x0: (b / 1000) * W, x1: (d / 1000) * W, y0: (a / 1000) * H, y1: (c / 1000) * H };
  });
  const under = [], beside = [];
  for (const q of boxes) {
    const h = q.y1 - q.y0;
    let cut = -1;
    if (!(q.r.container_2d && q.r.container_2d.length === 4) && h > 4 && h < H * 0.12) {
      for (let y = Math.ceil(q.y1 - h * 0.15); y < Math.min(H - 1, q.y1 + h * 0.7); y++) if (empty(y)) { cut = y; break; }
    }
    if (cut < 0) beside.push(q);
    else under.push({ ...q, cut, color: inkColor(canvas.getContext("2d").getImageData(Math.floor(q.x0), Math.floor(q.y0), Math.max(1, Math.ceil(q.x1 - q.x0)), Math.ceil(h)).data) });
  }
  // the last line of the page: its translation goes in a new strip at the very bottom
  for (let i = beside.length - 1; i >= 0; i--) {
    const q = beside[i];
    if (!(q.r.container_2d && q.r.container_2d.length === 4) && H - q.y1 < (q.y1 - q.y0) * 0.6) under.push({ ...beside.splice(i, 1)[0], cut: H, color: inkColor(canvas.getContext("2d").getImageData(Math.floor(q.x0), Math.floor(q.y0), Math.max(1, Math.ceil(q.x1 - q.x0)), Math.max(1, Math.floor(q.y1 - q.y0))).data) });
  }
  let base = beside.length ? paintBeside(canvas, beside.map((q) => q.r), tgt, fontStack, { keepSize: true }) : canvas;
  if (!under.length) return base;
  // a gap must never cut through a translation that was just written beside a label
  if (beside.length) {
    const now = base.getContext("2d").getImageData(0, 0, W, H).data;
    const same = (y) => { for (let i = y * W * 4, end = i + W * 4; i < end; i += 4) if (now[i] !== px[i] || now[i + 1] !== px[i + 1]) return false; return true; };
    for (let i = under.length - 1; i >= 0; i--) {
      const q = under[i];
      if (q.cut >= H || same(q.cut)) continue;
      let y = q.cut + 1;
      while (y < Math.min(H - 4, q.cut + (q.y1 - q.y0)) && !(same(y) && empty(y))) y++;
      if (same(y) && empty(y)) q.cut = y;
      else { base = paintBeside(base, [q.r], tgt, fontStack, { keepSize: true }); under.splice(i, 1); }
    }
    if (!under.length) return base;
  }
  const m = base.getContext("2d");
  const cuts = new Map();
  for (const q of under.sort((a, b) => a.cut - b.cut || a.x0 - b.x0)) {
    const bw = q.x1 - q.x0, bh = q.y1 - q.y0;
    const nOrig = Math.max(1, Math.round(Math.sqrt((0.5 * String(q.r.text || q.r.translation).length * bh) / bw))); // a label may have 2-3 lines
    const f = Math.max(10, Math.min((bh / nOrig) * 0.8, W * 0.035));
    m.font = `500 ${f}px ${fontStack}`;
    const lines = wrap(m, String(q.r.translation).trim(), Math.min(W - 8, Math.max(q.x1 - q.x0, W * 0.45)));
    const w = Math.max(...lines.map((s) => m.measureText(s).width));
    const x = Math.max(4, Math.min(W - 4 - w, tgt === "ar" ? q.x1 - w : q.x0));
    const g = cuts.get(q.cut) || { items: [], gap: 0 };
    let dy = 0;
    for (const o of g.items) if (x < o.x + o.w && x + w > o.x) dy = Math.max(dy, o.dy + o.h);
    const h = Math.ceil(lines.length * f * 1.35 + f * 0.3);
    g.items.push({ x, w, dy, h, f, lines, color: q.color });
    g.gap = Math.max(g.gap, dy + h);
    cuts.set(q.cut, g);
  }
  const out = document.createElement("canvas");
  out.width = W;
  out.height = base.height + [...cuts.values()].reduce((s, g) => s + g.gap, 0);
  const ctx = out.getContext("2d");
  let prev = 0, off = 0;
  for (const [y, g] of cuts) {
    const at = y >= H ? base.height : y;
    ctx.drawImage(base, 0, prev, W, at - prev, 0, prev + off, W, at - prev);
    if (y >= H) ctx.drawImage(base, 2, at - 1, 1, 1, 0, at + off, W, g.gap); // below the page: its background colour
    else ctx.drawImage(base, 0, y, W, 1, 0, y + off, W, g.gap); // the empty row continues the page's background
    ctx.textBaseline = "top";
    ctx.direction = tgt === "ar" ? "rtl" : "ltr";
    ctx.textAlign = tgt === "ar" ? "right" : "left";
    for (const it of g.items) {
      ctx.font = `500 ${it.f}px ${fontStack}`;
      ctx.fillStyle = it.color || "#1F4E79";
      it.lines.forEach((s, i) => ctx.fillText(s, tgt === "ar" ? it.x + it.w : it.x, at + off + it.dy + 1 + i * it.f * 1.35));
    }
    off += g.gap;
    prev = at;
  }
  if (prev < base.height) ctx.drawImage(base, 0, prev, W, base.height - prev, 0, prev + off, W, base.height - prev);
  return out;
}

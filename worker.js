// worker.js - runs the translation models inside the browser (no server needed).
// Models are downloaded once and kept in the browser cache, so they work offline afterwards.
// Two engines:
//   "fast" = Helsinki opus-mt pairs (small, ~150 MB per direction). Any pair goes through English.
//   "best" = NLLB-200 distilled 600M (one big model, direct between all 6 languages, better quality).
// v20: sentences are translated in BATCHES (3-5x faster) and the output length is capped per input
//      (a short sentence can no longer run on for 256 tokens).
import { pipeline, env } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.6";

env.allowLocalModels = false;
env.useBrowserCache = true;
// several CPU threads when the page is cross-origin isolated (the service worker turns that on); otherwise 1
try {
  // phones have little memory: many wasm threads crash them, so they get at most 2
  const PHONE = /Android|iPhone|iPad|iPod|Mobile/i.test((self.navigator && navigator.userAgent) || "");
  env.backends.onnx.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(PHONE ? ((self.navigator && navigator.deviceMemory) >= 8 ? 4 : 2) : 4, ((self.navigator && navigator.hardwareConcurrency) || 2) - (PHONE ? 0 : 2))) : 1; // cores stay free for the page
} catch (e) {}

const IS_PHONE = /Android|iPhone|iPad|iPod|Mobile/i.test((self.navigator && navigator.userAgent) || "");
const HAS_AR = /[\u0600-\u06FF]/;
// model files: the official host first (so files already cached keep working offline), a mirror second
const HOSTS = ["https://huggingface.co/", "https://hf-mirror.com/"];
async function withHosts(fn) {
  let last = null;
  // offline too: a model that was saved from the mirror is only found under the mirror's address (the lookup is local, so it fails instantly)
  for (const h of HOSTS) {
    env.remoteHost = h;
    try {
      return await fn();
    } catch (err) {
      last = err;
    }
  }
  env.remoteHost = HOSTS[0];
  throw last;
}
const loaded = new Map(); // "en-ar" -> Promise<translator>  (small LRU, newest last)
const post = (msg) => self.postMessage(msg);

const NLLB_ID = "Xenova/nllb-200-distilled-600M";
const NLLB = { ar: "arb_Arab", en: "eng_Latn", es: "spa_Latn", it: "ita_Latn", fr: "fra_Latn", de: "deu_Latn" };

// tries the usual quantized model first, then a lighter mirror, then the full-precision one
async function buildTranslator(key) {
  const progress_callback = (x) => post({ type: "progress", p: x });
  const tries = [
    ["Xenova/opus-mt-" + key, { dtype: "q8" }],
    ["OptimaMT/" + key, { dtype: "q8", session_options: { extra: { session: { disable_quant_qdq: "1" } } } }],
    ["Xenova/opus-mt-" + key, { dtype: "fp32" }],
  ];
  let last = null;
  const got = await withHosts(async () => {
    for (let round = 0; round < 2; round++) {
      for (const [id, opts] of tries) {
        try {
          return await pipeline("translation", id, { ...opts, progress_callback });
        } catch (err) {
          last = err;
        }
      }
      try { if (env.backends.onnx.wasm.numThreads > 1) env.backends.onnx.wasm.numThreads = 1; else break; } catch (e) { break; }
    }
    throw last;
  }).catch(() => null);
  if (got) return got;
  throw new Error(key + ": " + String((last && last.message) || last));
}
function remember(key, build) {
  if (loaded.has(key)) {
    const p = loaded.get(key);
    loaded.delete(key);
    loaded.set(key, p); // refresh position
    return p;
  }
  const p = build().catch((err) => {
    loaded.delete(key);
    throw err;
  });
  loaded.set(key, p);
  while (loaded.size > (IS_PHONE ? 2 : 3)) { // a phone runs out of memory with three models
    const oldest = loaded.keys().next().value;
    const op = loaded.get(oldest);
    loaded.delete(oldest);
    op.then((t) => t.dispose && t.dispose()).catch(() => {});
  }
  return p;
}

const load = (a, b) => remember(a + "-" + b, () => buildTranslator(a + "-" + b));
const loadBest = () =>
  remember("nllb", () =>
    withHosts(() => pipeline("translation", NLLB_ID, { dtype: "q8", progress_callback: (x) => post({ type: "progress", p: x }) }))
  );

function route(src, tgt) {
  if (src === tgt) return [];
  if (src === "en") return [["en", tgt]];
  if (tgt === "en") return [[src, "en"]];
  return [[src, "en"], ["en", tgt]];
}

// ---- batching: sort by length so a batch has similar sentences, cap the output length by the input length
const MAX_BATCH = IS_PHONE ? 4 : 12; // phones: less memory per batch
const MAX_CHARS = IS_PHONE ? 1200 : 2400;
function makeBatches(texts) {
  const idx = texts.map((_, i) => i).sort((a, b) => texts[a].length - texts[b].length);
  const batches = [];
  let cur = [];
  let chars = 0;
  for (const i of idx) {
    const n = texts[i].length;
    if (cur.length && (cur.length >= MAX_BATCH || chars + n > MAX_CHARS)) {
      batches.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(i);
    chars += n;
  }
  if (cur.length) batches.push(cur);
  return batches;
}
const capFor = (texts) => Math.min(400, Math.ceil(Math.max(...texts.map((t) => t.length)) / 2) + 24);

// the small model often adds invented sentences after the real one ("... في ذلك. في برنامج الأمم المتحدة ...") and stray punctuation (".،،"):
// the answer never keeps more sentences than the original had, and runs of punctuation become one mark
function tidy(src, out) {
  if (!out) return out;
  let s = out;
  if (!/[.\u060C,]{2,}/.test(src)) s = s.replace(/[.\u060C,]{2,}/g, (m) => (m.includes(".") ? "." : m[0]));
  const parts = (t) => t.split(/(?<=[.!?\u061F])\s+/).filter((x) => x.trim());
  const n = Math.max(1, parts(src).length);
  const p = parts(s);
  if (p.length > n) s = p.slice(0, n).join(" ");
  return s.trim();
}

function clean(r, tgt, src) {
  const s = ((r && r.translation_text) || "").replace(/^\s*>>ara<<\s*/, "").trim();
  if (!s) return null;
  if (tgt === "ar" && !HAS_AR.test(s)) return null;
  return src == null ? s : tidy(src, s);
}

// the small model sometimes invents things on short titles (years, repeated phrases): such an answer is rejected
function invented(src, out) {
  const ascii = out.replace(/[\u0660-\u0669]/g, (d) => d.charCodeAt(0) - 0x660);
  const has = new Set(src.match(/\d+/g) || []);
  const words = /\b(one|two|three|four|five|six|seven|eight|nine|ten|first|second|third|hundred|thousand)\b/i.test(src);
  if (!words && (ascii.match(/\d+/g) || []).some((n) => !has.has(n))) return true;
  if (out.length > src.length * 3 + 25) return true;
  const w = out.split(/\s+/);
  for (let n = 2; n <= 4; n++)
    for (let i = 0; i + 2 * n <= w.length; i++) if (w.slice(i, i + n).join(" ") === w.slice(i + n, i + 2 * n).join(" ")) return true;
  return w.some((x, i) => x === w[i + 1] && x === w[i + 2]);
}
// a rejected sentence gets another try with stricter settings; if still wrong the original text stays
async function retry(translator, text, tgt, extra) {
  for (const input of [text + ".", text]) {
    try {
      const r = await translator(input, { ...extra, max_new_tokens: capFor([text]), num_beams: 4, no_repeat_ngram_size: 3, repetition_penalty: 1.3 });
      let s = clean(r && r[0], tgt, text);
      if (s && input !== text && !/[.]$/.test(text)) s = s.replace(/[.\u06D4]+$/, "");
      if (s && !invented(text, s)) return s;
    } catch (err) {}
  }
  return null;
}

// texts -> array of translations (null where a sentence failed)
async function runBatches(translator, texts, tgt, extra, onTick) {
  const beams = texts.length <= 3 ? 4 : 1; // files: greedy search is much faster; bad sentences still get the 4-beam retry
  const out = new Array(texts.length).fill(null);
  let done = 0;
  for (const group of makeBatches(texts)) {
    const inputs = group.map((i) => texts[i]);
    // a few words typed by hand: wider search (more accurate, still instant); whole files: 2 beams
    const opts = { max_new_tokens: capFor(inputs), num_beams: beams, ...extra };
    let res = null;
    try {
      res = await translator(inputs, opts);
    } catch (err) {
      res = null;
    }
    if (res && res.length === group.length) {
      group.forEach((i, k) => (out[i] = clean(res[k], tgt, texts[i])));
    } else {
      // the batch failed (memory?): do the sentences one by one so nothing is lost
      for (const i of group) {
        try {
          const r = await translator(texts[i], { ...opts, max_new_tokens: capFor([texts[i]]) });
          out[i] = clean(r && r[0], tgt, texts[i]);
        } catch (err) {
          out[i] = null;
        }
      }
    }
    // a wrong answer, or a whole sentence that got no answer, gets a second try so no text is skipped
    for (const i of group) if (out[i] ? invented(texts[i], out[i]) : texts[i].split(/\s+/).length >= 3) out[i] = await retry(translator, texts[i], tgt, extra);
    done += group.length;
    onTick && onTick(done);
  }
  return out;
}

async function translateAll(msg) {
  const texts = msg.texts;
  const tick = (d, scale = 1, base = 0) => post({ type: "tick", id: msg.id, done: Math.round(base + d * scale), total: texts.length });
  if (msg.src === msg.tgt) return texts.slice();

  if (msg.engine === "best") {
    const t = await loadBest();
    return runBatches(t, texts, msg.tgt, { src_lang: NLLB[msg.src], tgt_lang: NLLB[msg.tgt] }, (d) => tick(d));
  }

  const steps = route(msg.src, msg.tgt);
  let cur = texts.slice();
  let alive = cur.map((_, i) => i); // sentences still in play (a failed one drops out)
  const res = new Array(texts.length).fill(null);
  for (let s = 0; s < steps.length; s++) {
    const [a, b] = steps[s];
    const t = await load(a, b);
    const inp = alive.map((i) => (a === "en" && b === "ar" ? ">>ara<< " + cur[i] : cur[i]));
    const last = s === steps.length - 1;
    const out = await runBatches(t, inp, b, {}, (d) => tick(d, last ? 1 : 0.5, last && steps.length > 1 ? texts.length * 0.5 : 0));
    const next = [];
    alive.forEach((i, k) => {
      if (out[k]) {
        cur[i] = out[k];
        next.push(i);
      }
    });
    alive = next;
  }
  for (const i of alive) res[i] = cur[i];
  return res;
}

// ---- speech: one small VITS voice model per language (downloaded once, then cached for offline use)
const TTS_ISO = { ar: "ara", en: "eng", es: "spa", fr: "fra", de: "deu", it: "ita" };
const voices = new Map(); // lang -> Promise<synthesizer>

function loadVoice(lang) {
  if (!TTS_ISO[lang]) return Promise.reject(new Error("This language is not supported for speech"));
  if (!voices.has(lang)) {
    const p = withHosts(() => pipeline("text-to-speech", "Xenova/mms-tts-" + TTS_ISO[lang], {
      dtype: "q8",
      progress_callback: (x) => post({ type: "progress", p: x }),
    })).catch((err) => {
      voices.delete(lang);
      throw err;
    });
    voices.set(lang, p);
  }
  return voices.get(lang);
}

let queue = Promise.resolve();
self.onmessage = (e) => {
  const msg = e.data;
  queue = queue
    .then(() => handle(msg))
    .catch((err) => post({ type: "error", id: msg.id, error: String((err && err.message) || err) }));
};

async function handle(msg) {
  if (msg.type === "tts-init") {
    await loadVoice(msg.lang);
    post({ type: "ready", id: msg.id });
    return;
  }
  if (msg.type === "tts") {
    const synth = await loadVoice(msg.lang);
    const text = msg.lang === "ar" ? msg.text : msg.text.toLowerCase();
    const r = await synth(text);
    const audio = r.audio;
    self.postMessage({ type: "result", id: msg.id, out: { audio, rate: r.sampling_rate } }, [audio.buffer]);
    return;
  }
  if (msg.type === "init") {
    if (msg.engine === "best") await loadBest();
    else await load(msg.pair[0], msg.pair[1]);
    post({ type: "ready", id: msg.id });
    return;
  }
  if (msg.type === "translate") {
    const out = await translateAll(msg);
    post({ type: "result", id: msg.id, out });
  }
}

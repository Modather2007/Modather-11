// ai.js - the "AI" tab of Golden Hub.
// Chat with a model that runs on YOUR computer (Ollama, LM Studio, or any OpenAI-compatible server).
// General questions, code, reading images / PDF / Word / text files, and designing: any HTML answer opens in a live preview.
// Models can be listed, downloaded (Ollama) and deleted from inside the tab.
// The tab draws itself into a host element and keeps its chat (even a running answer) while you visit other tabs.

const pk = (n) => (typeof PFX !== "undefined" ? PFX : "modather-hub") + "-ai-" + n;
const LS = {
  get(k, d) {
    try {
      const v = localStorage.getItem(pk(k));
      return v == null ? d : JSON.parse(v);
    } catch (e) {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(pk(k), JSON.stringify(v));
    } catch (e) {}
  },
};
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const toast = (m) => {
  try {
    if (typeof window.toast === "function") window.toast(m);
  } catch (e) {}
};
const ask = (msg, fn, label) => {
  if (typeof confirmBox === "function") return confirmBox(msg, fn, label);
  if (confirm(msg)) fn();
};
const fmtSize = (b) => (b >= 1e9 ? (b / 1e9).toFixed(1) + " GB" : Math.max(1, Math.round(b / 1e6)) + " MB");

// ------------------------------------------------------------------ settings
const DEF = {
  provider: "gemini",
  urls: { ollama: "http://localhost:11434", lmstudio: "http://localhost:1234", custom: "http://localhost:8080" },
  key: "",
  pick: { ollama: "", lmstudio: "", custom: "", browser: "", gemini: "" },
  mode: "chat",
  temp: 0.7,
  ctx: 8192,
  ctxMax: 32768,
  maxTok: 0,
  keep: "30m",
  sys: "",
};
const saved = LS.get("cfg", {}) || {};
const cfg = { ...DEF, ...saved, urls: { ...DEF.urls, ...(saved.urls || {}) }, pick: { ...DEF.pick, ...(saved.pick || {}) } };
const saveCfg = () => LS.set("cfg", cfg);
// a phone cannot run Ollama / LM Studio: start it on the in-browser engine instead
if (/android|iphone|ipad|ipod/i.test(navigator.userAgent || "") && (cfg.provider === "ollama" || cfg.provider === "lmstudio")) cfg.provider = "browser";
const PROV = {
  gemini: { name: "Gemini (online)", hint: "Google Gemini Flash. Needs internet and a free key." },
  browser: { name: "On this device", hint: "Offline, runs inside the browser. No server." },
  ollama: { name: "Ollama", hint: "Default port 11434" },
  lmstudio: { name: "LM Studio", hint: "Default port 1234" },
  custom: { name: "Other server", hint: "Any OpenAI-compatible address (llama.cpp, Jan, vLLM ...)" },
};
const base = () => String(cfg.urls[cfg.provider] || "").trim().replace(/\/+$/, "").replace(/\/v1$/, "");
const hd = () => {
  const h = { "Content-Type": "application/json" };
  if (cfg.key && cfg.provider === "custom") h.Authorization = "Bearer " + cfg.key.trim();
  return h;
};
// GET requests carry NO Content-Type, so the browser does not need a CORS "preflight" for them (fewer things can go wrong)
const hdg = () => {
  const h = {};
  if (cfg.key && cfg.provider === "custom") h.Authorization = "Bearer " + cfg.key.trim();
  return h;
};
// ---- talking to a server on THIS computer from a web page
const lanHost = (u) => {
  try {
    const h = new URL(u).hostname;
    return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(h) || /\.local$/i.test(h);
  } catch (e) {
    return false;
  }
};
// on an https page, Chrome wants a hint that a request is meant for the local network (it also asks the person to allow it once)
const loopHost = (u) => {
  try {
    const h = new URL(u).hostname;
    return h === "localhost" || /\.localhost$/i.test(h) || /^127\./.test(h) || h === "[::1]";
  } catch (e) {
    return false;
  }
};
// The first request to a computer address asks the browser for permission by itself (the browser shows ONE
// "Allow" box). Every other request waits for that answer, so nothing fails while the box is open.
const askedAccess = new Map(); // origin -> Promise<boolean>
function askAccess(url, sp) {
  let o = "";
  try {
    o = new URL(url).origin;
  } catch (e) {
    return Promise.resolve(false);
  }
  if (!askedAccess.has(o)) {
    const ask = (init) => fetch(o + "/", { mode: "no-cors", cache: "no-store", ...init });
    const pr = ask({ targetAddressSpace: sp })
      .catch(() => ask({}))
      .then(() => true, () => false)
      .then((ok) => {
        if (!ok) askedAccess.delete(o); // not running / denied: ask again next time
        return ok;
      });
    askedAccess.set(o, pr);
  }
  return askedAccess.get(o);
}
function lf(url, opt) {
  const sp = location.protocol !== "https:" ? "" : loopHost(url) ? "loopback" : lanHost(url) ? "local" : "";
  if (!sp) return fetch(url, opt);
  const go = () =>
    fetch(url, { ...(opt || {}), targetAddressSpace: sp }).catch((e) => {
      if (e && e.name === "AbortError") throw e;
      if (opt && opt.signal && opt.signal.aborted) throw e;
      return fetch(url, opt); // the hint is optional: try the plain request before giving up
    });
  return askAccess(url, sp).then(go, go);
}
const LOCAL3 = ["ollama", "lmstudio", "custom"];
const isNet = (e) => {
  const m = String((e && e.message) || e || "");
  return !!e && (e.name === "AbortError" || (/Failed to fetch|NetworkError|Load failed|fetch/i.test(m) && !/HTTP \d/.test(m)));
};
const osName = () => {
  const p = ((navigator.userAgentData && navigator.userAgentData.platform) || "") + " " + (navigator.platform || "") + " " + (navigator.userAgent || "");
  return /android/i.test(p) ? "android" : /iphone|ipad|ipod/i.test(p) ? "ios" : /win/i.test(p) ? "win" : /mac/i.test(p) ? "mac" : "linux";
};
const ollamaCmd = () => (osName() === "mac" ? 'launchctl setenv OLLAMA_ORIGINS "*"' : osName() === "linux" ? "sudo systemctl edit ollama" : 'setx OLLAMA_ORIGINS "*"');
// "no-cors" asks nothing from the server: it only tells whether ANYTHING answers at that address (running, or not running)
async function probe(b) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 3500);
  try {
    await lf(b + "/", { mode: "no-cors", cache: "no-store", signal: c.signal });
    return true;
  } catch (e) {
    return false;
  } finally {
    clearTimeout(t);
  }
}
let diag = null; // { p, kind: "off" | "blocked" | "slow" } the last connection problem, to show the right fix
async function diagnose(e) {
  const p = cfg.provider;
  if (!isNet(e) || !LOCAL3.includes(p)) return explain(e);
  const b = base();
  const nm = PROV[p].name;
  const up = await probe(b);
  let msg;
  if (!up) {
    diag = { p, kind: "off" };
    msg = nm + " does not answer at " + b + ". Open " + nm + (p === "lmstudio" ? " and turn on the server (Developer tab > Start server)" : p === "ollama" ? " (it must be running in the tray or terminal)" : " and start its server") + ", then press Refresh. If it IS running, your browser is blocking this site from reaching your computer: click the lock icon next to the address, open Site settings and set \"Local network access\" to Allow.";
  } else if (e && e.name === "AbortError") {
    diag = { p, kind: "slow" };
    msg = nm + " is running but did not answer in time. It may still be loading a model. Wait a moment and press Refresh.";
  } else {
    diag = { p, kind: "blocked" };
    msg = nm + " is running, but it refuses to talk to this website (CORS). " + (p === "ollama" ? "Fix: run  " + ollamaCmd() + (osName() === "linux" ? "  and add the two lines [Service] / Environment=\"OLLAMA_ORIGINS=*\"," : ",") + " then quit Ollama completely and open it again." : p === "lmstudio" ? "Fix: LM Studio > Developer tab > turn on \"Enable CORS\", then stop and start the server." : "Fix: allow CORS (or this site) in your server settings.");
  }
  if (location.protocol === "https:" && /^http:\/\//i.test(b) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(b)) msg += " This page is on https, so the browser also blocks a plain http address that is not localhost.";
  if (osName() === "ios" || /^((?!chrome|android).)*safari/i.test(navigator.userAgent || "")) msg += " Safari does not let web pages reach a server on your computer: use Chrome, Edge or Firefox.";
  return msg + " [ai.js v3]";
}
// ---- "Run a check": tells exactly which step fails (permission, server not running, or CORS)
let report = null;
async function permState(b) {
  const names = loopHost(b) ? ["loopback-network", "local-network-access", "local-network"] : ["local-network", "local-network-access"];
  for (const n of names) {
    try {
      const st = await navigator.permissions.query({ name: n });
      return { name: n, state: st.state };
    } catch (e) {}
  }
  return null;
}
async function runBrowserCheck() {
  const rows = [];
  const add = (ok, t) => rows.push([ok, t]);
  let tip = "";
  let bad = "";
  report = { busy: true, rows, tip: "" };
  drawConnect();
  add(typeof WebAssembly === "object", typeof WebAssembly === "object" ? "WebAssembly is supported." : "This browser has no WebAssembly, the offline engine cannot run.");
  add(null, self.crossOriginIsolated ? "Fast mode is on (several threads)." : "Fast mode is off (1 thread: it works, only slower).");
  if (navigator.deviceMemory) add(navigator.deviceMemory >= 4 ? true : null, "Device memory: about " + navigator.deviceMemory + " GB (the browser never reports more than 8).");
  try {
    const e = await navigator.storage.estimate();
    const free = (e.quota || 0) - (e.usage || 0);
    add(free > 2e9 ? true : free > 0 ? false : null, "Free browser storage: " + fmtSize(Math.max(0, free)) + (free <= 2e9 ? " (a model needs 0.4 to 1.2 GB, free some space)" : ""));
  } catch (e) {}
  let engine = false;
  try {
    const l = await wlLib();
    const r = await fetch(l.paths["single-thread/wllama.wasm"]);
    engine = r.ok;
    add(r.ok, r.ok ? "The offline engine loaded." : "The engine file answered HTTP " + r.status + ".");
  } catch (e) {
    add(false, "The offline engine could not load: " + String((e && e.message) || e).slice(0, 170));
  }
  const it = BITEMS.find((x) => x.n === "Qwen2.5 0.5B");
  let anyHost = false;
  for (const host of ["https://huggingface.co/", "https://hf-mirror.com/"]) {
    let res = "";
    try {
      const c = new AbortController();
      const to = setTimeout(() => c.abort(), 9000);
      const r = await fetch(it.url.replace("https://huggingface.co/", host), { headers: { Range: "bytes=0-3" }, signal: c.signal });
      clearTimeout(to);
      const rd = r.body.getReader();
      const { value } = await rd.read();
      rd.cancel().catch(() => {});
      const head = value ? new TextDecoder().decode(value.slice(0, 4)) : "";
      res = r.ok && head === "GGUF" ? "ok" : "HTTP " + r.status;
    } catch (e) {
      res = e && e.name === "AbortError" ? "no answer in 9 seconds" : "blocked or unreachable";
    }
    if (res === "ok") anyHost = true;
    add(res === "ok", new URL(host).hostname + ": " + (res === "ok" ? "reachable, model files can be downloaded." : res));
  }
  let have = 0;
  for (const x of BITEMS) {
    if (!(await bHas(x.url))) continue;
    have++;
    try {
      const b = await bBlob(x.n);
      const okm = (await b.slice(0, 4).text()) === "GGUF" && b.size >= x.size * 0.9;
      add(okm, x.n + ": " + (okm ? "downloaded completely (" + fmtSize(b.size) + ")." : "damaged or incomplete (" + fmtSize(b.size) + " of about " + fmtSize(x.size) + ")."));
      if (!okm && !bad) bad = x.n;
    } catch (e) {}
  }
  const pick = cfg.pick.browser;
  if (pick && !BITEMS.some((x) => x.n === pick)) {
    try {
      let blob = sessionFiles.get(pick);
      if (!blob) {
        const r = await (await caches.open(BCACHE)).match(CK + encodeURIComponent(pick));
        if (r) blob = await r.blob();
      }
      if (blob) {
        const ar = await ggufArch(blob);
        add(ar ? true : false, pick + ": " + (ar ? "a GGUF file, architecture \"" + ar + "\"." : "this does not look like a GGUF file."));
      }
    } catch (e) {}
  }
  if (!engine) tip = "The offline engine could not load. It needs the internet one time (it comes from cdn.jsdelivr.net). Check your connection, a VPN or a blocker, then run the check again.";
  else if (!anyHost && !have) tip = "Both download sites are blocked from your network, so nothing can be downloaded here. Try another network or DNS (for example 1.1.1.1), or download a .gguf file by hand and add it with \"Add a file\" in the Models tab.";
  else if (bad) tip = "A downloaded model is damaged or incomplete. Delete it and download it again.";
  else tip = "The engine and the downloads look fine. If one model still fails, it is probably newer than the engine or too big for your memory. Try Qwen2.5 0.5B first.";
  report = { busy: false, rows, tip, ok: engine && !bad && (anyHost || have > 0), bad };
  drawConnect();
}
async function runCheck() {
  const p = cfg.provider;
  if (p === "browser") return runBrowserCheck();
  if (!LOCAL3.includes(p)) return;
  const b = base();
  const rows = [];
  const add = (ok, t) => rows.push([ok, t]);
  report = { busy: true, rows, tip: "" };
  drawConnect();
  let tip = "";
  add(null, "ai.js v3 · This page: " + location.origin + (self.crossOriginIsolated ? " (isolated)" : "") + " · " + String(navigator.userAgent.match(/(Chrome|Edg|Firefox|Version)\/[\d.]+/) || "?"));
  add(null, "Looking for " + PROV[p].name + " at: " + b);
  if (location.protocol !== "https:" && !loopHost(location.href)) add(null, "The page is not on https, so the browser may block it more.");
  const ps = location.protocol === "https:" ? await permState(b) : null;
  if (ps) add(ps.state !== "denied", "Browser permission to reach your computer (" + ps.name + "): " + ps.state);
  const up = await probe(b);
  add(up, up ? "Something answers at this address." : "Nothing answers at this address.");
  if (!up) {
    try {
      await fetch(b + "/", { mode: "no-cors", cache: "no-store" });
    } catch (e0) {
      add(null, "Browser said: " + ((e0 && e0.name) || "error") + " - " + String((e0 && e0.message) || e0).slice(0, 160));
    }
  }
  let status = 0;
  let err = null;
  if (up) {
    try {
      const r = await fetchT(b + (p === "ollama" ? "/api/tags" : "/v1/models"), { headers: hdg() }, 6000);
      status = r.status;
      add(r.ok, r.ok ? "The server lets this website read its answers (OK)." : "The server answered HTTP " + r.status + ".");
    } catch (e) {
      err = e;
      add(false, "The server answers, but the browser refuses to give this website the reply (" + ((e && e.name) || "error") + ").");
    }
  }
  if (ps && ps.state === "denied") tip = "Chrome is blocking this site from reaching your computer. Click the lock icon next to the address, open Site settings, set \"Local network access\" (or \"Loopback network access\") to Allow, then reload the page and press Run a check again.";
  else if (!up) tip = ps && ps.state === "prompt" ? "If Chrome showed a box asking to allow access to devices on your network, press Allow, then run the check again. Otherwise " + PROV[p].name + " is not running: open it, then try again." : PROV[p].name + " is not running or uses another port. Open it, make sure the address above is right (try 127.0.0.1 instead of localhost), then run the check again.";
  else if (err) tip = p === "ollama" ? "Ollama must allow this website: run  " + ollamaCmd() + "  then quit Ollama completely (tray icon > Quit) and open it again." : p === "lmstudio" ? "In LM Studio open the Developer tab, turn on Enable CORS, then stop and start the server." : "Allow CORS (or this site) in your server settings.";
  else if (status && status !== 200) tip = "The server is reachable but returned an error. Make sure a model is loaded and the address is the server root.";
  else tip = "Everything works. Press Test connection or open the Chat tab.";
  report = { busy: false, rows, tip, ok: up && !err && (!status || status === 200) };
  if (report.ok) refresh(true);
  else drawConnect();
}
const reportHtml = () =>
  report
    ? `<div class="aireport">${report.rows.map(([ok, t]) => `<div class="rr ${ok === true ? "ok" : ok === false ? "bad" : ""}">${ok === true ? ic("check") : ok === false ? ic("x") : ic("link")}<span dir="auto">${esc(t)}</span></div>`).join("")}${report.busy ? '<div class="rr">' + ic("refresh") + "<span>Checking…</span></div>" : `<div class="rt ${report.ok ? "ok" : ""}">${esc(report.tip)}</div>${report.bad ? `<div style="margin-top:8px"><button class="btn sm primary" data-a="fixbad" data-v="${esc(report.bad)}">${ic("download")}Delete and download it again</button></div>` : ""}`}</div>`
    : "";

// "localhost" and "127.0.0.1" are the same machine but some setups answer on only one of them: try the other before giving up
function altBase() {
  try {
    const u = new URL(base());
    const alt = u.hostname === "localhost" ? "127.0.0.1" : u.hostname === "127.0.0.1" ? "localhost" : "";
    if (!alt) return "";
    u.hostname = alt;
    return u.origin;
  } catch (e) {
    return "";
  }
}
async function listWithFallback() {
  try {
    return await listModels();
  } catch (e) {
    const alt = isNet(e) && LOCAL3.includes(cfg.provider) ? altBase() : "";
    if (alt) {
      const old = cfg.urls[cfg.provider];
      cfg.urls[cfg.provider] = alt;
      try {
        const r = await listModels();
        saveCfg();
        const ui = $("url");
        if (ui) ui.value = alt;
        return r;
      } catch (e2) {
        cfg.urls[cfg.provider] = old;
      }
    }
    throw e;
  }
}
// Ollama loads a model on the first question (can take 10-60 s). Loading it while the person starts typing removes that wait.
const warmed = new Map();
function warmOllama() {
  if (cfg.provider !== "ollama" || !connected) return;
  const m = cfg.pick.ollama;
  if (!m) return;
  const k = m + "|" + cfg.ctx;
  if (warmed.has(k) && Date.now() - warmed.get(k) < 240000) return;
  warmed.set(k, Date.now());
  lf(base() + "/api/generate", { method: "POST", headers: hd(), body: JSON.stringify({ model: m, keep_alive: cfg.keep === "-1" ? -1 : cfg.keep || "30m", options: { num_ctx: cfg.ctx } }) }).catch(() => warmed.delete(k));
}

// ------------------------------------------------------------------ modes
const MODES = {
  chat: {
    name: "General",
    icon: "chat",
    sys: "You are a helpful, accurate and friendly assistant. Always answer in the language the user writes in (Arabic, including Egyptian dialect, or English). Be clear and concise, use Markdown when it helps, and say so when you are not sure.",
    starters: ["Explain how HTTPS works in simple words", "Make me a weekly study plan for 4 courses", "اشرحلي الفرق بين الـ RAM والـ SSD ببساطة", "Summarize the pros and cons of electric cars"],
  },
  code: {
    name: "Code",
    icon: "code",
    sys: "You are a senior software engineer. Write correct, clean, runnable code. Put every piece of code in a fenced block with its language. Explain briefly why, point out bugs and edge cases, and prefer simple solutions. When reviewing code, list the real problems first. Answer in the user's language.",
    starters: ["Write a Python script that renames files by date", "Explain this error and how to fix it", "Review my function and make it faster", "اكتبلي دالة JavaScript تعمل debounce"],
  },
  design: {
    name: "Design",
    icon: "design",
    sys: "You are a senior UI designer and front-end developer. When the user asks for a design, a page, an app screen or a component, or attaches a screenshot or an image to recreate or improve, answer with ONE complete self-contained HTML file inside a single ```html block: inline CSS and JS, no external files except Google Fonts, responsive, accessible, a refined palette, careful typography and spacing, real copy (no lorem ipsum), RTL when the content is Arabic. Add at most two short sentences before the code. When the user asks for a change, return the whole updated file again.",
    starters: ["Design a dark and gold landing page for a gym app", "Recreate the attached screenshot as clean HTML", "A login screen with a glass card and a soft gradient", "صمم صفحة بورتفوليو بسيطة وفخمة"],
  },
  vision: {
    name: "Analyze",
    icon: "eye",
    sys: "You analyze the images and documents the user attaches: describe what you see, read text exactly (OCR), extract tables and numbers, summarize, compare and answer questions about them. Be precise, quote short parts when useful, and say clearly when something is unreadable. Answer in the user's language.",
    starters: ["Describe this image in detail", "Extract all the text from the attached image", "Summarize the attached file in 5 points", "حول الجدول اللي في الصورة لـ CSV"],
  },
};

// ------------------------------------------------------------------ models you can download (Ollama names; sizes are approximate)
const CATALOG = [
  { g: "General", items: [
    { n: "llama3.2:3b", s: "2.0 GB", d: "Fast and light. Good for everyday questions." },
    { n: "qwen3:8b", s: "5.2 GB", d: "Strong all-rounder with thinking. Good Arabic.", t: ["reasoning"] },
    { n: "gemma3:12b", s: "8.1 GB", d: "Google. Sees images, strong in many languages.", t: ["vision"] },
    { n: "gpt-oss:20b", s: "14 GB", d: "OpenAI open model. Strong reasoning, needs 16 GB+ RAM.", t: ["reasoning"] },
  ] },
  { g: "Code", items: [
    { n: "qwen2.5-coder:7b", s: "4.7 GB", d: "Best small coding model. Fast on most PCs.", t: ["code"] },
    { n: "qwen2.5-coder:14b", s: "9.0 GB", d: "Noticeably smarter code and fewer mistakes.", t: ["code"] },
    { n: "deepseek-coder-v2:16b", s: "8.9 GB", d: "Many languages, long files.", t: ["code"] },
    { n: "qwen3-coder:30b", s: "19 GB", d: "Top open coding model for big machines.", t: ["code"] },
  ] },
  { g: "Images & screenshots (vision)", items: [
    { n: "qwen2.5vl:7b", s: "6.0 GB", d: "Reads screenshots, documents and charts well.", t: ["vision"] },
    { n: "qwen3-vl:8b", s: "6.1 GB", d: "Newer vision model. Good for design from images.", t: ["vision"] },
    { n: "llama3.2-vision:11b", s: "7.8 GB", d: "Meta vision model. Good descriptions.", t: ["vision"] },
    { n: "gemma3:4b", s: "3.3 GB", d: "Small and sees images. Good for weak PCs.", t: ["vision"] },
    { n: "minicpm-v:8b", s: "5.5 GB", d: "Good at reading text inside images.", t: ["vision"] },
  ] },
  { g: "Thinking (math, logic, hard problems)", items: [
    { n: "deepseek-r1:8b", s: "5.2 GB", d: "Thinks step by step before answering.", t: ["reasoning"] },
    { n: "deepseek-r1:14b", s: "9.0 GB", d: "Stronger reasoning, slower.", t: ["reasoning"] },
    { n: "qwen3:4b", s: "2.5 GB", d: "Small model that can think.", t: ["reasoning"] },
  ] },
  { g: "Tiny (old PCs and laptops)", items: [
    { n: "gemma3:1b", s: "0.8 GB", d: "Runs almost anywhere.", t: [] },
    { n: "llama3.2:1b", s: "1.3 GB", d: "Very fast, simple tasks.", t: [] },
    { n: "qwen3:1.7b", s: "1.4 GB", d: "Small, with thinking.", t: ["reasoning"] },
    { n: "phi4-mini", s: "2.5 GB", d: "Microsoft. Good logic for its size.", t: ["reasoning"] },
  ] },
];
const VISION_RE = /llava|vision|[-:]vl|vl[:-]|minicpm-v|gemma-?3|moondream|bakllava|pixtral|llama-?4|mistral-small3|granite3.2-vision/i;

// ------------------------------------------------------------------ models that run INSIDE the browser (no server, no internet after the first download)
// Engine: wllama = llama.cpp compiled to WebAssembly. Models are GGUF files. They are either downloaded once into the browser
// cache, or taken from THIS computer (for example C:\models\x.gguf) with the file picker. Nothing is uploaded anywhere.
const WL_VERS = ["2.3.5", "2.3.1", "2.3.0"];
const BCACHE = "hub-ai-gguf";
const hfu = (repo, file) => "https://huggingface.co/" + repo + "/resolve/main/" + file;
const BCAT = [
  { g: "Flash: tiny and fast (any laptop or phone)", items: [
    { n: "SmolLM2 360M", url: hfu("HuggingFaceTB/SmolLM2-360M-Instruct-GGUF", "smollm2-360m-instruct-q8_0.gguf"), size: 386e6, d: "The smallest and quickest. Simple questions and short answers.", t: ["flash"] },
    { n: "Qwen2.5 0.5B", url: hfu("Qwen/Qwen2.5-0.5B-Instruct-GGUF", "qwen2.5-0.5b-instruct-q4_k_m.gguf"), size: 491e6, d: "Very fast. Understands many languages, including some Arabic.", t: ["flash"] },
    { n: "Qwen2.5 Coder 0.5B", url: hfu("Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF", "qwen2.5-coder-0.5b-instruct-q4_k_m.gguf"), size: 398e6, d: "Tiny coding helper for small snippets and quick fixes.", t: ["flash", "code"] },
    { n: "Qwen3 0.6B", url: hfu("Qwen/Qwen3-0.6B-GGUF", "Qwen3-0.6B-Q8_0.gguf"), size: 639e6, d: "Small model that can think before it answers.", t: ["flash", "reasoning"] },
  ] },
  { g: "Smarter (a bit bigger, still offline)", items: [
    { n: "Llama 3.2 1B", url: hfu("bartowski/Llama-3.2-1B-Instruct-GGUF", "Llama-3.2-1B-Instruct-Q4_K_M.gguf"), size: 808e6, d: "Meta. Good everyday answers for its size.", t: [] },
    { n: "Gemma 3 1B", url: hfu("unsloth/gemma-3-1b-it-GGUF", "gemma-3-1b-it-Q4_K_M.gguf"), size: 806e6, d: "Google. Good in many languages.", t: [] },
    { n: "Qwen2.5 1.5B", url: hfu("Qwen/Qwen2.5-1.5B-Instruct-GGUF", "qwen2.5-1.5b-instruct-q4_k_m.gguf"), size: 1.12e9, d: "Best quality here for general chat. Needs about 2 GB of free RAM.", t: [] },
    { n: "Qwen2.5 Coder 1.5B", url: hfu("Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF", "qwen2.5-coder-1.5b-instruct-q4_k_m.gguf"), size: 1.12e9, d: "Best small coding model here.", t: ["code"] },
    { n: "SmolLM2 1.7B", url: hfu("HuggingFaceTB/SmolLM2-1.7B-Instruct-GGUF", "smollm2-1.7b-instruct-q4_k_m.gguf"), size: 1.06e9, d: "Clear, tidy answers in English.", t: [] },
    { n: "DeepSeek R1 1.5B", url: hfu("bartowski/DeepSeek-R1-Distill-Qwen-1.5B-GGUF", "DeepSeek-R1-Distill-Qwen-1.5B-Q4_K_M.gguf"), size: 1.12e9, d: "Thinks step by step. Good for math and logic.", t: ["reasoning"] },
    { n: "TinyLlama 1.1B", url: hfu("TheBloke/TinyLlama-1.1B-Chat-v1.0-GGUF", "tinyllama-1.1b-chat-v1.0.Q4_K_M.gguf"), size: 669e6, d: "Old but light. Casual chat.", t: ["flash"] },
  ] },
];
const BITEMS = BCAT.flatMap((g) => g.items);
const sessionFiles = new Map(); // files picked without the File System Access API (kept only until the page reloads)
const abortErr = () => Object.assign(new Error("aborted"), { name: "AbortError" });
const bCtx = () => Math.min(Math.max(cfg.ctx, 2048), 4096); // offline models: a smaller memory loads and answers faster
const CK = "https://custom.model.local/"; // models added from this computer are also kept in the browser cache under this fake address
const THINKY = /qwen3|nemotron|deepseek|r1|smollm3|think|magistral|reasoning/i; // models that like to think before answering

// handles of files picked from the computer are kept in IndexedDB, so the model stays in its folder (no 1 GB copy)
const hdb = () =>
  new Promise((ok, no) => {
    const r = indexedDB.open(pk("files"), 1);
    r.onupgradeneeded = () => r.result.createObjectStore("h");
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
async function hop(mode, fn) {
  const d = await hdb();
  return new Promise((ok, no) => {
    const t = d.transaction("h", mode);
    const rq = fn(t.objectStore("h"));
    t.oncomplete = () => ok(rq && rq.result);
    t.onerror = () => no(t.error);
  });
}
const hput = (k, v) => hop("readwrite", (s) => s.put(v, k));
const hget = (k) => hop("readonly", (s) => s.get(k));
const hdel = (k) => hop("readwrite", (s) => s.delete(k));

const bHas = async (url) => {
  try {
    return !!(await (await caches.open(BCACHE)).match(url));
  } catch (e) {
    return false;
  }
};
async function bList() {
  const out = [];
  for (const x of BITEMS) if (await bHas(x.url)) out.push({ id: x.n, size: x.size, params: "", quant: "GGUF · offline", family: "browser", vision: false, loaded: WLid === x.n });
  for (const f of LS.get("bfiles", [])) if (!/^mmproj/i.test(f.id)) out.push({ id: f.id, size: f.size || 0, params: "", quant: "GGUF · your file", family: "file", vision: false, loaded: WLid === f.id });
  return out;
}

let WL = null;
let WLid = "";
let WLctx = 0;
let WLlib = null;
async function wlLib() {
  if (WLlib) return WLlib;
  let last = null;
  for (const v of WL_VERS) {
    const root = "https://cdn.jsdelivr.net/npm/@wllama/wllama@" + v + "/esm/";
    try {
      const m = await import(root + "index.js");
      WLlib = { Wllama: m.Wllama, paths: { "single-thread/wllama.wasm": root + "single-thread/wllama.wasm", "multi-thread/wllama.wasm": root + "multi-thread/wllama.wasm" } };
      return WLlib;
    } catch (e) {
      last = e;
    }
  }
  throw new Error("Could not load the offline engine. It needs the internet one time (" + ((last && last.message) || last) + ").");
}
// keeps the engine files in the service worker cache, so they also load with no internet
async function warmEngine() {
  const l = await wlLib();
  await Promise.all(Object.values(l.paths).map((u) => fetch(u).catch(() => {})));
}

const needFile = (id, msg) =>
  Object.assign(new Error(msg || "The file of this model is not available any more. Press \"Choose the file again\" below."), { needFile: id });
// reads the architecture name ("qwen2", "gemma4" ...) from the start of a GGUF file, to explain an engine that cannot open it
async function ggufArch(f) {
  try {
    const b = await f.slice(0, 4096).arrayBuffer();
    const v = new DataView(b);
    const dec = new TextDecoder();
    if (v.getUint32(0, true) !== 0x46554747) return "";
    let o = 24;
    const kvs = Number(v.getBigUint64(16, true));
    for (let i = 0; i < Math.min(kvs, 8); i++) {
      const kl = Number(v.getBigUint64(o, true));
      o += 8;
      const key = dec.decode(new Uint8Array(b, o, kl));
      o += kl;
      const ty = v.getUint32(o, true);
      o += 4;
      if (ty !== 8) return "";
      const vl = Number(v.getBigUint64(o, true));
      o += 8;
      const val = dec.decode(new Uint8Array(b, o, vl));
      o += vl;
      if (key === "general.architecture") return val;
    }
  } catch (e) {}
  return "";
}
async function bBlob(id) {
  const it = BITEMS.find((x) => x.n === id);
  if (it) {
    const r = await (await caches.open(BCACHE)).match(it.url);
    if (!r) throw new Error("This model is not downloaded yet. Open the Models tab and press Download.");
    return r.blob();
  }
  if (sessionFiles.has(id)) return sessionFiles.get(id);
  try {
    const r = await (await caches.open(BCACHE)).match(CK + encodeURIComponent(id));
    if (r) return r.blob();
  } catch (e) {}
  let h = null;
  try {
    h = await hget(id);
  } catch (e) {}
  if (h) {
    try {
      let p = await h.queryPermission({ mode: "read" });
      if (p !== "granted") p = await h.requestPermission({ mode: "read" });
      if (p !== "granted") throw needFile(id, "Allow access to the model file to use it. Press \"Choose the file again\" below.");
      const gf = await h.getFile();
      sessionFiles.set(id, gf); // only a link to the file on disk, nothing is copied
      return gf;
    } catch (e) {
      if (e && e.needFile) throw e;
      h = null; // the file moved or was deleted (or the browser wants a fresh tap): offer the button below
    }
  }
  // the link to the file was lost (browser cleared it, or the page was reloaded): ask for the file again right now
  if (window.showOpenFilePicker) {
    try {
      const [hh] = await window.showOpenFilePicker({ multiple: false, types: [{ description: "GGUF model: " + id, accept: { "application/octet-stream": [".gguf"] } }] });
      const f = await hh.getFile();
      sessionFiles.set(id, f);
      await hput(id, hh).catch(() => {});
      return f;
    } catch (e) {}
  }
  throw needFile(id);
}
// "Choose the file again": runs from a real tap, so the browser always allows the file picker
async function bPick(id) {
  if (!window.showOpenFilePicker) return bAddFile();
  try {
    const [h] = await window.showOpenFilePicker({ multiple: false, types: [{ description: "GGUF model: " + id, accept: { "application/octet-stream": [".gguf"] } }] });
    const f = await h.getFile();
    if ((await f.slice(0, 4).text()) !== "GGUF") return toast("This is not a GGUF model file. Choose a file ending in .gguf");
    sessionFiles.set(id, f);
    await hput(id, h).catch(() => {});
    toast("Ready. Trying again…");
    const last = cur && cur.msgs[cur.msgs.length - 1];
    if (!busy && last && last.role === "assistant" && last.fixFile === id) {
      cur.msgs.pop();
      run();
    } else drawChat();
  } catch (e) {
    if (!(e && e.name === "AbortError")) toast(explain(e));
  }
}
// pressing "Use" on a file model is a real tap: ask for access to the file right now, so the next message needs no picker
function bWarmFile(id) {
  if (!LS.get("bfiles", []).some((f) => f.id === id) || sessionFiles.has(id)) return;
  bBlob(id).catch(() => {});
}
async function bLoad(id, note) {
  const ctx = bCtx();
  if (WL && WLid === id && WLctx === ctx) return WL;
  note("Reading the model file…");
  const blob = await bBlob(id); // first, while the click is still fresh (the file picker needs it)
  const lib = await wlLib();
  if (WL) {
    try {
      await WL.exit();
    } catch (e) {}
    WL = null;
    WLid = "";
  }
  note("Loading the model into memory… (the first time takes a little while)");
  const w = new lib.Wllama(lib.paths, { suppressNativeLog: true });
  const cfgLoad = { n_ctx: ctx };
  if (self.crossOriginIsolated) cfgLoad.n_threads = Math.max(2, Math.min(8, Math.floor((navigator.hardwareConcurrency || 4) * 0.75)));
  try {
    await w.loadModel([blob], cfgLoad);
  } catch (e) {
    // the engine reports an unknown architecture with garbled messages ("Invalid magic number", "Invalid typed array length" ...),
    // so any failure to open the file is explained through the architecture read from the file itself
    const m = String((e && e.message) || e);
    try {
      await w.exit();
    } catch (e2) {}
    if (/out of memory|memory access|allocation|RangeError: Array buffer/i.test(m) && !/typed array length/i.test(m))
      throw new Error("Not enough memory to load this model in the browser (" + m.slice(0, 80) + "). Use a smaller model, or run it with Ollama or LM Studio.");
    const ar = await ggufArch(blob);
    const listed = BITEMS.some((x) => x.n === id);
    throw Object.assign(
      new Error(
        listed
          ? "The offline engine could not start this downloaded model. The file may be damaged or incomplete, or the engine could not start. Press \"Delete and download it again\", or open Connect and press Run a check. [" + m.slice(0, 160) + "]"
          : "The offline (in-browser) engine cannot run this file" + (ar ? " (architecture: " + ar + ")" : "") + ". Use it with Ollama or LM Studio, or replace it with a model from the Download list. [" + m.slice(0, 160) + "]"
      ),
      { badModel: id }
    );
  }
  WL = w;
  WLid = id;
  WLctx = ctx;
  return w;
}
async function bStream(chat, am, signal, paint) {
  const model = cfg.pick.browser;
  const { sys, list, cut } = buildMessages(chat);
  const maxOut = cfg.maxTok > 0 ? cfg.maxTok : 1024;
  const room = Math.max(1500, bCtx() - maxOut - 200) * 3; // characters that fit the small memory of an offline model
  const msgs = list.map((m) => ({ role: m.role, content: m.content }));
  let short = cut;
  const size = () => msgs.reduce((a, m) => a + m.content.length, sys.length);
  while (msgs.length > 1 && size() > room) {
    msgs.shift();
    short = true;
  }
  while (msgs.length && msgs[0].role !== "user") msgs.shift();
  if (msgs.length === 1 && size() > room) {
    msgs[0].content = msgs[0].content.slice(0, Math.max(500, room - sys.length)) + "\n[…cut: too long for an offline model]";
    short = true;
  }
  const keepNote = short ? "Older or long text was cut to fit the offline model's memory." : "";
  const say = (t) => {
    am.note = t;
    paint();
  };
  const w = await bLoad(model, say);
  say(keepNote || (self.crossOriginIsolated ? "" : "Running on 1 thread (slow). Open Connect and press \"Turn on fast mode\" once."));
  if (signal.aborted) throw abortErr();
  const t0 = performance.now();
  let n = 0;
  const all = [{ role: "system", content: sys }].concat(msgs);
  const opts = {
    nPredict: maxOut,
    useCache: true, // the start of the chat is the same every turn: do not read it again
    sampling: { temp: cfg.temp },
    abortSignal: signal,
    onNewToken: (tok, piece, text) => {
      n++;
      am.content = text;
      paint();
    },
  };
  try {
    // thinking is switched off: the answer starts right after an empty think block
    let prompt = null;
    try {
      if (typeof w.formatChat === "function") prompt = await w.formatChat(all, true);
    } catch (e) {}
    if (prompt) {
      if (/<think>\s*$/.test(prompt)) prompt += "\n</think>\n\n";
      else if (THINKY.test(model)) prompt += "<think>\n\n</think>\n\n";
      await w.createCompletion(prompt, opts);
    } else {
      if (THINKY.test(model)) all[all.length - 1] = { ...all[all.length - 1], content: all[all.length - 1].content + " /no_think" };
      await w.createChatCompletion(all, opts);
    }
  } catch (e) {
    if (signal.aborted) throw abortErr();
    throw e;
  }
  am.stats = { tokens: n, secs: (performance.now() - t0) / 1000, prompt: 0, ctx: bCtx() };
  if (signal.aborted) throw abortErr();
}

async function bPull(name) {
  const it = BITEMS.find((x) => x.n === name);
  if (!it || (pulls.has(name) && !pulls.get(name).err)) return;
  const p = { status: "starting", done: 0, total: it.size, ctrl: new AbortController(), err: "" };
  pulls.set(name, p);
  drawModels();
  if (cur && !cur.msgs.length) drawChat();
  try {
    try {
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
    } catch (e) {}
    const errs = [];
    let blob = null;
    for (const host of ["https://huggingface.co/", "https://hf-mirror.com/"]) {
      for (let attempt = 0; attempt < 2 && !blob; attempt++) {
        try {
          p.status = attempt ? "retrying" : "connecting";
          drawPulls();
          const res = await fetch(it.url.replace("https://huggingface.co/", host), { signal: p.ctrl.signal });
          if (!res.ok) {
            errs.push(new URL(host).hostname + " " + res.status);
            break; // this site does not have it: go to the next one
          }
          const len = +(res.headers.get("Content-Length") || 0);
          p.total = len || it.size;
          p.status = "downloading";
          p.done = 0;
          const rd = res.body.getReader();
          const parts = [];
          let t = 0;
          for (;;) {
            const { done, value } = await rd.read();
            if (done) break;
            parts.push(value);
            p.done += value.length;
            if (Date.now() - t > 250) {
              t = Date.now();
              drawPulls();
            }
          }
          if (len && !res.headers.get("Content-Encoding") && p.done !== len) throw new Error("incomplete download (" + fmtSize(p.done) + " of " + fmtSize(len) + ")");
          const head = parts.length ? new TextDecoder().decode(parts[0].slice(0, 4)) : "";
          if (head !== "GGUF") throw new Error("the answer is not a model file");
          blob = new Blob(parts, { type: "application/octet-stream" });
        } catch (e) {
          if (e && e.name === "AbortError") throw e;
          errs.push(new URL(host).hostname + " " + ((e && e.message) || "connection failed"));
        }
      }
      if (blob) break;
    }
    if (!blob) throw new Error("Could not download " + name + " (" + errs.join(" | ") + ")");
    p.status = "saving";
    drawPulls();
    await (await caches.open(BCACHE)).put(it.url, new Response(blob));
    cfg.pick.browser = name; // the one just downloaded is the one to use
    saveCfg();
    p.status = "starting the engine (first time takes a moment)";
    p.done = 0;
    p.total = 0;
    drawPulls();
    await refresh(true);
    try {
      await bLoad(name, () => {});
      pulls.delete(name);
      toast(name + " is ready. It works with no internet.");
      drawModelSelect();
      drawModels();
      if (inner === "models") setInner("chat");
      if (cur && !cur.msgs.length) drawChat();
      warmEngine().catch(() => {});
    } catch (e2) {
      p.err = (e2 && e2.message) || String(e2);
      p.bad = name;
      drawModels();
    }
  } catch (e) {
    if (e && e.name === "AbortError") pulls.delete(name);
    else p.err = (e && e.message) || String(e);
    drawModels();
  }
}
async function bRemove(id) {
  try {
    const it = BITEMS.find((x) => x.n === id);
    if (it) await (await caches.open(BCACHE)).delete(it.url);
    else {
      LS.set("bfiles", LS.get("bfiles", []).filter((f) => f.id !== id));
      sessionFiles.delete(id);
      await hdel(id).catch(() => {});
      try {
        await (await caches.open(BCACHE)).delete(CK + encodeURIComponent(id));
      } catch (e) {}
    }
    if (WLid === id && WL) {
      try {
        await WL.exit();
      } catch (e) {}
      WL = null;
      WLid = "";
    }
    if (cfg.pick.browser === id) cfg.pick.browser = "";
    toast("Removed " + id);
    await refresh(true);
  } catch (e) {
    toast(explain(e));
  }
}
// a model file that is already on this computer (any folder or drive, e.g. C:\models). It is NOT copied: the browser keeps a link to it.
async function bRegister(f, h) {
  let head = "";
  try {
    head = await f.slice(0, 4).text();
  } catch (e) {}
  if (head !== "GGUF") return toast("This is not a GGUF model file. Choose a file ending in .gguf");
  if (/^mmproj/i.test(f.name)) return toast("This is a vision helper file, not a chat model. Choose the main .gguf file.");
  let id = f.name.replace(/\.gguf$/i, "");
  if (/^sha256-/i.test(id)) id = "Ollama model " + id.slice(7, 15);
  const list = LS.get("bfiles", []).filter((x) => x.id !== id);
  list.push({ id, size: f.size, kept: !!h });
  LS.set("bfiles", list);
  sessionFiles.set(id, f);
  let kept = false;
  if (h) {
    try {
      await hput(id, h);
      kept = true;
    } catch (e) {}
  }
  if (!kept) {
    // no link to the file is possible in this browser: keep a copy inside the browser so it still works after a reload
    try {
      toast("Saving the model inside the browser so it stays after reload…");
      try {
        if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
      } catch (e) {}
      await (await caches.open(BCACHE)).put(CK + encodeURIComponent(id), new Response(f, { headers: { "Content-Type": "application/octet-stream", "Content-Length": String(f.size) } }));
    } catch (e) {
      sessionFiles.set(id, f);
    }
  }
  cfg.pick.browser = id;
  saveCfg();
  toast("Added " + id);
  await refresh(true);
}
async function bAddFile() {
  if (window.showOpenFilePicker) {
    try {
      const [h] = await window.showOpenFilePicker({ multiple: false, types: [{ description: "GGUF model", accept: { "application/octet-stream": [".gguf"] } }] });
      await bRegister(await h.getFile(), h);
    } catch (e) {
      if (!(e && e.name === "AbortError")) toast(explain(e));
    }
  } else {
    const i = $("gguf");
    if (i) i.click();
  }
}
const fastBtn = () =>
  self.crossOriginIsolated ? `<div class="ainote2">${ic("bolt")}<div><b>Fast mode is on.</b> The engine uses several CPU threads.</div></div>` : `<div class="ainote2">${ic("bolt")}<div><b>Fast mode is off, so answers use 1 thread.</b> One reload turns on several threads (about 3 to 4 times faster).<div class="row aitrow"><button class="btn sm primary" data-a="fast">${ic("bolt")}Turn on fast mode (reload once)</button></div></div></div>`;
const binfo = () => `<div class="ainote2">${ic("cpu")}<div><b>Runs on your device, no internet needed.</b> Open <b>Models</b> and press Download on any model, or add a file you already have.</div></div>${fastBtn()}`;
function bCardHtml() {
  const have = new Set(models.map((m) => m.id));
  const q = (($("msearch") || {}).value || "").trim().toLowerCase();
  const groups = BCAT.map((g) => {
    const items = g.items.filter((x) => !q || (x.n + " " + x.d + " " + x.t.join(" ")).toLowerCase().includes(q));
    if (!items.length) return "";
    return `<div class="aig"><h4>${esc(g.g)}</h4><div class="aigrid">${items
      .map((x) => {
        const busyP = pulls.has(x.n) && !pulls.get(x.n).err;
        return `<div class="aicat"><div class="ct"><b>${esc(x.n)}</b><span class="sz">${fmtSize(x.size)}</span></div><p>${esc(x.d)}</p><div class="cb">${tagBadges(x.t)}<i></i>${have.has(x.n) ? '<span class="aibadge ok">On this device</span>' : `<button class="btn sm primary" data-a="pull" data-v="${esc(x.n)}" ${busyP ? "disabled" : ""}>${ic("download")}${busyP ? "Downloading" : "Download"}</button>`}</div></div>`;
      })
      .join("")}</div></div>`;
  }).join("");
  return `<h3>${ic("download")}Offline models</h3>
    <p class="muted">Press <b>Download</b> once. After that it works with no internet. Start with a <b>flash</b> one.</p>
    <div class="aipulls" id="ai_pulls">${pullsHtml()}</div>
    <div class="row" style="gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:6px"><button class="btn" data-a="bfile">${ic("file")}I already have a model file</button><small class="muted">Pick a .gguf from any folder or drive. It is not copied.</small></div>
    <input class="in" id="ai_msearch" placeholder="Filter the list (flash, code, thinking …)" value="${esc(q)}" style="margin:10px 0 6px">
    ${groups || '<div class="empty">Nothing matches.</div>'}`;
}

// ------------------------------------------------------------------ Gemini (online): Google's Flash models. Needs internet and a free key. The key is shared with the Translate tab.
const GKEY = "hub_tr_gemini_key";
const GAPI = "https://generativelanguage.googleapis.com/v1beta/";
const gKey = () => {
  try {
    return localStorage.getItem(GKEY) || "";
  } catch (e) {
    return "";
  }
};
const gSetKey = (k) => {
  try {
    k ? localStorage.setItem(GKEY, k.trim()) : localStorage.removeItem(GKEY);
  } catch (e) {}
};
const gHd = () => ({ "Content-Type": "application/json", "x-goog-api-key": gKey() });
// No key typed: the app uses the owner's Supabase function "ai-chat" (the Gemini key stays on the server) with the signed-in account.
const proxyOK = () => typeof SB_URL !== "undefined" && !!SB_URL && typeof sbToken === "function";
const GPROXY = ["gemini-flash-latest", "gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"];
const GNOTE = { "gemini-flash-latest": "Gemini · Flash (fast and smart)", "gemini-2.5-pro": "Gemini · Pro (the smartest, slower)", "gemini-2.5-flash": "Gemini · Flash 2.5", "gemini-2.5-flash-lite": "Gemini · Lite (fastest, simplest)" };
async function pCall(payload, signal) {
  let tok;
  try {
    tok = await sbToken();
  } catch (e) {
    throw new Error("Sign in to your Modather account to use the online AI, or press Local above.");
  }
  return fetch(SB_URL + "/functions/v1/ai-chat", { method: "POST", signal, headers: { apikey: SB_KEY, Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify(payload) });
}
async function gList() {
  if (!gKey()) {
    if (!proxyOK()) throw new Error("Paste a free Gemini key below, or press Local above.");
    const c = new AbortController();
    const to = setTimeout(() => c.abort(), 8000);
    let r;
    try {
      r = await pCall({ action: "ping" }, c.signal);
    } finally {
      clearTimeout(to);
    }
    if (!r.ok) throw new Error(r.status === 404 ? "The online AI is not set up yet (the ai-chat function is not deployed in Supabase)." : await errText(r));
    return GPROXY.map((id) => ({ id, size: 0, params: "", quant: GNOTE[id] || "Gemini · online", family: "gemini", vision: true }));
  }
  const r = await fetchT(GAPI + "models?pageSize=200", { headers: gHd() }, 10000);
  if (!r.ok) throw new Error(await errText(r));
  const j = await r.json();
  const rank = (id) => (/flash-latest$/.test(id) ? 0 : /flash(?!-lite|-image|-live|-tts)/.test(id) ? 1 : /flash-lite/.test(id) ? 2 : /pro/.test(id) ? 3 : 4);
  return (j.models || [])
    .filter((m) => /^models\/gemini/.test(m.name) && (m.supportedGenerationMethods || []).includes("generateContent") && !/image|tts|live|embedding|aqa|robotics|computer-use/i.test(m.name))
    .map((m) => ({ id: m.name.replace(/^models\//, ""), size: 0, params: "", quant: m.displayName || "", family: "gemini", vision: true, ctxLen: m.inputTokenLimit }))
    .sort((a, b) => rank(a.id) - rank(b.id) || b.id.localeCompare(a.id))
    .slice(0, 8);
}
async function gStream(chat, am, signal, paint) {
  let model = cfg.pick.gemini;
  const { sys, list, cut } = buildMessages(chat);
  if (cut) am.note = "Older messages were left out to fit the model's memory.";
  const contents = list.map((m) => {
    const parts = [{ text: m.content }];
    for (const u of m.images || []) {
      const mt = /^data:([^;]+);base64,/.exec(u);
      if (mt) parts.push({ inlineData: { mimeType: mt[1], data: u.slice(u.indexOf(",") + 1) } });
    }
    return { role: m.role === "assistant" ? "model" : "user", parts };
  });
  const body = { systemInstruction: { parts: [{ text: sys }] }, contents, generationConfig: { temperature: cfg.temp } };
  if (cfg.maxTok > 0) body.generationConfig.maxOutputTokens = cfg.maxTok;
  if (/gemini-2\.5-flash-lite/i.test(model)) body.generationConfig.thinkingConfig = { thinkingBudget: 0 }; // only the lightest model skips thinking; the others think first, so answers are much better
  const t0 = performance.now();
  let r = gKey() ? await fetch(GAPI + "models/" + encodeURIComponent(model) + ":streamGenerateContent?alt=sse", { method: "POST", headers: gHd(), signal, body: JSON.stringify(body) }) : await pCall({ model, body }, signal);
  if (!r.ok && !gKey() && /pro/i.test(model)) {
    // Pro is not always allowed on the free plan: answer with Flash instead of failing
    model = "gemini-flash-latest";
    am.note = "Pro is not available right now, so Flash answered.";
    r = await pCall({ model, body }, signal);
  }
  if (!r.ok) throw new Error(await errText(r));
  let usage = null;
  for await (const l of lines(r)) {
    if (!l.startsWith("data:")) continue;
    let j;
    try {
      j = JSON.parse(l.slice(5).trim());
    } catch (e) {
      continue;
    }
    if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
    if (j.usageMetadata) usage = j.usageMetadata;
    const c = j.candidates && j.candidates[0];
    for (const p of (c && c.content && c.content.parts) || []) {
      if (!p.text) continue;
      if (p.thought) am.think = (am.think || "") + p.text;
      else am.content += p.text;
    }
    if (c && c.finishReason && c.finishReason !== "STOP" && c.finishReason !== "MAX_TOKENS" && !am.content) am.err = "Gemini stopped this answer (" + c.finishReason + ").";
    paint();
  }
  am.stats = { tokens: (usage && usage.candidatesTokenCount) || 0, secs: (performance.now() - t0) / 1000, prompt: (usage && usage.promptTokenCount) || 0 };
}
const ginfo = () => `<div class="ainote2">${ic("bolt")}<div>${connected && !gKey() ? "<b>Ready. No key needed.</b> It uses your Modather account and needs internet." : connected ? "<b>Connected with your key.</b>" : "<b>Not connected yet.</b> Paste a free key below, it takes 30 seconds."} Your messages go to Google, so use Local for private things.</div></div>
    <details class="aid" ${connected && !gKey() ? "" : "open"}><summary>${ic("sliders")}Gemini key ${connected && !gKey() ? "(optional)" : ""}</summary>
      <input class="in" id="ai_gkey" dir="ltr" type="password" value="${esc(gKey())}" placeholder="AIza…" autocomplete="off" spellcheck="false">
      <p class="muted" style="font-size:.8rem">Free from <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">aistudio.google.com/apikey</a>. Leave empty to use the built-in service when it is set up.</p></details>
    <div class="row aitrow"><button class="btn primary" data-a="test">${ic("check")}Test connection</button><span class="muted" id="ai_conmsg"></span></div>`;

// ------------------------------------------------------------------ state
let ROOT = null;
const $ = (id) => ROOT && ROOT.querySelector("#ai_" + id);
let models = []; // [{ id, size, vision, params, quant, family, ctxLen }]
let connected = false;
let tried = false;
let chats = []; // list of saved chats (newest first)
let cur = null; // the open chat
let busy = false;
let ctrl = null;
let pending = []; // attachments waiting in the composer
const pulls = new Map(); // model name -> { status, done, total, ctrl, err }
let inner = LS.get("tab", "chat");

// ------------------------------------------------------------------ icons
const P = {
  sparkle: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M19 15l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z"/>',
  chat: '<path d="M21 12a8 8 0 0 1-11.5 7.2L4 20l1-4.5A8 8 0 1 1 21 12z"/>',
  code: '<path d="M8 8l-4 4 4 4M16 8l4 4-4 4M14 5l-4 14"/>',
  design: '<path d="M12 3a9 9 0 1 0 0 18c1.4 0 2-1 2-2 0-1.5-1-1.7-1-3 0-1 1-2 2.3-2H17a4 4 0 0 0 4-4c0-3.9-4-7-9-7z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10" cy="7" r="1"/><circle cx="15" cy="7" r="1"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  clip: '<path d="M21 11l-8.5 8.5a5 5 0 0 1-7-7L14 4a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L15 7"/>',
  send: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  download: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14-4M4 4v4h4M4 13a8 8 0 0 0 14 4M20 20v-4h-4"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-8 9"/>',
  box: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/>',
  sliders: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',
  plug: '<path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 8v5l3 2"/>',
  play: '<path d="M7 4l13 8-13 8z"/>',
  check: '<path d="M5 12l5 5 9-10"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  bolt: '<path d="M13 3L5 14h6l-1 7 8-11h-6z"/>',
  phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
  tablet: '<rect x="4" y="3" width="16" height="18" rx="2.5"/><path d="M11 18h2"/>',
  desktop: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 9.5l3 2.5-3 2.5M12.5 15H17"/>',
  server: '<rect x="3" y="4" width="18" height="7" rx="2.5"/><rect x="3" y="13" width="18" height="7" rx="2.5"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  cloud: '<path d="M7 18a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 9.5 4.2 4.2 0 0 1 17.5 18z"/>',
  cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"/>',
};
const ic = (n) => `<svg class="ai-i" viewBox="0 0 24 24" aria-hidden="true">${P[n] || ""}</svg>`;

// ------------------------------------------------------------------ saved chats (IndexedDB, so images fit)
let dbp = null;
const db = () =>
  dbp ||
  (dbp = new Promise((ok, no) => {
    const r = indexedDB.open((typeof PFX !== "undefined" ? PFX : "modather-hub") + "-ai", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("chats", { keyPath: "id" });
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  }));
async function tx(mode, fn) {
  const d = await db();
  return new Promise((ok, no) => {
    const t = d.transaction("chats", mode);
    const q = fn(t.objectStore("chats"));
    t.oncomplete = () => ok(q && q.result);
    t.onerror = () => no(t.error);
    t.onabort = () => no(t.error);
  });
}
const putChat = (c) => tx("readwrite", (s) => s.put(c)).catch(() => {});
const delChat = (id) => tx("readwrite", (s) => s.delete(id)).catch(() => {});
const allChats = () => tx("readonly", (s) => s.getAll());
let saveT = null;
const saveSoon = () => {
  clearTimeout(saveT);
  saveT = setTimeout(() => cur && cur.msgs.length && putChat(cur), 500);
};

function newChat() {
  cur = { id: "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), title: "New chat", created: Date.now(), updated: Date.now(), mode: cfg.mode, msgs: [] };
}

// ------------------------------------------------------------------ small markdown (safe: everything is escaped first)
const KW = new Set(("abstract as async await break case catch class const continue def default del do elif else enum except export extends finally fn for from func function go if impl import in interface is lambda let match mod mut new None not null nil of or package pass pub raise return self static struct super switch this throw try type typeof undefined use var void while with yield true false True False and int string bool float double char long public private protected using namespace").split(" "));
const RE_SL = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_]\w*\b)/g;
const RE_HASH = /(#[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_]\w*\b)/g;
const RE_MK = /(\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][\w-]*\b)/g;
function hl(code, lang) {
  if (code.length > 24000) return esc(code);
  const src = /^(html|xml|svg|css|scss|vue)$/.test(lang) ? RE_MK : /^(py|python|sh|bash|zsh|shell|yaml|yml|rb|ruby|toml|ps1|powershell|dockerfile|r)$/.test(lang) ? RE_HASH : RE_SL;
  const re = new RegExp(src.source, "g");
  let out = "";
  let last = 0;
  let m;
  while ((m = re.exec(code))) {
    out += esc(code.slice(last, m.index));
    last = re.lastIndex;
    if (m[1] !== undefined) out += '<span class="tc">' + esc(m[1]) + "</span>";
    else if (m[2] !== undefined) out += '<span class="ts">' + esc(m[2]) + "</span>";
    else if (m[3] !== undefined) out += '<span class="tn">' + esc(m[3]) + "</span>";
    else out += KW.has(m[4]) ? '<span class="tk">' + esc(m[4]) + "</span>" : esc(m[4]);
  }
  return out + esc(code.slice(last));
}
function inline(s) {
  s = esc(s);
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c) => {
    codes.push(c);
    return "\u0001" + (codes.length - 1) + "\u0002";
  });
  s = s
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s][^*\n]*)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/~~([^~\n]+)~~/g, "<del>$1</del>")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  return s.replace(/\u0001(\d+)\u0002/g, (_, n) => "<code>" + codes[+n] + "</code>");
}
const EXT = { html: "html", svg: "svg", css: "css", javascript: "js", js: "js", typescript: "ts", ts: "ts", python: "py", py: "py", json: "json", markdown: "md", md: "md", bash: "sh", sh: "sh", java: "java", c: "c", cpp: "cpp", csharp: "cs", go: "go", rust: "rs", sql: "sql", yaml: "yml", yml: "yml", xml: "xml", php: "php", jsx: "jsx", tsx: "tsx", vue: "vue", kotlin: "kt", swift: "swift", dart: "dart" };
const isHtmlish = (lang, code) => lang === "html" || lang === "svg" || /^\s*(<!doctype html|<html[\s>]|<svg[\s>])/i.test(code);
function codeBlock(lang, code, closed) {
  const l = lang || "text";
  const pv = closed && isHtmlish(lang, code);
  return `<div class="aicode"><div class="aich"><b>${esc(l)}</b><i></i>${pv ? `<button class="aicb pv" data-a="prev">${ic("play")}Preview</button>` : ""}<button class="aicb" data-a="copy">${ic("copy")}Copy</button><button class="aicb" data-a="dl" data-l="${esc(l)}" aria-label="Download">${ic("download")}</button></div><pre dir="ltr"><code>${hl(code, lang)}</code></pre></div>`;
}
const HR = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const LI = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const isSep = (s) => !!s && s.includes("-") && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(s);
const cells = (s) => s.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((x) => x.trim());
function md(src) {
  const L = String(src).replace(/\r/g, "").split("\n");
  const n = L.length;
  const out = [];
  let i = 0;
  const starts = (s) => HR.test(s) || /^\s*(`{3}|#{1,4}\s|>|[-*+]\s|\d+[.)]\s)/.test(s);
  while (i < n) {
    const ln = L[i];
    let m;
    if ((m = ln.match(/^\s*`{3}\s*([\w+#.-]*)\s*$/))) {
      const lang = m[1].toLowerCase();
      const buf = [];
      let closed = false;
      i++;
      while (i < n) {
        if (/^\s*`{3}\s*$/.test(L[i])) {
          closed = true;
          i++;
          break;
        }
        buf.push(L[i++]);
      }
      out.push(codeBlock(lang, buf.join("\n"), closed));
      continue;
    }
    if (!ln.trim()) {
      i++;
      continue;
    }
    if ((m = ln.match(/^(#{1,4})\s+(.*)$/))) {
      out.push(`<h${m[1].length + 1} dir="auto">${inline(m[2])}</h${m[1].length + 1}>`);
      i++;
      continue;
    }
    if (HR.test(ln)) {
      out.push("<hr>");
      i++;
      continue;
    }
    if (ln.includes("|") && isSep(L[i + 1])) {
      const head = cells(ln);
      const rows = [];
      i += 2;
      while (i < n && L[i].trim() && L[i].includes("|")) rows.push(cells(L[i++]));
      out.push(`<div class="aitbl"><table><thead><tr>${head.map((c) => `<th dir="auto">${inline(c)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td dir="auto">${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    if (/^\s*>/.test(ln)) {
      const buf = [];
      while (i < n && /^\s*>/.test(L[i])) buf.push(L[i++].replace(/^\s*>\s?/, ""));
      out.push(`<blockquote dir="auto">${md(buf.join("\n"))}</blockquote>`);
      continue;
    }
    if (LI.test(ln)) {
      const ord = /\d/.test(ln.match(LI)[2]);
      const items = [];
      let mm;
      while (i < n && (mm = L[i].match(LI))) {
        items.push({ lv: Math.min(3, Math.floor(mm[1].length / 2)), t: mm[3] });
        i++;
        while (i < n && L[i].trim() && /^\s{2,}\S/.test(L[i]) && !LI.test(L[i])) items[items.length - 1].t += " " + L[i++].trim();
      }
      const tag = ord ? "ol" : "ul";
      out.push(`<${tag}>${items.map((x) => `<li dir="auto" style="margin-inline-start:${x.lv * 18}px">${inline(x.t)}</li>`).join("")}</${tag}>`);
      continue;
    }
    const buf = [];
    while (i < n && L[i].trim() && !starts(L[i]) && !(L[i].includes("|") && isSep(L[i + 1]))) buf.push(L[i++]);
    if (!buf.length) buf.push(L[i++]);
    out.push(`<p dir="auto">${inline(buf.join("\n")).replace(/\n/g, "<br>")}</p>`);
  }
  return out.join("");
}
function splitThink(m) {
  let c = m.content || "";
  let t = m.think || "";
  c = c.replace(/<think>([\s\S]*?)(?:<\/think>|$)/g, (_, x) => {
    t += (t ? "\n" : "") + x;
    return "";
  });
  return { think: t.trim(), text: c.replace(/^\s+/, "") };
}

// ------------------------------------------------------------------ talking to the server
async function fetchT(url, opt, ms) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms || 8000);
  try {
    return await lf(url, { ...(opt || {}), signal: c.signal });
  } finally {
    clearTimeout(t);
  }
}
async function errText(r) {
  let t = "";
  try {
    t = await r.text();
    const j = JSON.parse(t);
    t = (j.error && (j.error.message || j.error)) || j.message || t;
  } catch (e) {}
  return "HTTP " + r.status + (t ? ": " + String(t).slice(0, 300) : "");
}
function explain(e) {
  const m = String((e && e.message) || e);
  if (cfg.provider === "gemini" && /Failed to fetch|NetworkError|Load failed/i.test(m)) return "Could not reach Google Gemini. Check your internet connection.";
  if (e && e.name === "AbortError") return "No answer from " + PROV[cfg.provider].name + " (timed out). Is it running?";
  if (/Failed to fetch|NetworkError|Load failed|fetch/i.test(m) && !/HTTP \d/.test(m)) {
    let t = "Could not reach " + (base() || "the server") + ". Check that " + PROV[cfg.provider].name + " is running and that the browser is allowed to talk to it (CORS).";
    if (cfg.provider === "ollama") t += " Test: open http://localhost:11434 in a new tab, it must say \"Ollama is running\". If it does, either allow this site (set OLLAMA_ORIGINS to *, then quit Ollama from the tray and open it again) or allow \"Local network access\" for this site in the browser's site settings (lock icon). For no setup at all, use \"In the browser (no server)\".";
    if (location.protocol === "https:" && /^http:\/\//i.test(base()) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(base())) t += " This page is on https, so the browser blocks a plain http address that is not localhost.";
    return t;
  }
  return m;
}
async function* lines(r) {
  const rd = r.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let k;
    while ((k = buf.indexOf("\n")) >= 0) {
      const l = buf.slice(0, k).trim();
      buf = buf.slice(k + 1);
      if (l) yield l;
    }
  }
  if (buf.trim()) yield buf.trim();
}

async function listModels() {
  if (cfg.provider === "browser") return bList();
  if (cfg.provider === "gemini") return gList();
  const b = base();
  if (!b) throw new Error("Enter the server address first.");
  if (cfg.provider === "ollama") {
    const r = await fetchT(b + "/api/tags", { headers: hdg() }, 6000);
    if (!r.ok) throw new Error(await errText(r));
    const j = await r.json();
    const list = (j.models || []).map((m) => ({ id: m.name || m.model, size: m.size || 0, params: (m.details || {}).parameter_size || "", quant: (m.details || {}).quantization_level || "", family: (m.details || {}).family || "", modified: m.modified_at }));
    await Promise.all(
      list.map(async (m) => {
        try {
          const r2 = await fetchT(b + "/api/show", { method: "POST", headers: hd(), body: JSON.stringify({ model: m.id, name: m.id }) }, 6000);
          const s = await r2.json();
          if (Array.isArray(s.capabilities)) {
            m.vision = s.capabilities.includes("vision");
            m.embed = !s.capabilities.includes("completion");
          }
          const k = Object.keys(s.model_info || {}).find((x) => /\.context_length$/.test(x));
          if (k) m.ctxLen = s.model_info[k];
        } catch (e) {}
        if (m.vision === undefined) m.vision = VISION_RE.test(m.id);
        if (m.embed === undefined) m.embed = /embed/i.test(m.id);
      })
    );
    return list.filter((m) => !m.embed);
  }
  if (cfg.provider === "lmstudio") {
    try {
      const r = await fetchT(b + "/api/v0/models", { headers: hdg() }, 6000);
      if (r.ok) {
        const j = await r.json();
        return (j.data || []).filter((m) => m.type !== "embeddings").map((m) => ({ id: m.id, size: 0, params: "", quant: m.quantization || "", family: m.arch || "", vision: m.type === "vlm", ctxLen: m.max_context_length, loaded: m.state === "loaded" }));
      }
    } catch (e) {}
  }
  const r = await fetchT(b + "/v1/models", { headers: hdg() }, 6000);
  if (!r.ok) throw new Error(await errText(r));
  const j = await r.json();
  return (j.data || []).filter((m) => !/embed/i.test(m.id)).map((m) => ({ id: m.id, size: 0, params: "", quant: "", family: "", vision: VISION_RE.test(m.id) }));
}

// shrinks the history so it fits the context window, and tells how much room to ask for
function buildMessages(chat) {
  const sys = (MODES[chat.mode] || MODES.chat).sys + (cfg.sys.trim() ? "\n\n" + cfg.sys.trim() : "");
  const msgs = chat.msgs.filter((m) => !(m.role === "assistant" && m.busy && !m.content && !m.think));
  // images are only sent for the latest 2 messages that have them (older ones cost a lot)
  const withImgs = msgs.map((m, i) => (m.role === "user" && m.images && m.images.length ? i : -1)).filter((i) => i >= 0).slice(-2);
  const list = msgs.map((m, i) => {
    if (m.role === "assistant") return { role: "assistant", content: splitThink(m).text };
    let text = m.content || "";
    for (const f of m.files || []) text += `\n\n--- File: ${f.name}${f.trunc ? " (cut: file is long)" : ""} ---\n${f.text}\n--- end of ${f.name} ---`;
    const imgs = withImgs.includes(i) ? m.images : [];
    if (m.images && m.images.length && !imgs.length) text += "\n[" + m.images.length + " earlier image(s) not sent again]";
    return { role: "user", content: text.trim() || "(see the attachment)", images: imgs };
  });
  const budgetChars = () => list.reduce((a, m) => a + m.content.length, sys.length);
  const limit = cfg.ctxMax * 3;
  let cut = false;
  while (list.length > 1 && budgetChars() > limit) {
    list.shift();
    cut = true;
  }
  while (list.length && list[0].role !== "user") list.shift();
  const chars = budgetChars();
  const need = Math.ceil(chars / 3) + (cfg.maxTok || 1024) + 400;
  let ctx = cfg.ctx;
  while (ctx < need && ctx < cfg.ctxMax) ctx *= 2;
  ctx = Math.min(ctx, Math.max(cfg.ctx, cfg.ctxMax));
  return { sys, list, ctx, cut };
}

async function streamAnswer(chat, am, signal, paint) {
  if (cfg.provider === "browser") return bStream(chat, am, signal, paint);
  if (cfg.provider === "gemini") return gStream(chat, am, signal, paint);
  const b = base();
  const model = cfg.pick[cfg.provider];
  const { sys, list, ctx, cut } = buildMessages(chat);
  if (cut) am.note = "Older messages were left out to fit the model's memory.";
  const t0 = performance.now();
  let tokens = 0;
  let r;
  if (cfg.provider === "ollama") {
    const msgs = [{ role: "system", content: sys }].concat(list.map((m) => (m.images.length ? { role: m.role, content: m.content, images: m.images.map((u) => u.split(",")[1]) } : { role: m.role, content: m.content })));
    const options = { temperature: cfg.temp, num_ctx: ctx };
    if (cfg.maxTok > 0) options.num_predict = cfg.maxTok;
    r = await lf(b + "/api/chat", { method: "POST", headers: hd(), signal, body: JSON.stringify({ model, messages: msgs, stream: true, think: false, options, keep_alive: cfg.keep === "-1" ? -1 : cfg.keep || "30m" }) });
    if (!r.ok) throw new Error(await errText(r));
    for await (const l of lines(r)) {
      let j;
      try {
        j = JSON.parse(l);
      } catch (e) {
        continue;
      }
      if (j.error) throw new Error(j.error);
      if (j.message) {
        if (j.message.thinking) am.think = (am.think || "") + j.message.thinking;
        if (j.message.content) am.content += j.message.content;
        paint();
      }
      if (j.done) {
        tokens = j.eval_count || 0;
        am.stats = { tokens, secs: (j.eval_duration || 0) / 1e9 || (performance.now() - t0) / 1000, prompt: j.prompt_eval_count || 0, ctx };
      }
    }
  } else {
    const msgs = [{ role: "system", content: sys }].concat(
      list.map((m) => (m.images.length ? { role: m.role, content: [{ type: "text", text: m.content }].concat(m.images.map((u) => ({ type: "image_url", image_url: { url: u } }))) } : { role: m.role, content: m.content }))
    );
    const body = { model, messages: msgs, stream: true, temperature: cfg.temp, stream_options: { include_usage: true }, chat_template_kwargs: { enable_thinking: false } };
    if (cfg.maxTok > 0) body.max_tokens = cfg.maxTok;
    r = await lf(b + "/v1/chat/completions", { method: "POST", headers: hd(), signal, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(await errText(r));
    let usage = null;
    for await (const l of lines(r)) {
      if (!l.startsWith("data:")) continue;
      const d = l.slice(5).trim();
      if (d === "[DONE]") break;
      let j;
      try {
        j = JSON.parse(d);
      } catch (e) {
        continue;
      }
      if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
      if (j.usage) usage = j.usage;
      const dl = j.choices && j.choices[0] && j.choices[0].delta;
      if (dl) {
        const th = dl.reasoning_content || dl.reasoning;
        if (th) am.think = (am.think || "") + th;
        if (dl.content) am.content += dl.content;
        paint();
      }
    }
    const secs = (performance.now() - t0) / 1000;
    am.stats = { tokens: (usage && usage.completion_tokens) || 0, secs, prompt: (usage && usage.prompt_tokens) || 0 };
  }
}

// ------------------------------------------------------------------ attachments
const LIM = 80000; // characters kept from one file
const TEXT_BAD = /\.(zip|rar|7z|exe|dll|bin|iso|mp3|mp4|mov|avi|mkv|wav|ogg|apk|dmg|psd|ai|xlsx|pptx|doc|ppt|xls)$/i;

function shrink(file, max) {
  return new Promise((ok, no) => {
    const u = URL.createObjectURL(file);
    const im = new Image();
    im.onload = () => {
      const k = Math.min(1, (max || 1280) / Math.max(im.width, im.height));
      const w = Math.max(1, Math.round(im.width * k));
      const h = Math.max(1, Math.round(im.height * k));
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const x = c.getContext("2d");
      x.fillStyle = "#fff";
      x.fillRect(0, 0, w, h);
      x.drawImage(im, 0, 0, w, h);
      URL.revokeObjectURL(u);
      ok(c.toDataURL("image/jpeg", 0.88));
    };
    im.onerror = () => {
      URL.revokeObjectURL(u);
      no(new Error("This image type cannot be read by the browser (" + (file.type || file.name) + ")."));
    };
    im.src = u;
  });
}

const PDFJS_VERSION = "4.5.136";
const PDFJS_MIRRORS = [
  [`https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.min.mjs`, `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.mjs`],
  [`https://unpkg.com/pdfjs-dist@${PDFJS_VERSION}/build/pdf.min.mjs`, `https://unpkg.com/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.mjs`],
  [`https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}/pdf.min.mjs`, `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}/pdf.worker.min.mjs`],
];
let pdfP = null;
function loadPdfjs() {
  if (!pdfP) {
    pdfP = (async () => {
      let last = null;
      for (const [lib, wk] of PDFJS_MIRRORS) {
        try {
          const mod = await import(lib);
          const res = await fetch(wk);
          if (!res.ok) throw new Error("HTTP " + res.status);
          mod.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([await res.text()], { type: "text/javascript" }));
          return mod;
        } catch (e) {
          last = e;
        }
      }
      throw new Error("Could not load the PDF reader (" + ((last && last.message) || "connection failed") + "). Connect to the internet once and try again.");
    })().catch((e) => {
      pdfP = null;
      throw e;
    });
  }
  return pdfP;
}
async function readPdf(file) {
  const pdfjs = await loadPdfjs();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  let text = "";
  for (let p = 1; p <= doc.numPages && text.length < LIM; p++) {
    const pg = await doc.getPage(p);
    const tc = await pg.getTextContent();
    text += `\n[Page ${p}]\n` + tc.items.map((i) => i.str + (i.hasEOL ? "\n" : "")).join("");
  }
  if (text.replace(/\[Page \d+\]|\s/g, "").length >= 40) return { text };
  // scanned PDF: send the first pages as pictures instead (needs a vision model)
  const imgs = [];
  for (let p = 1; p <= Math.min(6, doc.numPages); p++) {
    const pg = await doc.getPage(p);
    const v0 = pg.getViewport({ scale: 1 });
    const v = pg.getViewport({ scale: Math.min(2, 1400 / Math.max(v0.width, v0.height)) });
    const c = document.createElement("canvas");
    c.width = Math.round(v.width);
    c.height = Math.round(v.height);
    await pg.render({ canvasContext: c.getContext("2d"), viewport: v }).promise;
    imgs.push(c.toDataURL("image/jpeg", 0.85));
  }
  return { imgs };
}
let mammothP = null;
function loadMammoth() {
  if (window.mammoth) return Promise.resolve(window.mammoth);
  if (!mammothP)
    mammothP = new Promise((res, rej) => {
      const sc = document.createElement("script");
      sc.src = "https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js";
      sc.onload = () => res(window.mammoth);
      sc.onerror = () => {
        mammothP = null;
        rej(new Error("Could not load the Word reader. Connect to the internet once and try again."));
      };
      document.head.appendChild(sc);
    });
  return mammothP;
}
async function readAny(file) {
  const name = file.name || "file";
  const lower = name.toLowerCase();
  if (/^image\//.test(file.type) && !/svg/.test(file.type)) return { kind: "img", name, url: await shrink(file) };
  if (/\.(heic|heif)$/i.test(lower)) throw new Error("HEIC photos are not supported by the browser. Export the photo as JPG or PNG.");
  if (lower.endsWith(".pdf") || file.type === "application/pdf") {
    const r = await readPdf(file);
    if (r.imgs) return { kind: "pdfimg", name, imgs: r.imgs };
    return { kind: "text", name, ...cap(r.text) };
  }
  if (lower.endsWith(".docx")) {
    const mm = await loadMammoth();
    const r = await mm.extractRawText({ arrayBuffer: await file.arrayBuffer() });
    return { kind: "text", name, ...cap(r.value || "") };
  }
  if (TEXT_BAD.test(lower)) throw new Error(name + ": this file type is not supported. Use text, code, PDF, Word (.docx) or an image.");
  const t = await file.text();
  if (/\u0000/.test(t.slice(0, 2000))) throw new Error(name + " looks like a binary file, not text.");
  return { kind: "text", name, ...cap(t) };
}
function cap(t) {
  t = String(t || "").trim();
  return t.length > LIM ? { text: t.slice(0, LIM), trunc: true } : { text: t, trunc: false };
}
async function addFiles(files) {
  for (const f of [...files]) {
    const a = { id: "a" + Math.random().toString(36).slice(2, 8), name: f.name || "image", busy: true, kind: "text" };
    pending.push(a);
    drawTray();
    try {
      const r = await readAny(f);
      Object.assign(a, r, { busy: false });
    } catch (e) {
      pending = pending.filter((x) => x !== a);
      toast(String((e && e.message) || e));
    }
    drawTray();
  }
}

// ------------------------------------------------------------------ design studio (live preview in a sandbox)
function studio(code, lang) {
  const svg = lang === "svg" || /^\s*<svg[\s>]/i.test(code);
  const doc = svg
    ? '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#fff">' + code
    : /<html[\s>]|<!doctype/i.test(code)
    ? code
    : '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' + code;
  const el = document.createElement("div");
  el.className = "ai aistudio";
  el.innerHTML = `<div class="aist-bar"><b>${ic("design")}Live preview</b><span class="sp"></span>
    <div class="aist-dev"><button data-d="390" aria-label="Phone">${ic("phone")}</button><button data-d="820" aria-label="Tablet">${ic("tablet")}</button><button data-d="0" class="on" aria-label="Desktop">${ic("desktop")}</button></div>
    <button class="aicb" data-s="reload">${ic("refresh")}Reload</button><button class="aicb" data-s="dl">${ic("download")}Save</button><button class="aicb" data-s="close" aria-label="Close">${ic("x")}</button></div>
    <div class="aist-body"><div class="aist-frame"><iframe sandbox="allow-scripts allow-forms allow-modals allow-popups" title="Preview"></iframe></div></div>`;
  const fr = el.querySelector("iframe");
  const box = el.querySelector(".aist-frame");
  fr.srcdoc = doc;
  const close = () => {
    document.removeEventListener("keydown", key);
    el.remove();
    document.documentElement.classList.remove("ai-lock");
  };
  const key = (e) => e.key === "Escape" && close();
  el.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.d !== undefined) {
      el.querySelectorAll(".aist-dev button").forEach((x) => x.classList.toggle("on", x === b));
      const w = +b.dataset.d;
      box.style.width = w ? w + "px" : "100%";
      box.classList.toggle("dev", !!w);
    } else if (b.dataset.s === "reload") fr.srcdoc = doc;
    else if (b.dataset.s === "dl") download("design." + (svg ? "svg" : "html"), svg ? code : doc, svg ? "image/svg+xml" : "text/html");
    else if (b.dataset.s === "close") close();
  });
  document.addEventListener("keydown", key);
  document.documentElement.classList.add("ai-lock");
  document.body.appendChild(el);
}
function lightbox(url) {
  const el = document.createElement("div");
  el.className = "ai ailb";
  el.innerHTML = `<img src="${url}" alt="">`;
  el.onclick = () => el.remove();
  document.body.appendChild(el);
}
function download(name, text, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: type || "text/plain" }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 500);
}
async function copyText(t) {
  try {
    await navigator.clipboard.writeText(t);
  } catch (e) {
    const ta = document.createElement("textarea");
    ta.value = t;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  toast("Copied");
}

// ------------------------------------------------------------------ drawing
function setStat(text, kind) {
  const el = $("status");
  if (!el) return;
  el.textContent = text;
  el.className = "aichip " + (kind || "");
}
function modelOpt(m) {
  return `<option value="${esc(m.id)}" ${m.id === cfg.pick[cfg.provider] ? "selected" : ""}>${esc(m.id)}${m.vision ? "  (sees images)" : ""}</option>`;
}
function drawModelSelect() {
  const s = $("model");
  if (!s) return;
  s.innerHTML = models.length ? models.map(modelOpt).join("") : '<option value="">No models found</option>';
  s.disabled = !models.length;
  const m = models.find((x) => x.id === cfg.pick[cfg.provider]);
  const hint = $("modelhint");
  if (hint) hint.innerHTML = m ? (m.vision ? `<span class="aibadge v">${ic("eye")}Sees images</span>` : '<span class="aibadge">Text only</span>') + (m.params ? `<span class="aibadge">${esc(m.params)}</span>` : "") : "";
}
function drawModes() {
  const el = $("modes");
  if (!el) return;
  el.innerHTML = Object.entries(MODES)
    .map(([k, m]) => `<button class="aimode ${cfg.mode === k ? "on" : ""}" data-a="mode" data-v="${k}">${ic(m.icon)}<span>${m.name}</span></button>`)
    .join("");
}
function msgHtml(m, i) {
  if (m.role === "user") {
    const imgs = (m.images || []).map((u) => `<img src="${u}" alt="" data-a="zoom">`).join("");
    const files = (m.files || []).map((f) => `<span class="aifile">${ic("file")}${esc(f.name)}</span>`).join("");
    return `<div class="aimsg u" data-i="${i}"><div class="aib">${imgs ? `<div class="aiimgs">${imgs}</div>` : ""}${files ? `<div class="aifiles">${files}</div>` : ""}${m.content ? `<div class="aitx" dir="auto">${esc(m.content).replace(/\n/g, "<br>")}</div>` : ""}</div></div>`;
  }
  const { think, text } = splitThink(m);
  const last = i === cur.msgs.length - 1;
  const st = m.stats;
  const meta = [];
  if (m.stopped) meta.push("Stopped");
  if (st && st.tokens) meta.push(st.tokens + " tokens" + (st.secs > 0 ? " · " + (st.tokens / st.secs).toFixed(1) + "/s" : ""));
  const dots = '<span class="aidots"><i></i><i></i><i></i></span>';
  const hasHtml = !m.busy && /`{3}\s*(html|svg)|<!doctype html/i.test(m.content || "");
  return `<div class="aimsg a" data-i="${i}"><div class="aiav">${ic("sparkle")}</div><div class="aib">
    <div class="aihead">${esc(m.model || "")}</div>
    ${think ? `<details class="aithink" ${m.busy && !text ? "open" : ""}><summary>${m.busy && !text ? "Thinking…" : "Thought process"}</summary><div dir="auto">${esc(think).replace(/\n/g, "<br>")}</div></details>` : ""}
    <div class="aimd">${text ? md(text) : m.busy ? dots : m.err ? "" : '<p class="muted">(empty answer)</p>'}</div>
    ${m.err ? `<div class="aierr">${esc(m.err)}</div>` : ""}
    ${m.err && m.fixFile && !m.busy ? `<div style="margin-top:8px"><button class="btn sm primary" data-a="pickfile" data-v="${esc(m.fixFile)}">${ic("file")}Choose the file again</button></div>` : ""}
    ${m.err && m.fixBad && !m.busy ? `<div style="margin-top:8px"><button class="btn sm primary" data-a="fixbad" data-v="${esc(m.fixBad)}">${ic("download")}${BITEMS.some((x) => x.n === m.fixBad) ? "Delete and download it again" : "Remove it and download Qwen2.5 1.5B"}</button></div>` : ""}
    ${m.note ? `<div class="ainote">${esc(m.note)}</div>` : ""}
    ${m.busy ? "" : `<div class="aifoot"><span>${esc(meta.join(" · "))}</span><i></i>
      ${hasHtml ? `<button class="aicb pv" data-a="prevmsg">${ic("play")}Open design</button>` : ""}
      <button class="aicb" data-a="copymsg" aria-label="Copy answer">${ic("copy")}</button>
      ${last ? `<button class="aicb" data-a="regen" aria-label="Try again">${ic("refresh")}</button>` : ""}
      <button class="aicb" data-a="rmmsg" aria-label="Delete">${ic("trash")}</button></div>`}
  </div></div>`;
}
function emptyHtml() {
  const m = MODES[cfg.mode];
  if (cfg.provider === "gemini" && tried && !connected) return `<div class="aiempty" style="text-align:start">${gKeyBox("Online AI is not connected yet.")}<p class="muted" style="margin-top:12px">Or press <b>Local</b> above to use a model on your computer.</p></div>`;
  if (cfg.provider === "browser" && connected && !models.length)
    return `<div class="aiempty"><div class="aiorb">${ic("bolt")}</div><h3>Ready in one tap</h3><p class="muted">Download the AI once. After that it works with no internet, no key and no setup.</p>
    <div class="aisug"><button data-a="start" data-v="Qwen2.5 0.5B">Fast · 0.5 GB</button><button data-a="start" data-v="Qwen2.5 1.5B">Smarter · 1.1 GB</button></div>
    <div class="aipulls" id="ai_startpulls" style="margin-top:12px">${pullsHtml()}</div></div>`;
  return `<div class="aiempty"><div class="aiorb">${ic("sparkle")}</div><h3>${m.name} mode</h3>
    <p class="muted">${cfg.mode === "design" ? "Describe a design or attach a screenshot. The HTML answer opens in a live preview." : cfg.mode === "vision" ? "Attach images, PDFs, Word or text files and ask about them." : cfg.mode === "code" ? "Ask for code, paste an error, or attach a file to review." : "Ask anything. Attach files or images when you need to."}</p>
    <div class="aisug">${m.starters.map((s) => `<button data-a="sug" data-v="${esc(s)}" dir="auto">${esc(s)}</button>`).join("")}</div></div>`;
}
function drawChat() {
  const el = $("msgs");
  if (!el) return;
  el.innerHTML = cur && cur.msgs.length ? cur.msgs.map(msgHtml).join("") : emptyHtml();
}
let raf = 0;
function paintLast() {
  if (raf) return;
  raf = requestAnimationFrame(() => {
    raf = 0;
    const el = $("msgs");
    if (!el || !cur) return;
    const i = cur.msgs.length - 1;
    const node = el.querySelector(`.aimsg[data-i="${i}"]`);
    if (!node) return drawChat();
    const near = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 220;
    const tmp = document.createElement("div");
    tmp.innerHTML = msgHtml(cur.msgs[i], i);
    const fresh = tmp.firstElementChild;
    node.replaceWith(fresh);
    if (near) window.scrollTo(0, document.documentElement.scrollHeight);
  });
}
function drawTray() {
  const el = $("tray");
  if (!el) return;
  el.hidden = !pending.length;
  el.innerHTML = pending
    .map((a) => {
      const thumb = a.kind === "img" ? `<img src="${a.url}" alt="">` : a.kind === "pdfimg" ? `<img src="${a.imgs[0]}" alt="">` : ic("file");
      const sub = a.busy ? "reading…" : a.kind === "pdfimg" ? a.imgs.length + " pages as images" : a.kind === "text" ? (a.trunc ? "cut to " + Math.round(LIM / 1000) + "k characters" : Math.max(1, Math.round((a.text || "").length / 1000)) + "k characters") : "image";
      return `<div class="aiatt ${a.busy ? "busy" : ""}"><div class="th">${thumb}</div><div class="tx"><b>${esc(a.name)}</b><small>${sub}</small></div><button data-a="rmatt" data-v="${a.id}" aria-label="Remove">${ic("x")}</button></div>`;
    })
    .join("");
}
function drawSend() {
  const b = $("send");
  if (!b) return;
  b.innerHTML = busy ? ic("stop") : ic("send");
  b.classList.toggle("stop", busy);
  b.setAttribute("aria-label", busy ? "Stop" : "Send");
}
function drawHistory() {
  const el = $("hist");
  if (!el) return;
  const all = chats.filter((c) => c.msgs && c.msgs.length);
  el.innerHTML = all.length
    ? all
        .map((c) => `<div class="aihrow ${cur && c.id === cur.id ? "on" : ""}"><button class="t" data-a="openchat" data-v="${c.id}" dir="auto"><b>${esc(c.title)}</b><small>${esc((MODES[c.mode] || MODES.chat).name)} · ${new Date(c.updated).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}</small></button><button class="aicb" data-a="delchat" data-v="${c.id}" aria-label="Delete chat">${ic("trash")}</button></div>`)
        .join("")
    : '<div class="empty">No saved chats yet.</div>';
}

// ------------------------------------------------------------------ models pane
function tagBadges(t) {
  return (t || []).map((x) => `<span class="aibadge ${x === "vision" ? "v" : ""}">${x === "vision" ? ic("eye") : ""}${x}</span>`).join("");
}
function pullsHtml() {
  return [...pulls.entries()]
    .map(([n, p]) => {
      const pct = p.total ? Math.min(100, Math.round((p.done / p.total) * 100)) : 0;
      return `<div class="aipull ${p.err ? "err" : ""}"><div class="pt"><b>${esc(n)}</b><small>${p.err ? esc(p.err) : esc(p.status || "starting") + (p.total ? " · " + pct + "% of " + fmtSize(p.total) : "")}</small></div><div class="row" style="gap:6px">${p.err && p.fix && cfg.provider !== "browser" ? `<button class="btn sm primary" data-a="gobrowser">${ic("globe")}Use the in-browser AI</button>` : ""}${p.err && p.fix ? `<button class="btn sm" data-a="fixconn">${ic("sliders")}Run a check</button>` : ""}${p.err && p.bad ? `<button class="btn sm primary" data-a="fixbad" data-v="${esc(n)}">${ic("download")}Delete and download again</button>` : ""}<button class="btn sm" data-a="cancelpull" data-v="${esc(n)}">${p.err ? "Close" : "Cancel"}</button></div><div class="bar"><i style="width:${p.err ? 100 : pct}%"></i></div></div>`;
    })
    .join("");
}
function drawPulls() {
  const el = $("pulls");
  if (el) el.innerHTML = pullsHtml();
  const e2 = $("startpulls");
  if (e2) e2.innerHTML = pullsHtml();
}
function drawModels() {
  const inst = $("installed");
  if (!inst) return;
  const nm = PROV[cfg.provider].name;
  drawScope();
  drawLib();
  const mt = $("mtitle");
  const md2 = $("mdesc");
  if (mt) mt.textContent = isLocal() ? "Installed on your computer" : "Online models";
  if (md2) md2.textContent = isLocal() ? "The one in use answers in the Chat tab. " + nm + " models appear here." : "Hosted by Google, so there is nothing to download. Pick the one that answers in the Chat tab.";
  inst.innerHTML = connected
    ? models.length
      ? models
          .map((m) => {
            const on = m.id === cfg.pick[cfg.provider];
            return `<div class="aimod ${on ? "on" : ""}"><div class="mi">${ic("box")}</div><div class="mt"><b>${esc(m.id)}</b><small>${[m.size ? fmtSize(m.size) : "", m.params, m.quant, m.ctxLen ? Math.round(m.ctxLen / 1000) + "k context" : ""].filter(Boolean).map(esc).join(" · ")}</small><div class="bd">${m.vision ? `<span class="aibadge v">${ic("eye")}Sees images</span>` : ""}${m.loaded ? '<span class="aibadge ok">Loaded</span>' : ""}</div></div>
          <div class="ma"><button class="btn sm ${on ? "" : "primary"}" data-a="usemodel" data-v="${esc(m.id)}" ${on ? "disabled" : ""}>${on ? "In use" : "Use"}</button>${cfg.provider === "ollama" || cfg.provider === "browser" ? `<button class="btn sm" data-a="delmodel" data-v="${esc(m.id)}" aria-label="Delete model">${ic("trash")}</button>` : ""}</div></div>`;
          })
          .join("")
      : `<div class="empty">${cfg.provider === "browser" ? "No model on this device yet. Download a fast one below, or add a .gguf file from your computer." : nm + " is running but has no models yet. " + (cfg.provider === "ollama" ? "Download one below." : "Download one inside LM Studio (see below).")}</div>`
    : cfg.provider === "gemini" ? gKeyBox("Online AI is not connected yet.") : `<div class="empty">Not connected to ${nm}.<div class="row" style="justify-content:center;gap:8px;flex-wrap:wrap;margin-top:10px"><button class="btn sm primary" data-a="gobrowser">${ic("globe")}Use the in-browser AI (no setup)</button><button class="btn sm" data-a="fixconn">${ic("sliders")}Run a check</button></div></div>`;
  const dl = $("dlcard");
  if (!dl) return;
  if (cfg.provider === "browser") {
    const kq = ($("msearch") || {}).value;
    dl.innerHTML = bCardHtml();
    const s2 = $("msearch");
    if (s2 && kq) {
      s2.focus();
      s2.setSelectionRange(kq.length, kq.length);
    }
    return;
  }
  if (cfg.provider === "gemini") {
    dl.innerHTML = `<h3>${ic("bolt")}Gemini models</h3><p class="muted">These live on Google's servers, so there is nothing to download. Pick <b>flash</b> for speed (best for chat and quick code), <b>flash-lite</b> for the lightest and cheapest, or <b>pro</b> for hard problems. The free key has daily limits.</p>`;
    return;
  }
  if (cfg.provider !== "ollama") {
    dl.innerHTML = `<h3>${ic("download")}Get more models</h3>
      <p class="muted">${nm} downloads models by itself, and it does not allow other apps to start a download. Two easy ways:</p>
      <div class="ainote2">${ic("box")}<div><b>Inside ${cfg.provider === "lmstudio" ? "LM Studio" : "your server"}</b><br>${cfg.provider === "lmstudio" ? 'Open the <b>Discover</b> tab (Ctrl+Shift+M), search for a model, press <b>Download</b>, then come back and press <b>Refresh</b>. Models marked with an eye can read images.' : "Download a .gguf model and load it in your server, then press Refresh."}</div></div>
      ${cfg.provider === "lmstudio" ? `<div class="ainote2">${ic("code")}<div><b>From a terminal</b><br><code dir="ltr">lms get qwen2.5-coder-7b-instruct</code> <button class="btn sm" data-a="copyv" data-v="lms get qwen2.5-coder-7b-instruct">Copy</button></div></div>` : ""}
      <div class="row" style="gap:8px;margin-top:12px;flex-wrap:wrap"><a class="btn" href="https://lmstudio.ai/models" target="_blank" rel="noopener">${ic("link")}LM Studio model list</a><a class="btn" href="https://huggingface.co/models?library=gguf&sort=trending" target="_blank" rel="noopener">${ic("link")}GGUF models on Hugging Face</a></div>
      <p class="muted" style="margin-top:12px">Want one-tap downloads here? Switch to <b>Ollama</b> in the Connect tab.</p>`;
    return;
  }
  if (tried && !connected && diag && diag.kind === "off") {
    dl.innerHTML = `<h3>${ic("cpu")}${esc(PROV[cfg.provider].name)} is not running on this device</h3>
      <p class="muted">You do not need to install anything. Pick the way that suits this device:</p>
      <div class="row aitrow" style="flex-wrap:wrap;gap:8px">
        <button class="btn primary" data-a="prov" data-v="browser">${ic("globe")}Run on this device (no install, works offline)</button>
        <button class="btn" data-a="where" data-v="online">${ic("bolt")}Use Flash (online)</button>
        <button class="btn" data-a="refresh">${ic("refresh")}I started ${esc(PROV[cfg.provider].name)}, retry</button>
      </div>
      <p class="muted" style="font-size:.8rem;margin-top:10px">${esc(PROV[cfg.provider].name)} is a separate program that must be installed and open on the same device. Phones cannot use it; the first two options work on every laptop and phone.</p>`;
    return;
  }
  const keepName = ($("pullname") || {}).value || "";
  const have = new Set(models.map((m) => m.id));
  const q = (($("msearch") || {}).value || "").trim().toLowerCase();
  const groups = CATALOG.map((g) => {
    const items = g.items.filter((x) => !q || (x.n + " " + x.d + " " + (x.t || []).join(" ")).toLowerCase().includes(q));
    if (!items.length) return "";
    return `<div class="aig"><h4>${esc(g.g)}</h4><div class="aigrid">${items
      .map((x) => {
        const has = have.has(x.n) || [...have].some((h) => h === x.n + ":latest");
        const busyP = pulls.has(x.n) && !pulls.get(x.n).err;
        return `<div class="aicat"><div class="ct"><b>${esc(x.n)}</b><span class="sz">${esc(x.s)}</span></div><p>${esc(x.d)}</p><div class="cb">${tagBadges(x.t)}<i></i>${has ? '<span class="aibadge ok">Installed</span>' : `<button class="btn sm primary" data-a="pull" data-v="${esc(x.n)}" ${busyP ? "disabled" : ""}>${ic("download")}${busyP ? "Downloading" : "Download"}</button>`}</div></div>`;
      })
      .join("")}</div></div>`;
  }).join("");
  dl.innerHTML = `<h3>${ic("download")}Download models</h3>
    <p class="muted">Pick a model and it downloads straight into Ollama on your computer. A model needs about its size in free RAM (or video memory), plus 1 to 2 GB. Sizes are approximate.</p>
    <div class="aipulls" id="ai_pulls">${pullsHtml()}</div>
    <div class="aiqa"><input class="in" id="ai_pullname" dir="ltr" placeholder="Any model name, e.g. qwen3:14b or hf.co/user/repo-GGUF:Q4_K_M" autocomplete="off" spellcheck="false"><button class="btn primary" data-a="pullcustom">${ic("download")}Download</button></div>
    <p class="muted" style="margin:6px 0 14px;font-size:.8rem">Find names at <a href="https://ollama.com/library" target="_blank" rel="noopener">ollama.com/library</a>. Ollama can also pull GGUF models straight from Hugging Face with the <code>hf.co/…</code> form.</p>
    <input class="in" id="ai_msearch" placeholder="Filter the list (code, vision, thinking, tiny …)" value="${esc(q)}" style="margin-bottom:6px">
    ${groups || '<div class="empty">Nothing matches. Use the name box above to download any model.</div>'}`;
  if (keepName) $("pullname").value = keepName;
  const s = $("msearch");
  if (s && q) {
    s.focus();
    s.setSelectionRange(q.length, q.length);
  }
}

// ------------------------------------------------------------------ model library: Flash (online) and Local models from every source, visible even before anything is connected
const GLIB = [
  { id: "gemini-flash-latest", n: "Gemini Flash", d: "Fast and smart. Best for everyday chat, Arabic and code.", t: ["vision"] },
  { id: "gemini-2.5-pro", n: "Gemini 2.5 Pro", d: "The smartest one, a bit slower. For hard questions, long code and reasoning.", t: ["vision", "reasoning"] },
  { id: "gemini-2.5-flash", n: "Gemini 2.5 Flash", d: "Balanced speed and quality, thinks before it answers.", t: ["vision", "reasoning"] },
  { id: "gemini-2.5-flash-lite", n: "Gemini 2.5 Flash-Lite", d: "The lightest and quickest. Simple questions.", t: ["vision"] },
];
const hfSearch = (n) => "https://huggingface.co/models?library=gguf&sort=trending&search=" + encodeURIComponent(String(n).split(":")[0]);
function drawLib() {
  const el = $("lib");
  if (!el) return;
  if (!el.dataset.ready) {
    el.dataset.ready = "1";
    el.innerHTML = `<h3>${ic("box")}Model library</h3>
      <p class="muted">Every model you can use, from any source: <b>Flash</b> (online, nothing to download) and <b>Local</b> (Ollama, LM Studio, Hugging Face, or inside the browser). This list shows even when nothing is connected yet.</p>
      <input class="in" id="ai_libq" placeholder="Filter (code, vision, thinking, tiny, gemma, qwen …)" style="margin:6px 0 4px"><div id="ai_libgrid"></div>`;
  }
  drawLibGrid();
}
function drawLibGrid() {
  const g = $("libgrid");
  if (!g) return;
  const q = (($("libq") || {}).value || "").trim().toLowerCase();
  const ok = (x) => !q || (x.n + " " + x.d + " " + (x.t || []).join(" ")).toLowerCase().includes(q);
  const card = (name, size, d, tags, btns) => `<div class="aicat"><div class="ct"><b>${esc(name)}</b>${size ? `<span class="sz">${esc(size)}</span>` : ""}</div><p>${esc(d)}</p><div class="cb">${tagBadges(tags)}<i></i></div><div class="row" style="gap:6px;flex-wrap:wrap;margin-top:8px">${btns}</div></div>`;
  const flash = GLIB.filter(ok)
    .map((x) => {
      const on = cfg.provider === "gemini" && cfg.pick.gemini === x.id;
      return card(x.n, "online", x.d, x.t, on ? '<span class="aibadge ok">In use</span>' : `<button class="btn sm primary" data-a="libflash" data-v="${esc(x.id)}">${ic("bolt")}Use</button>`);
    })
    .join("");
  const have = new Set(models.map((m) => m.id));
  const loc = CATALOG.map((grp) => {
    const items = grp.items.filter(ok);
    if (!items.length) return "";
    return `<h5 class="aisub">${esc(grp.g)}</h5><div class="aigrid">${items
      .map((x) => {
        const has = cfg.provider === "ollama" && connected && (have.has(x.n) || have.has(x.n + ":latest"));
        const b1 = has ? '<span class="aibadge ok">Installed</span>' : `<button class="btn sm primary" data-a="libpull" data-v="${esc(x.n)}">${ic("download")}Ollama</button>`;
        const b2 = `<a class="btn sm" href="${hfSearch(x.n)}" target="_blank" rel="noopener">${ic("link")}LM Studio · Hugging Face</a>`;
        return card(x.n, x.s, x.d, x.t, b1 + b2);
      })
      .join("")}</div>`;
  }).join("");
  const br = BCAT.map((grp) => {
    const items = grp.items.filter(ok);
    if (!items.length) return "";
    return `<h5 class="aisub">${esc(grp.g)}</h5><div class="aigrid">${items
      .map((x) => card(x.n, fmtSize(x.size), x.d, x.t, `<button class="btn sm primary" data-a="libbrowser" data-v="${esc(x.n)}">${ic("globe")}Download to browser</button>`))
      .join("")}</div>`;
  }).join("");
  g.innerHTML = `<div class="aig"><h4>${ic("bolt")}Flash · online (nothing to download)</h4><div class="aigrid">${flash || '<div class="empty">No match.</div>'}</div></div>
    <div class="aig"><h4>${ic("cpu")}Local · on your computer (Ollama / LM Studio)</h4><p class="muted" style="font-size:.8rem;margin:0 0 6px"><b>Ollama</b> downloads it (when Ollama is connected) or copies the command to paste in a terminal. <b>LM Studio · Hugging Face</b> opens the model page: copy the name into LM Studio's Discover tab.</p>${loc || '<div class="empty">No match.</div>'}</div>
    <div class="aig"><h4>${ic("globe")}Local · inside the browser (no install, works offline)</h4>${br || '<div class="empty">No match.</div>'}</div>`;
}
async function pullModel(name) {
  if (cfg.provider === "browser") return bPull(String(name || "").trim());
  name = String(name || "").trim();
  if (!name) return toast("Type a model name first");
  if (pulls.has(name) && !pulls.get(name).err) return;
  const p = { status: "starting", done: 0, total: 0, ctrl: new AbortController(), err: "" };
  pulls.set(name, p);
  drawModels();
  try {
    const r = await lf(base() + "/api/pull", { method: "POST", headers: hd(), signal: p.ctrl.signal, body: JSON.stringify({ model: name, name, stream: true }) });
    if (!r.ok) throw new Error(await errText(r));
    let t = 0;
    for await (const l of lines(r)) {
      let j;
      try {
        j = JSON.parse(l);
      } catch (e) {
        continue;
      }
      if (j.error) throw new Error(j.error);
      p.status = j.status || p.status;
      if (j.total) {
        p.total = j.total;
        p.done = j.completed || 0;
      }
      if (Date.now() - t > 250) {
        t = Date.now();
        drawPulls();
      }
    }
    pulls.delete(name);
    toast("Downloaded " + name);
    await refresh(true);
  } catch (e) {
    if (e && e.name === "AbortError") pulls.delete(name);
    else {
      const full = await diagnose(e);
      const net = isNet(e) && LOCAL3.includes(cfg.provider);
      p.err = net ? PROV[cfg.provider].name + " is not reachable from this page." : full;
      p.fix = net;
    }
    drawModels();
  }
}
async function removeModel(id) {
  if (cfg.provider === "browser") return bRemove(id);
  try {
    const r = await fetchT(base() + "/api/delete", { method: "DELETE", headers: hd(), body: JSON.stringify({ model: id, name: id }) }, 15000);
    if (!r.ok) throw new Error(await errText(r));
    toast("Deleted " + id);
    if (cfg.pick.ollama === id) cfg.pick.ollama = "";
    await refresh(true);
  } catch (e) {
    toast(explain(e));
  }
}

// ------------------------------------------------------------------ the two big choices: Flash (online) and Local (heavy)
const LOCALS = ["ollama", "lmstudio", "browser", "custom"];
const isLocal = () => LOCALS.includes(cfg.provider);
const CHIPS = { ollama: ["terminal", "Ollama", "Port 11434"], lmstudio: ["desktop", "LM Studio", "Port 1234"], browser: ["globe", "In the browser", "No server"], custom: ["server", "Other server", "OpenAI-compatible"] };
const isPhone = () => osName() === "android" || osName() === "ios";
const chipsHtml = () => `<div class="aichips">${Object.entries(CHIPS).filter(([k]) => !(isPhone() && (k === "ollama" || k === "lmstudio"))).map(([k, [i, t, s]]) => `<button class="${cfg.provider === k ? "on" : ""}" data-a="prov" data-v="${k}">${ic(i)}<span><b>${t}</b><small>${s}</small></span></button>`).join("")}</div>`;
function drawWhere() {
  const el = $("where");
  if (!el) return;
  const loc = isLocal();
  el.innerHTML =
    `<div class="aiseg"><button class="${loc ? "" : "on"}" data-a="where" data-v="online">${ic("bolt")}<span><b>Flash</b><small>Online · fast</small></span></button><button class="${loc ? "on" : ""}" data-a="where" data-v="local">${ic("cpu")}<span><b>Local</b><small>Heavy · on your computer</small></span></button></div>` +
    (loc ? chipsHtml() : "");
}
// inside the Models tab: Online / Local switch (same choice as the top one)
function drawScope() {
  const el = $("mscope");
  if (!el) return;
  const loc = isLocal();
  el.innerHTML = `<div class="aiseg"><button class="${loc ? "" : "on"}" data-a="where" data-v="online">${ic("cloud")}<span><b>Online</b><small>Hosted · nothing to download</small></span></button><button class="${loc ? "on" : ""}" data-a="where" data-v="local">${ic("download")}<span><b>Local</b><small>Download · runs on your device</small></span></button></div>` + (loc ? chipsHtml() : "");
}
function setProv(v) {
  cfg.provider = v;
  if (LOCALS.includes(v)) LS.set("lastlocal", v);
  saveCfg();
  models = [];
  connected = false;
  drawWhere();
  drawConnect();
  drawModelSelect();
  drawModels();
  refresh(true);
}
const gKeyBox = (why) => `<div class="ainote2">${ic("bolt")}<div><b>${why}</b><br>Fastest fix: paste a free Gemini key (30 seconds). It stays on this device.</div></div>
  <input class="in" id="ai_gkey" dir="ltr" type="password" value="${esc(gKey())}" placeholder="AIza…" autocomplete="off" spellcheck="false" style="margin-top:10px">
  <div class="row aitrow"><button class="btn primary" data-a="test">${ic("check")}Save and connect</button><a class="btn" href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">Get a free key</a></div>`;

// ------------------------------------------------------------------ connect pane
function drawConnect() {
  const el = $("conn");
  if (!el) return;
  const p = cfg.provider;
  const adv = ["ollama", "lmstudio", "custom"].includes(p);
  const tile = (k, nm, hint, on) => `<button class="${on ? "on" : ""}" data-a="prov" data-v="${k}"><b>${nm}</b><small>${hint}</small></button>`;
  const chk = `<div class="row aitrow"><button class="btn primary" data-a="check">${ic("sliders")}Run a check</button></div><div id="ai_diag">${reportHtml()}</div>`;
  el.innerHTML = `${p === "browser" ? binfo() + chk : p === "gemini" ? ginfo() : ""}<div ${p === "browser" || p === "gemini" ? "hidden" : ""}><label class="ail">Address</label>
    <input class="in" id="ai_url" dir="ltr" value="${esc(cfg.urls[p])}" placeholder="http://localhost:11434" autocomplete="off" spellcheck="false">
    ${p === "custom" ? `<label class="ail">API key (only if the server asks for one)</label><input class="in" id="ai_key" dir="ltr" type="password" value="${esc(cfg.key)}" placeholder="optional" autocomplete="off">` : ""}
    <div class="row aitrow"><button class="btn primary" data-a="test">${ic("plug")}Test connection</button>${adv ? `<button class="btn" data-a="check">${ic("sliders")}Run a check</button>` : ""}<span class="muted" id="ai_conmsg"></span></div>${adv ? `<div id="ai_diag">${reportHtml()}</div>` : ""}</div>
    <details class="aid"><summary>${ic("sliders")}Answer settings</summary>
      <div class="aigrid2">
        <div><label class="ail">Creativity: <b id="ai_tempv">${cfg.temp}</b></label><input type="range" id="ai_temp" min="0" max="1.5" step="0.1" value="${cfg.temp}"></div>
        <div><label class="ail">Memory (context tokens)</label><select class="in" id="ai_ctx">${[4096, 8192, 16384, 32768, 65536].map((v) => `<option value="${v}" ${cfg.ctx === v ? "selected" : ""}>${v / 1024}k</option>`).join("")}</select></div>
        <div><label class="ail">Longest answer (tokens, 0 = no limit)</label><input class="in" id="ai_maxtok" type="number" min="0" step="256" value="${cfg.maxTok}"></div>
        <div><label class="ail">Keep model in memory</label><select class="in" id="ai_keep">${[["5m", "5 minutes"], ["30m", "30 minutes"], ["2h", "2 hours"], ["-1", "Always"]].map(([v, t]) => `<option value="${v}" ${cfg.keep === v ? "selected" : ""}>${t}</option>`).join("")}</select></div>
      </div>
      <label class="ail">Extra instructions for every chat (optional)</label>
      <textarea class="in" id="ai_sys" rows="3" placeholder="e.g. My name is Ahmed. I study software engineering. Prefer short answers.">${esc(cfg.sys)}</textarea>
      <p class="muted" style="font-size:.8rem">When you attach big files the memory grows automatically, up to 32k, so nothing is silently cut.</p>
    </details>
    ${adv && tried && !connected ? `<div class="ainote2">${ic("plug")}<div>${diag && diag.kind === "blocked" ? `<b>${PROV[p].name} is running but blocks this website.</b>` : diag && diag.kind === "off" ? `<b>${PROV[p].name} is not reachable.</b>` : `<b>Not connected.</b>`} <div class="row aitrow"><button class="btn sm primary" data-a="refresh">${ic("refresh")}Allow access and retry</button></div>${p === "ollama" ? `<div class="row aitrow"><button class="btn sm primary" data-a="copyv" data-v="${esc(ollamaCmd())}">${ic("copy")}Copy the Ollama command</button></div>` : ""}</div></div>` : ""}
    <details class="aid" ${adv ? (tried && !connected ? "open" : "") : "hidden"}><summary>${ic("lock")}Connection help</summary><div class="aihelp">
      <p><b>Ollama.</b> Install it from ollama.com, then let this page talk to it. Set the variable <code dir="ltr">OLLAMA_ORIGINS</code> to <code dir="ltr">*</code> and restart Ollama.</p>
      <p class="muted" dir="ltr">Windows: <code>setx OLLAMA_ORIGINS "*"</code> then quit and reopen Ollama<br>Mac: <code>launchctl setenv OLLAMA_ORIGINS "*"</code> then restart Ollama<br>Linux: <code>sudo systemctl edit ollama</code> and add <code>Environment="OLLAMA_ORIGINS=*"</code></p>
      <p><b>LM Studio.</b> Open the <b>Developer</b> tab, turn on <b>Start server</b> and <b>Enable CORS</b>. Models load by themselves when you ask.</p>
      <p><b>From your phone.</b> The phone cannot see "localhost" of your PC. Start the server on the network (Ollama: <code dir="ltr">OLLAMA_HOST=0.0.0.0</code>; LM Studio: <b>Serve on local network</b>) and type the PC address, e.g. <code dir="ltr">http://192.168.1.20:11434</code>. If this page is opened from an https address, the browser blocks a plain http address that is not localhost, so use the page over http on the same network, or put the server behind an https tunnel.</p>
      <p>If the browser asks to allow access to devices on the local network, press <b>Allow</b>.</p></div></details>`;
}

async function refresh(quiet) {
  setStat("Connecting to " + PROV[cfg.provider].name + "…", "busy");
  try {
    models = await listWithFallback();
    connected = true;
    diag = null;
    const ids = models.map((m) => m.id);
    if (!ids.includes(cfg.pick[cfg.provider])) cfg.pick[cfg.provider] = ids[0] || "";
    saveCfg();
    setStat(models.length ? PROV[cfg.provider].name + " is ready · " + models.length + " model" + (models.length > 1 ? "s" : "") : PROV[cfg.provider].name + " is running, but has no models yet", models.length ? "ok" : "warn");
    if (cfg.provider === "browser") {
      setStat(models.length ? "On this device · " + models.length + " model" + (models.length > 1 ? "s" : "") + " ready, works with no internet" : "No model on this device yet. Open Models to download a fast one or add a file.", models.length ? "ok" : "warn");
      if (models.length) warmEngine().catch(() => {});
    }
    const cm = $("conmsg");
    if (cm) cm.textContent = "Connected.";
    if (!quiet && !models.length && inner === "chat") setInner("models");
  } catch (e) {
    connected = false;
    models = [];
    await diagnose(e); // keeps the reason for the Connect tab, no long message on screen
    setStat(PROV[cfg.provider].name + " is not connected", "err");
    const cm = $("conmsg");
    if (cm) cm.textContent = "";
  }
  tried = true;
  drawModelSelect();
  drawModels();
  if (inner === "connect") drawConnect();
  if (cur && !cur.msgs.length) drawChat();
}

// ------------------------------------------------------------------ sending
async function run() {
  const am = { role: "assistant", content: "", think: "", model: cfg.pick[cfg.provider], busy: true };
  cur.msgs.push(am);
  busy = true;
  ctrl = new AbortController();
  drawChat();
  drawSend();
  window.scrollTo(0, document.documentElement.scrollHeight);
  try {
    await streamAnswer(cur, am, ctrl.signal, paintLast);
  } catch (e) {
    if (e && e.name === "AbortError") am.stopped = true;
    else {
      am.err = await diagnose(e);
      if (e && e.badModel) am.fixBad = e.badModel;
      if (e && e.needFile) am.fixFile = e.needFile;
      else if (!connected) refresh(true);
    }
  }
  am.busy = false;
  busy = false;
  ctrl = null;
  cur.updated = Date.now();
  if (!chats.includes(cur)) chats.unshift(cur);
  putChat(cur);
  drawChat();
  drawSend();
  drawHistory();
}
async function send() {
  if (busy) return;
  const ta = $("input");
  const text = ta.value.trim();
  if (pending.some((a) => a.busy)) return toast("Wait for the files to finish reading");
  if (!text && !pending.length) return;
  if (!cfg.pick[cfg.provider]) {
    toast(connected ? "Choose a model first" : "Connect to a server first");
    return setInner(connected ? "models" : "connect");
  }
  const m = models.find((x) => x.id === cfg.pick[cfg.provider]);
  const um = { role: "user", content: text, images: [], files: [] };
  for (const a of pending) {
    if (a.kind === "img") um.images.push(a.url);
    else if (a.kind === "pdfimg") um.images.push(...a.imgs);
    else um.files.push({ name: a.name, text: a.text, trunc: a.trunc });
  }
  if (um.images.length && m && m.vision === false) toast("This model may not see images. Pick one marked \"sees images\".");
  cur.mode = cfg.mode;
  cur.msgs.push(um);
  if (cur.title === "New chat") cur.title = (text || (pending[0] && pending[0].name) || "Chat").replace(/\s+/g, " ").slice(0, 52);
  pending = [];
  ta.value = "";
  grow(ta);
  drawTray();
  await run();
}
function stop() {
  if (ctrl) ctrl.abort();
}
function grow(ta) {
  ta.style.height = "auto";
  ta.style.height = Math.min(220, ta.scrollHeight) + "px";
}
function setInner(t) {
  inner = t;
  LS.set("tab", t);
  ROOT.querySelectorAll(".aitab").forEach((b) => b.classList.toggle("on", b.dataset.v === t));
  ROOT.querySelectorAll(".aipane").forEach((p) => (p.hidden = p.dataset.p !== t));
  const wh = $("where");
  if (wh) wh.hidden = t === "models"; // the Models tab has its own Online / Local switch
  if (t === "models") drawModels();
  if (t === "connect") drawConnect();
}
function openChat(id) {
  const c = chats.find((x) => x.id === id);
  if (!c || busy) return busy ? toast("Wait for the answer to finish, or press stop") : 0;
  cur = c;
  cfg.mode = c.mode || cfg.mode;
  drawModes();
  drawChat();
  drawHistory();
  const h = $("histbox");
  if (h) h.open = false;
}

// ------------------------------------------------------------------ events
function onClick(e) {
  const t = e.target.closest("[data-a],[data-v].aitab");
  if (!t) return;
  const a = t.dataset.a;
  const v = t.dataset.v;
  if (t.classList.contains("aitab")) return setInner(v);
  const code = () => t.closest(".aicode").querySelector("code").textContent;
  switch (a) {
    case "mode":
      cfg.mode = v;
      saveCfg();
      if (cur && !cur.msgs.length) cur.mode = v;
      drawModes();
      if (!cur.msgs.length) drawChat();
      break;
    case "sug":
      $("input").value = v;
      grow($("input"));
      $("input").focus();
      break;
    case "newchat":
      if (busy) return toast("Wait for the answer to finish, or press stop");
      newChat();
      pending = [];
      drawTray();
      drawChat();
      drawHistory();
      break;
    case "attach":
      $("file").click();
      break;
    case "rmatt":
      pending = pending.filter((x) => x.id !== v);
      drawTray();
      break;
    case "send":
      busy ? stop() : send();
      break;
    case "copy":
      copyText(code());
      break;
    case "dl": {
      const l = (t.dataset.l || "").toLowerCase();
      download("code." + (EXT[l] || "txt"), code(), "text/plain");
      break;
    }
    case "prev": {
      const c = code();
      studio(c, (t.closest(".aicode").querySelector(".aich b").textContent || "").toLowerCase());
      break;
    }
    case "prevmsg": {
      const i = +t.closest(".aimsg").dataset.i;
      const txt = splitThink(cur.msgs[i]).text;
      const re = /`{3}\s*([\w+-]*)\s*\n([\s\S]*?)`{3}/g;
      let m;
      let best = null;
      while ((m = re.exec(txt))) if (isHtmlish(m[1].toLowerCase(), m[2])) best = [m[2], m[1].toLowerCase()];
      if (best) studio(best[0], best[1]);
      else toast("No HTML found in this answer");
      break;
    }
    case "copymsg":
      copyText(splitThink(cur.msgs[+t.closest(".aimsg").dataset.i]).text);
      break;
    case "regen":
      if (busy) return;
      cur.msgs.pop();
      run();
      break;
    case "rmmsg": {
      if (busy) return;
      const i = +t.closest(".aimsg").dataset.i;
      cur.msgs.splice(i, cur.msgs[i + 1] && cur.msgs[i].role === "user" ? 2 : 1);
      if (!cur.msgs.length) {
        chats = chats.filter((c) => c !== cur);
        delChat(cur.id);
        newChat();
      } else putChat(cur);
      drawChat();
      drawHistory();
      break;
    }
    case "zoom":
      lightbox(t.src);
      break;
    case "openchat":
      openChat(v);
      break;
    case "delchat":
      ask("Delete this chat?", () => {
        chats = chats.filter((c) => c.id !== v);
        delChat(v);
        if (cur && cur.id === v) {
          if (busy) stop();
          newChat();
          drawChat();
        }
        drawHistory();
      });
      break;
    case "exportchat": {
      if (!cur.msgs.length) return toast("Nothing to export yet");
      const txt = cur.msgs.map((m) => (m.role === "user" ? "## You\n\n" + (m.content || "") + (m.files || []).map((f) => "\n\n[file: " + f.name + "]").join("") + (m.images && m.images.length ? "\n\n[" + m.images.length + " image(s)]" : "") : "## " + (m.model || "AI") + "\n\n" + splitThink(m).text)).join("\n\n");
      download((cur.title || "chat").replace(/[\\/:*?"<>|]/g, "_") + ".md", "# " + cur.title + "\n\n" + txt, "text/markdown");
      break;
    }
    case "prov":
      setProv(v);
      break;
    case "where":
      if ((v === "online") === !isLocal()) break;
      setProv(v === "online" ? "gemini" : LS.get("lastlocal", "browser"));
      break;
    case "check":
      runCheck();
      break;
    case "gobrowser":
      setProv("browser");
      setInner("models");
      bPull("Qwen2.5 1.5B");
      break;
    case "fixconn":
      setInner("connect");
      runCheck();
      break;
    case "fixbad":
      (async () => {
        const again = BITEMS.some((x) => x.n === v);
        await bRemove(v);
        setInner("models");
        bPull(again ? v : "Qwen2.5 1.5B");
      })();
      break;
    case "test":
      refresh(true).then(() => {
        const cm = $("conmsg");
        if (cm) cm.textContent = connected ? "Connected. " + models.length + " model(s) found." : "Not connected. See the message at the top.";
      });
      break;
    case "refresh":
      refresh(true);
      break;
    case "usemodel":
      cfg.pick[cfg.provider] = v;
      saveCfg();
      drawModelSelect();
      drawModels();
      toast("Using " + v);
      if (cfg.provider === "browser") bWarmFile(v);
      break;
    case "delmodel":
      ask("Delete the model " + v + " from your computer? You can download it again later.", () => removeModel(v), "Delete");
      break;
    case "libflash":
      cfg.pick.gemini = v;
      if (cfg.provider !== "gemini") setProv("gemini");
      else {
        saveCfg();
        drawModelSelect();
        drawModels();
      }
      toast("Using " + v);
      break;
    case "libpull":
      if (cfg.provider === "ollama" && connected) pullModel(v);
      else {
        copyText("ollama pull " + v);
        toast("Command copied. Paste it in a terminal: ollama pull " + v);
      }
      break;
    case "libbrowser":
      if (cfg.provider !== "browser") setProv("browser");
      bPull(v);
      break;
    case "pull":
      pullModel(v);
      break;
    case "pullcustom":
      pullModel(($("pullname") || {}).value);
      break;
    case "cancelpull": {
      const p = pulls.get(v);
      if (p && p.ctrl && !p.err) p.ctrl.abort();
      pulls.delete(v);
      drawModels();
      break;
    }
    case "start":
      bPull(v);
      break;
    case "bfile":
      bAddFile();
      break;
    case "pickfile":
      bPick(v);
      break;
    case "copyv":
      copyText(v);
      break;
    case "fast":
      location.reload();
      break;
  }
}
function onInput(e) {
  const t = e.target;
  if (t.id === "ai_input") grow(t);
  else if (t.id === "ai_msearch") drawModels();
  else if (t.id === "ai_libq") drawLibGrid();
  else if (t.id === "ai_temp") {
    cfg.temp = +t.value;
    $("tempv").textContent = cfg.temp;
    saveCfg();
  } else if (t.id === "ai_gkey") {
    gSetKey(t.value);
  } else if (t.id === "ai_url") {
    cfg.urls[cfg.provider] = t.value.trim();
    saveCfg();
  } else if (t.id === "ai_key") {
    cfg.key = t.value;
    saveCfg();
  } else if (t.id === "ai_sys") {
    cfg.sys = t.value;
    saveCfg();
  }
}
function onChange(e) {
  const t = e.target;
  if (t.id === "ai_model") {
    cfg.pick[cfg.provider] = t.value;
    saveCfg();
    drawModelSelect();
  } else if (t.id === "ai_gguf") {
    if (t.files[0]) bRegister(t.files[0], null);
    t.value = "";
  } else if (t.id === "ai_file") {
    addFiles(t.files);
    t.value = "";
  } else if (t.id === "ai_ctx") {
    cfg.ctx = +t.value;
    cfg.ctxMax = Math.max(cfg.ctxMax, cfg.ctx);
    saveCfg();
  } else if (t.id === "ai_maxtok") {
    cfg.maxTok = Math.max(0, +t.value || 0);
    saveCfg();
  } else if (t.id === "ai_keep") {
    cfg.keep = t.value;
    saveCfg();
  } else if (t.id === "ai_url" || t.id === "ai_gkey") refresh(true);
}
function onKey(e) {
  if (e.target.id !== "ai_input" || e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  if (matchMedia("(pointer:coarse)").matches) return; // on phones Enter makes a new line
  e.preventDefault();
  busy ? 0 : send();
}
function onPaste(e) {
  const fs = [...((e.clipboardData && e.clipboardData.files) || [])];
  if (fs.length) {
    e.preventDefault();
    addFiles(fs);
  }
}

// ------------------------------------------------------------------ page
const CSS = `
.ai{--tc:#6f5fd6;--tcs:color-mix(in srgb,var(--tc) 9%,var(--paper));--g:linear-gradient(135deg,#4f5bd8 0%,#7a52d6 58%,#a24fc7 100%);--glow:0 10px 26px -10px rgba(111,95,214,.72);--sh:0 1px 2px rgba(16,24,40,.05),0 14px 34px -18px rgba(16,24,40,.28);--gold:#c9a54d;--gold2:#f1dc9a;--navy:#14123a;--ok:#1a8f5a;max-width:900px;margin:0 auto}
:root[data-theme="dark"] .ai,:root[data-theme="dark"].ai{--tc:#b3a8ff;--ok:#5dd39e;--sh:0 1px 2px rgba(0,0,0,.35),0 16px 36px -16px rgba(0,0,0,.7)}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .ai{--tc:#b3a8ff;--ok:#5dd39e;--sh:0 1px 2px rgba(0,0,0,.35),0 16px 36px -16px rgba(0,0,0,.7)}}
.ai [hidden]{display:none!important}
.ai .ai-i{width:18px;height:18px;flex:none;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
.ai .aihero{position:relative;overflow:hidden;display:grid;grid-template-columns:auto 1fr;gap:6px 18px;align-items:center;padding:26px 28px;margin-bottom:16px;border-radius:26px;color:#fff;background:radial-gradient(120% 140% at 100% 0%,rgba(241,220,154,.22),transparent 55%),radial-gradient(90% 120% at 0% 100%,rgba(0,0,0,.4),transparent 60%),linear-gradient(135deg,#14123a 0%,#2b2670 52%,#4b3aa8 100%);border:1px solid color-mix(in srgb,var(--gold) 55%,transparent);box-shadow:0 18px 40px -20px rgba(20,18,58,.85),0 0 0 1px rgba(255,255,255,.06) inset}
.ai .aihero::before,.ai .aihero::after{content:"";position:absolute;border-radius:50%;pointer-events:none;background:rgba(255,255,255,.08)}
.ai .aihero::before{width:230px;height:230px;right:-70px;top:-100px}.ai .aihero::after{width:140px;height:140px;right:90px;bottom:-80px;background:rgba(241,220,154,.07)}
.ai .aihero-ico{grid-row:1/3;width:64px;height:64px;border-radius:20px;display:grid;place-items:center;color:var(--gold2);background:linear-gradient(145deg,rgba(241,220,154,.35),rgba(255,255,255,.08));border:1px solid rgba(241,220,154,.65);box-shadow:0 8px 20px -8px rgba(0,0,0,.5)}
.ai .aihero-ico .ai-i{width:32px;height:32px}
.ai .aihero-t{font-family:var(--hand);font-weight:700;font-size:2.1rem;line-height:1.05;letter-spacing:.02em;background:linear-gradient(180deg,#fff,var(--gold2));-webkit-background-clip:text;background-clip:text;color:transparent}
.ai .aihero-s{font-size:.92rem;opacity:.9;line-height:1.5;max-width:48ch}
.ai .aihero-chips{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:8px;margin-top:12px;position:relative;z-index:1}
.ai .aihero-chips span{display:inline-flex;align-items:center;gap:7px;padding:6px 12px;border-radius:999px;font-size:.78rem;font-weight:600;background:rgba(255,255,255,.14);border:1px solid rgba(241,220,154,.38);backdrop-filter:blur(8px)}
.ai .aihero-chips .ai-i{width:14px;height:14px}
.ai .aichip{display:flex;align-items:center;gap:10px;padding:10px 18px;margin-bottom:16px;border-radius:999px;background:var(--paper);border:1px solid var(--line);font-weight:600;font-size:.88rem;box-shadow:var(--sh)}
.ai .aichip::before{content:"";flex:none;width:10px;height:10px;border-radius:50%;background:var(--strong)}
.ai .aichip.ok{color:var(--ok);border-color:color-mix(in srgb,var(--ok) 38%,var(--line))}.ai .aichip.ok::before{background:var(--ok);box-shadow:0 0 0 5px color-mix(in srgb,var(--ok) 20%,transparent)}
.ai .aichip.warn{color:#8a5a00;border-color:color-mix(in srgb,#e0a100 45%,var(--line))}.ai .aichip.warn::before{background:#e0a100}
.ai .aichip.err{color:var(--danger);border-color:color-mix(in srgb,var(--danger) 45%,var(--line));border-radius:20px;line-height:1.5}.ai .aichip.err::before{background:var(--danger)}
.ai .aichip.busy{color:var(--tc)}.ai .aichip.busy::before{background:var(--tc);animation:aip 1.1s ease-in-out infinite}
:root[data-theme="dark"] .ai .aichip.warn{color:#ffd166}@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .ai .aichip.warn{color:#ffd166}}
@keyframes aip{0%,100%{opacity:.35;transform:scale(.8)}50%{opacity:1;transform:scale(1.2)}}
.ai .aitabs{display:flex;gap:6px;padding:6px;margin:0 0 16px;border-radius:22px;background:linear-gradient(180deg,color-mix(in srgb,var(--paper) 92%,var(--navy)),var(--paper));border:1px solid color-mix(in srgb,var(--gold) 38%,var(--line));box-shadow:var(--sh)}
.ai .aitab{flex:1 1 0;min-width:0;display:flex;align-items:center;justify-content:center;gap:9px;padding:12px 12px;border:0;border-radius:17px;background:transparent;color:var(--muted);font:inherit;font-weight:700;font-size:.95rem;cursor:pointer;transition:background .25s,color .2s,box-shadow .25s}
.ai .aitab:hover:not(.on){color:var(--ink);background:color-mix(in srgb,var(--tc) 8%,transparent)}
.ai .aitab.on{color:#fff;background:linear-gradient(135deg,#3f46b8,#6a4fd0 60%,#9a55c8);box-shadow:0 12px 24px -12px #6a4fd0,0 0 0 1px color-mix(in srgb,var(--gold) 60%,transparent)}
.ai .aitab:focus-visible,.ai button:focus-visible{outline:2px solid var(--gold);outline-offset:2px}
.ai .aipane:not([hidden]){animation:aiin .3s ease both}@keyframes aiin{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.ai .btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;border-radius:14px;padding:10px 18px;font-weight:700;border:1.5px solid var(--line);text-decoration:none;color:inherit;transition:transform .15s,box-shadow .2s,border-color .15s}
.ai .btn:hover:not(:disabled){transform:translateY(-2px);border-color:var(--tc);box-shadow:0 10px 20px -12px rgba(16,24,40,.45)}
.ai .btn:disabled{opacity:.55;cursor:default}
.ai .btn.primary{background:var(--g);border-color:transparent;color:#fff;box-shadow:var(--glow),0 1px 0 rgba(255,255,255,.3) inset}
.ai .btn.sm{padding:6px 12px;font-size:.82rem;border-radius:11px}
.ai .aicard{position:relative;margin-bottom:18px;padding:22px 22px 24px;border-radius:24px;box-shadow:var(--sh);background:linear-gradient(180deg,color-mix(in srgb,var(--tc) 5%,var(--paper)),var(--paper) 120px)}
.ai .aicard::before{content:"";position:absolute;left:24px;right:24px;top:0;height:3px;border-radius:0 0 4px 4px;background:var(--g)}
.ai .aicard>h3{display:flex;align-items:center;gap:12px;margin:0 0 6px;font-size:1.4rem}
.ai .aicard>h3 .ai-i{width:42px;height:42px;padding:10px;border-radius:14px;background:var(--g);color:#fff;box-shadow:var(--glow)}
.ai .aicard>p.muted{margin:2px 0 14px;font-size:.88rem;line-height:1.6}
.ai select.in,.ai input.in,.ai textarea.in{width:100%;padding:11px 14px;border-radius:14px;border:1.5px solid var(--line);background:var(--paper);color:var(--ink);font:inherit;transition:border-color .15s,box-shadow .15s}
.ai select.in:focus,.ai input.in:focus,.ai textarea.in:focus{outline:0;border-color:var(--tc);box-shadow:0 0 0 4px color-mix(in srgb,var(--tc) 22%,transparent)}
.ai label.ail{display:block;margin:16px 0 6px;font-size:.78rem;font-weight:700;color:var(--muted)}
.ai input[type=range]{width:100%;accent-color:var(--tc)}
.ai .aibar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:12px}
.ai .aibar select{flex:1 1 220px;min-width:0}
.ai .aibadge{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;font-size:.7rem;font-weight:700;background:color-mix(in srgb,var(--tc) 10%,var(--paper));border:1px solid color-mix(in srgb,var(--tc) 22%,var(--line));color:var(--muted)}
.ai .aibadge .ai-i{width:12px;height:12px}.ai .aibadge.v{color:var(--tc)}.ai .aibadge.ok{color:var(--ok);border-color:color-mix(in srgb,var(--ok) 35%,var(--line))}
.ai .aimodes{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px}
.ai .aimode{flex:1 1 0;min-width:96px;display:flex;align-items:center;justify-content:center;gap:8px;padding:10px 12px;border-radius:15px;border:1.5px solid var(--line);background:var(--paper);color:var(--ink);font:inherit;font-weight:700;font-size:.9rem;cursor:pointer;transition:all .15s}
.ai .aimode:hover{border-color:var(--tc)}
.ai .aimode.on{background:color-mix(in srgb,var(--tc) 14%,var(--paper));border-color:var(--tc);color:var(--tc);box-shadow:0 0 0 3px color-mix(in srgb,var(--tc) 14%,transparent)}
.ai .aitools{display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap}
.ai details.aihist{border:1px solid var(--line);border-radius:18px;padding:4px 14px;margin-bottom:12px;background:var(--paper)}
.ai details.aihist>summary,.ai details.aid>summary{cursor:pointer;font-weight:700;padding:10px 0;list-style:none;display:flex;align-items:center;gap:10px}
.ai details>summary::-webkit-details-marker{display:none}
.ai .aihrow{display:flex;gap:6px;align-items:center;margin:6px 0}.ai .aihrow .t{flex:1;min-width:0;text-align:start;border:1px solid var(--line);border-radius:13px;background:var(--paper);color:var(--ink);padding:8px 12px;cursor:pointer;font:inherit;display:flex;flex-direction:column}
.ai .aihrow.on .t{border-color:var(--tc);background:var(--tcs)}.ai .aihrow .t b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ai .aihrow small{color:var(--muted)}
.ai .aimsgs{display:flex;flex-direction:column;gap:16px;margin-bottom:16px}
.ai .aimsg{display:flex;gap:10px;align-items:flex-start;animation:aiin .25s ease both}
.ai .aimsg.u{justify-content:flex-end}
.ai .aimsg.u .aib{max-width:86%;padding:12px 16px;border-radius:20px 20px 6px 20px;color:#fff;background:var(--g);box-shadow:var(--glow)}
.ai .aiimgs{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px}.ai .aiimgs img{max-width:180px;max-height:150px;border-radius:12px;cursor:zoom-in;border:1px solid rgba(255,255,255,.35)}
.ai .aifiles{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px}.ai .aifile{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;background:rgba(255,255,255,.2);font-size:.8rem;direction:ltr}
.ai .aitx{line-height:1.7;overflow-wrap:anywhere}
.ai .aiav{flex:none;width:38px;height:38px;border-radius:13px;display:grid;place-items:center;color:var(--gold2);background:linear-gradient(145deg,#2b2670,#14123a);border:1px solid color-mix(in srgb,var(--gold) 60%,transparent)}
.ai .aimsg.a .aib{flex:1;min-width:0;padding:14px 18px 10px;border-radius:6px 20px 20px 20px;background:var(--paper);border:1px solid var(--line);box-shadow:var(--sh)}
.ai .aihead{font-size:.72rem;font-weight:700;color:var(--muted);margin-bottom:6px;direction:ltr;text-align:start}
.ai .aimd{line-height:1.8;overflow-wrap:anywhere}
.ai .aimd p{margin:.5em 0}.ai .aimd p:first-child{margin-top:0}.ai .aimd h2,.ai .aimd h3,.ai .aimd h4,.ai .aimd h5{margin:1em 0 .4em;font-size:1.1rem}
.ai .aimd ul,.ai .aimd ol{margin:.4em 0;padding-inline-start:24px}.ai .aimd li{margin:.2em 0}
.ai .aimd code{font-family:ui-monospace,Consolas,monospace;font-size:.88em;padding:1px 6px;border-radius:7px;background:color-mix(in srgb,var(--tc) 11%,var(--paper));direction:ltr;unicode-bidi:embed}
.ai .aimd blockquote{margin:.6em 0;padding:4px 14px;border-inline-start:3px solid var(--gold);background:color-mix(in srgb,var(--gold) 8%,var(--paper));border-radius:0 12px 12px 0}
.ai .aimd a{color:var(--tc);text-underline-offset:3px}.ai .aimd hr{border:0;border-top:1px dashed var(--line);margin:1em 0}
.ai .aitbl{overflow-x:auto;margin:.6em 0}.ai .aitbl table{border-collapse:collapse;min-width:60%}.ai .aitbl th,.ai .aitbl td{border:1px solid var(--line);padding:6px 12px}.ai .aitbl th{background:color-mix(in srgb,var(--tc) 9%,var(--paper))}
.ai .aicode{margin:.8em 0;border-radius:16px;overflow:hidden;background:#0f1226;border:1px solid #2a2d52;direction:ltr;text-align:left}
.ai .aich{display:flex;align-items:center;gap:6px;padding:6px 8px 6px 14px;background:#171a38;color:#aeb4e8;font-size:.78rem}.ai .aich b{font-family:ui-monospace,Consolas,monospace;font-weight:600}.ai .aich i{flex:1}
.ai .aicode pre{margin:0;padding:14px 16px;overflow-x:auto;color:#e6e8ff;font:.86rem/1.65 ui-monospace,Consolas,monospace;white-space:pre}
.ai .aicode code{background:none!important;padding:0!important;font:inherit;color:inherit}
.ai .tk{color:#c4a1ff}.ai .ts{color:#8fe3b0}.ai .tn{color:#ffb86b}.ai .tc{color:#7b83b8;font-style:italic}
.ai .aicb{display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border-radius:10px;border:1px solid transparent;background:transparent;color:inherit;font:inherit;font-size:.78rem;font-weight:600;cursor:pointer;transition:background .15s}
.ai .aicb:hover{background:color-mix(in srgb,var(--tc) 14%,transparent)}.ai .aicode .aicb{color:#cfd3ff}.ai .aicode .aicb:hover{background:rgba(255,255,255,.1)}
.ai .aicb.pv{background:var(--g);color:#fff!important;box-shadow:var(--glow)}.ai .aicb.pv:hover{filter:brightness(1.1)}
.ai .aifoot{display:flex;align-items:center;gap:2px;margin-top:8px;padding-top:6px;border-top:1px dashed var(--line);color:var(--muted);font-size:.76rem}.ai .aifoot i{flex:1}
.ai .aithink{margin:0 0 8px;padding:8px 12px;border-radius:14px;background:color-mix(in srgb,var(--tc) 7%,var(--paper));border:1px dashed color-mix(in srgb,var(--tc) 35%,var(--line));font-size:.88rem;color:var(--muted)}
.ai .aithink summary{cursor:pointer;font-weight:700}.ai .aithink div{margin-top:6px;line-height:1.7}
.ai .aierr{margin-top:8px;padding:10px 14px;border-radius:14px;color:var(--danger);border:1px solid color-mix(in srgb,var(--danger) 40%,var(--line));background:color-mix(in srgb,var(--danger) 7%,var(--paper));font-size:.88rem;line-height:1.6}
.ai .ainote{margin-top:8px;font-size:.8rem;color:var(--muted)}
.ai .aidots{display:inline-flex;gap:5px;padding:6px 0}.ai .aidots i{width:8px;height:8px;border-radius:50%;background:var(--tc);animation:aip 1.1s infinite}.ai .aidots i:nth-child(2){animation-delay:.18s}.ai .aidots i:nth-child(3){animation-delay:.36s}
.ai .aiempty{text-align:center;padding:34px 12px 22px}.ai .aiempty h3{font-size:1.5rem;margin:12px 0 4px}
.ai .aiorb{width:72px;height:72px;margin:0 auto;border-radius:24px;display:grid;place-items:center;color:var(--gold2);background:linear-gradient(145deg,#2b2670,#14123a);border:1px solid color-mix(in srgb,var(--gold) 65%,transparent);box-shadow:var(--glow)}.ai .aiorb .ai-i{width:34px;height:34px}
.ai .aisug{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:10px;margin-top:20px;text-align:start}
.ai .aisug button{padding:13px 16px;border-radius:16px;border:1px solid var(--line);background:var(--paper);color:var(--ink);font:inherit;font-size:.9rem;text-align:start;cursor:pointer;transition:all .15s;line-height:1.5}
.ai .aisug button:hover{border-color:var(--tc);transform:translateY(-2px);box-shadow:0 10px 20px -14px rgba(16,24,40,.5)}
.ai .aicomp{position:sticky;bottom:calc(10px + env(safe-area-inset-bottom,0px));z-index:5;padding:10px;border-radius:26px;background:color-mix(in srgb,var(--paper) 92%,transparent);backdrop-filter:blur(14px);border:1px solid color-mix(in srgb,var(--gold) 40%,var(--line));box-shadow:0 18px 40px -16px rgba(16,24,40,.5)}
.ai .aitray{display:flex;gap:8px;overflow-x:auto;padding:2px 2px 10px}
.ai .aiatt{flex:none;display:flex;align-items:center;gap:8px;padding:5px 6px 5px 5px;border-radius:14px;border:1px solid var(--line);background:var(--paper);max-width:230px}
.ai .aiatt .th{width:38px;height:38px;border-radius:10px;overflow:hidden;display:grid;place-items:center;background:var(--tcs);color:var(--tc);flex:none}.ai .aiatt .th img{width:100%;height:100%;object-fit:cover}
.ai .aiatt .tx{min-width:0;display:flex;flex-direction:column}.ai .aiatt b{font-size:.8rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:ltr}.ai .aiatt small{color:var(--muted);font-size:.7rem}
.ai .aiatt button{border:0;background:transparent;color:var(--muted);cursor:pointer;padding:4px;border-radius:8px}.ai .aiatt.busy{opacity:.6}
.ai .aiin{display:flex;gap:8px;align-items:flex-end}
.ai .aiin textarea{flex:1;min-width:0;resize:none;border:0;background:transparent;color:var(--ink);font:inherit;font-size:1.02rem;line-height:1.6;padding:9px 6px;max-height:220px}.ai .aiin textarea:focus{outline:0}
.ai .airound{flex:none;width:46px;height:46px;border-radius:50%;display:grid;place-items:center;border:1.5px solid var(--line);background:var(--paper);color:var(--ink);cursor:pointer;transition:all .15s}
.ai .airound:hover{border-color:var(--tc);color:var(--tc)}
.ai .airound.go{background:var(--g);border-color:transparent;color:#fff;box-shadow:var(--glow)}.ai .airound.go.stop{background:linear-gradient(135deg,#d8504f,#b33a6a)}
.ai .airound .ai-i{width:20px;height:20px}
.ai .aimod{display:flex;align-items:center;gap:12px;padding:12px 14px;margin-bottom:10px;border-radius:18px;border:1px solid var(--line);background:var(--paper)}
.ai .aimod.on{border-color:var(--tc);background:var(--tcs)}.ai .aimod .mi{flex:none;width:40px;height:40px;border-radius:13px;display:grid;place-items:center;background:color-mix(in srgb,var(--tc) 12%,var(--paper));color:var(--tc)}
.ai .aimod .mt{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}.ai .aimod .mt b{overflow-wrap:anywhere;direction:ltr;text-align:start}.ai .aimod small{color:var(--muted)}.ai .aimod .bd{display:flex;gap:6px;flex-wrap:wrap}.ai .aimod .ma{display:flex;gap:6px}
.ai .aig h4{margin:20px 0 10px;font-size:.8rem;font-weight:800;letter-spacing:.06em;color:var(--muted)}
.ai .aigrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:12px}
.ai .aicat{display:flex;flex-direction:column;gap:6px;padding:14px 16px;border-radius:18px;border:1px solid var(--line);background:var(--paper);transition:border-color .15s,transform .15s}.ai .aicat:hover{border-color:var(--tc);transform:translateY(-2px)}
.ai .aicat .ct{display:flex;justify-content:space-between;gap:8px;align-items:baseline}.ai .aicat b{direction:ltr;overflow-wrap:anywhere}.ai .aicat .sz{color:var(--muted);font-size:.78rem;white-space:nowrap}
.ai .aicat p{margin:0;font-size:.84rem;color:var(--muted);line-height:1.55;flex:1}.ai .aicat .cb{display:flex;gap:6px;align-items:center;flex-wrap:wrap}.ai .aicat .cb i{flex:1}
.ai .aireport{margin-top:14px;padding:12px 14px;border-radius:16px;border:1px solid var(--line);background:var(--tcs);display:flex;flex-direction:column;gap:6px;font-size:.88rem;line-height:1.6}
.ai .aireport .rr{display:flex;gap:10px;align-items:flex-start}.ai .aireport .rr .ai-i{margin-top:4px;width:16px;height:16px;color:var(--muted)}
.ai .aireport .rr.ok .ai-i{color:var(--ok)}.ai .aireport .rr.bad{color:var(--danger)}.ai .aireport .rr.bad .ai-i{color:var(--danger)}
.ai .aireport .rt{margin-top:6px;padding-top:8px;border-top:1px dashed var(--line);font-weight:600}.ai .aireport .rt.ok{color:var(--ok)}
.ai .aiqa{display:flex;gap:8px;margin:12px 0 4px}.ai .aiqa .in{flex:1;min-width:0}
.ai .aipulls{display:flex;flex-direction:column;gap:10px;margin-bottom:14px}
.ai .aipull{display:grid;grid-template-columns:1fr auto;gap:6px 12px;align-items:center;padding:12px 14px;border-radius:16px;border:1px solid color-mix(in srgb,var(--tc) 30%,var(--line));background:var(--tcs)}
.ai .aipull .pt{display:flex;flex-direction:column;min-width:0}.ai .aipull small{color:var(--muted);overflow-wrap:anywhere}.ai .aipull.err small{color:var(--danger)}
.ai .bar{grid-column:1/-1;height:9px;background:color-mix(in srgb,var(--tc) 14%,var(--line));border-radius:999px;overflow:hidden;order:3}.ai .bar>i{display:block;height:100%;background:var(--g);border-radius:999px;transition:width .3s}
.ai .aipull.err .bar>i{background:var(--danger)}
.ai .ainote2{display:flex;gap:12px;padding:12px 14px;margin-top:10px;border-radius:16px;background:var(--tcs);border:1px solid color-mix(in srgb,var(--tc) 22%,var(--line));font-size:.88rem;line-height:1.7}.ai .ainote2>.ai-i{margin-top:3px;color:var(--tc)}
.ai code{font-family:ui-monospace,Consolas,monospace;font-size:.88em;padding:1px 6px;border-radius:7px;background:color-mix(in srgb,var(--tc) 11%,var(--paper))}
.ai .aiseg{display:grid;grid-template-columns:1fr 1fr;gap:6px;padding:6px;border-radius:22px;background:linear-gradient(180deg,color-mix(in srgb,var(--paper) 92%,var(--navy)),var(--paper));border:1px solid color-mix(in srgb,var(--gold) 38%,var(--line));box-shadow:var(--sh)}
.ai .aiseg button{display:flex;align-items:center;gap:12px;padding:12px 16px;border-radius:17px;border:0;background:transparent;color:var(--ink);font:inherit;text-align:start;cursor:pointer;transition:background .25s,color .2s,box-shadow .25s}
.ai .aiseg button span{display:flex;flex-direction:column;line-height:1.3;min-width:0}.ai .aiseg small{color:var(--muted);font-size:.76rem}
.ai .aiseg button .ai-i{width:26px;height:26px;color:var(--tc)}
.ai .aiseg button:hover:not(.on){background:color-mix(in srgb,var(--tc) 8%,transparent)}
.ai .aiseg button.on{color:#fff;background:linear-gradient(135deg,#3f46b8,#6a4fd0 60%,#9a55c8);box-shadow:0 12px 24px -12px #6a4fd0,0 0 0 1px color-mix(in srgb,var(--gold) 60%,transparent)}
.ai .aiseg button.on small{color:rgba(255,255,255,.82)}.ai .aiseg button.on .ai-i{color:var(--gold2)}
.ai .aiwhere{margin:0 0 16px}
.ai .aichips{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:6px;padding:6px;margin-top:10px;border-radius:22px;background:linear-gradient(180deg,color-mix(in srgb,var(--paper) 92%,var(--navy)),var(--paper));border:1px solid color-mix(in srgb,var(--gold) 38%,var(--line));box-shadow:var(--sh)}
.ai .aichips button{display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:17px;border:0;background:transparent;color:var(--ink);font:inherit;text-align:start;cursor:pointer;transition:background .25s,color .2s,box-shadow .25s}
.ai .aichips button .ai-i{width:22px;height:22px;color:var(--tc)}
.ai .aichips button span{display:flex;flex-direction:column;line-height:1.25;min-width:0}.ai .aichips button b{font-size:.9rem;font-weight:700}.ai .aichips button small{font-size:.72rem;color:var(--muted)}
.ai .aichips button:hover:not(.on){background:color-mix(in srgb,var(--tc) 8%,transparent)}
.ai .aichips button.on{color:#fff;background:linear-gradient(135deg,#3f46b8,#6a4fd0 60%,#9a55c8);box-shadow:0 12px 24px -12px #6a4fd0,0 0 0 1px color-mix(in srgb,var(--gold) 60%,transparent)}
.ai .aichips button.on small{color:rgba(255,255,255,.82)}.ai .aichips button.on .ai-i{color:var(--gold2)}
.ai .aitabs,.ai .aiseg,.ai .aichips{background:none;border:0;box-shadow:none;padding:0;gap:10px}
.ai .aitab,.ai .aiseg button,.ai .aichips button{border:1px solid color-mix(in srgb,var(--gold) 38%,var(--line));background:var(--paper);box-shadow:var(--sh)}
.ai .aitab:hover:not(.on),.ai .aiseg button:hover:not(.on),.ai .aichips button:hover:not(.on){border-color:var(--tc);background:color-mix(in srgb,var(--tc) 8%,var(--paper))}
.ai .aisub{margin:14px 0 6px;font-size:.85rem;color:var(--muted);font-weight:700}
.ai .aiprov{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px}
.ai .aiprov button{display:flex;flex-direction:column;gap:2px;text-align:start;padding:12px 16px;border-radius:16px;border:1.5px solid var(--line);background:var(--paper);color:var(--ink);font:inherit;cursor:pointer;transition:all .15s}
.ai .aiprov button small{color:var(--muted)}.ai .aiprov button.on{border-color:var(--tc);background:var(--tcs);box-shadow:0 0 0 3px color-mix(in srgb,var(--tc) 14%,transparent)}
.ai .aitrow{margin-top:14px;gap:12px;align-items:center}
.ai details.aid{margin-top:18px;padding-top:8px;border-top:1px dashed var(--line)}
.ai .aigrid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:0 16px}
.ai .aihelp{line-height:1.75;font-size:.9rem}.ai .aihelp p{margin:.5em 0}
.ai .empty{padding:18px;text-align:center;color:var(--muted)}
.ai.aistudio{position:fixed;inset:0;z-index:9999;display:flex;flex-direction:column;max-width:none;margin:0;background:#0d0f24}
.ai .aist-bar{display:flex;align-items:center;gap:8px;padding:10px 14px;padding-top:calc(10px + env(safe-area-inset-top,0px));color:#e6e8ff;background:linear-gradient(135deg,#14123a,#2b2670);border-bottom:1px solid color-mix(in srgb,var(--gold) 55%,transparent);flex-wrap:wrap}
.ai .aist-bar b{display:flex;align-items:center;gap:8px;font-family:var(--hand);font-size:1.15rem;color:var(--gold2)}.ai .aist-bar .sp{flex:1}.ai .aist-bar .aicb{color:#e6e8ff}.ai .aist-bar .aicb:hover{background:rgba(255,255,255,.12)}
.ai .aist-dev{display:flex;gap:2px;padding:3px;border-radius:12px;background:rgba(255,255,255,.1)}.ai .aist-dev button{border:0;border-radius:9px;padding:6px 10px;background:transparent;color:#cfd3ff;cursor:pointer;display:grid;place-items:center}.ai .aist-dev button.on{background:rgba(241,220,154,.25);color:#fff}
.ai .aist-body{flex:1;min-height:0;overflow:auto;display:flex;justify-content:center;padding:0;background:repeating-conic-gradient(#14173a 0 25%,#101330 0 50%) 0 0/24px 24px}
.ai .aist-frame{width:100%;height:100%;background:#fff;transition:width .25s}.ai .aist-frame.dev{height:calc(100% - 28px);margin:14px 0;border-radius:22px;overflow:hidden;box-shadow:0 0 0 8px #1d2150,0 30px 60px -20px #000}
.ai .aist-frame iframe{width:100%;height:100%;border:0;background:#fff;display:block}
.ai.ailb{position:fixed;inset:0;z-index:9999;max-width:none;margin:0;display:grid;place-items:center;background:rgba(8,9,24,.88);cursor:zoom-out}.ai.ailb img{max-width:94vw;max-height:92vh;border-radius:14px}
html.ai-lock{overflow:hidden}
@media (max-width:560px){.ai .aihero{padding:20px 18px;border-radius:22px;grid-template-columns:1fr}.ai .aihero-ico{grid-row:auto;width:54px;height:54px}.ai .aihero-t{font-size:1.8rem}.ai .aicard{padding:18px 15px 20px;border-radius:20px}.ai .aitab span{display:none}.ai .aimsg.u .aib{max-width:94%}.ai .aiav{display:none}.ai .aimod{flex-wrap:wrap}.ai .aimod .ma{width:100%;justify-content:flex-end}}
@media (prefers-reduced-motion:reduce){.ai *{animation:none!important;transition:none!important}}
`;

const HTML = `
<div id="ai_status" class="aichip busy" role="status">Starting…</div>
<div class="aiwhere" id="ai_where"></div>
<div class="aitabs" role="tablist">
  <button class="aitab" data-v="chat" role="tab">${ic("chat")}<span>Chat</span></button>
  <button class="aitab" data-v="models" role="tab">${ic("box")}<span>Models &amp; Download</span></button>
  <button class="aitab" data-v="connect" role="tab">${ic("plug")}<span>Connect</span></button>
</div>
<div class="aipane" data-p="chat">
  <div class="aibar"><select class="in" id="ai_model" aria-label="Model"></select><span id="ai_modelhint" style="display:flex;gap:6px"></span><button class="btn sm" data-a="refresh" aria-label="Refresh models">${ic("refresh")}</button></div>
  <div class="aimodes" id="ai_modes"></div>
  <div class="aitools"><button class="btn sm" data-a="newchat">${ic("plus")}New chat</button><button class="btn sm" data-a="exportchat">${ic("download")}Export</button></div>
  <details class="aihist" id="ai_histbox"><summary>${ic("history")}Saved chats</summary><div id="ai_hist"></div></details>
  <div class="aimsgs" id="ai_msgs"></div>
  <div class="aicomp" id="ai_drop"><div class="aitray" id="ai_tray" hidden></div>
    <div class="aiin"><button class="airound" data-a="attach" aria-label="Attach files or images" title="Attach images, PDF, Word, text or code">${ic("clip")}</button>
      <textarea id="ai_input" rows="1" dir="auto" placeholder="Ask, paste code, or attach a file…"></textarea>
      <button class="airound go" id="ai_send" data-a="send"></button></div>
    <input type="file" id="ai_file" multiple hidden accept="image/*,.pdf,.docx,.txt,.md,.json,.csv,.tsv,.html,.css,.js,.ts,.jsx,.tsx,.py,.java,.c,.cpp,.cs,.go,.rs,.php,.sql,.xml,.yml,.yaml,.sh,.svg,.log,.ini,.toml,.kt,.swift,.dart,.vue,text/*"></div>
</div>
<div class="aipane" data-p="models" hidden>
  <input type="file" id="ai_gguf" hidden accept=".gguf,application/octet-stream">
  <div id="ai_mscope" class="aiwhere"></div>
  <div class="aicard"><h3>${ic("box")}<span id="ai_mtitle">Your models</span></h3><p class="muted" id="ai_mdesc">Models installed on your computer. The one in use answers in the Chat tab.</p>
    <div class="aibar" style="margin-bottom:10px"><button class="btn sm" data-a="refresh">${ic("refresh")}Refresh</button></div><div id="ai_installed"></div></div>
  <div class="aicard" id="ai_lib"></div>
  <div class="aicard" id="ai_dlcard"></div>
</div>
<div class="aipane" data-p="connect" hidden>
  <div class="aicard"><h3>${ic("plug")}Connect</h3><p class="muted">Settings for the one you chose at the top.</p><div id="ai_conn"></div></div>
</div>`;

function ensure() {
  if (ROOT) return;
  if (!document.getElementById("ai-css")) {
    const st = document.createElement("style");
    st.id = "ai-css";
    st.textContent = CSS;
    document.head.appendChild(st);
  }
  ROOT = document.createElement("div");
  ROOT.className = "ai";
  ROOT.innerHTML = HTML;
  ROOT.addEventListener("click", onClick);
  ROOT.addEventListener("input", onInput);
  ROOT.addEventListener("change", onChange);
  ROOT.addEventListener("keydown", onKey);
  ROOT.addEventListener("paste", onPaste);
  ROOT.addEventListener("focusin", (e) => {
    if (e.target && e.target.id === "ai_input") warmOllama();
  });
  const dz = ROOT.querySelector("#ai_drop");
  ["dragenter", "dragover"].forEach((ev) => dz.addEventListener(ev, (e) => (e.preventDefault(), (dz.style.outline = "2px dashed var(--tc)"))));
  ["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, () => (dz.style.outline = "")));
  dz.addEventListener("drop", (e) => {
    e.preventDefault();
    if (e.dataTransfer && e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  });
  newChat();
  drawWhere();
  drawModes();
  drawChat();
  drawSend();
  drawHistory();
  setInner(["chat", "models", "connect"].includes(inner) ? inner : "chat");
  allChats()
    .then((l) => {
      chats = (l || []).sort((a, b) => b.updated - a.updated);
      drawHistory();
    })
    .catch(() => {});
  refresh(true);
}

window.addEventListener("focus", () => {
  // started Ollama / LM Studio after opening the page? Reconnect by itself when the person comes back to the window
  if (ROOT && ROOT.isConnected && tried && !connected && !busy && LOCALS.includes(cfg.provider)) refresh(true);
});
window.AI = {
  attach(host) {
    ensure();
    if (host && ROOT.parentNode !== host) host.replaceChildren(ROOT);
    drawModelSelect();
  },
  alive() {
    return !!ROOT && ROOT.isConnected;
  },
};
window.dispatchEvent(new Event("ai-ready"));

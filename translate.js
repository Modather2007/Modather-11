// translate.js - the "Translate" tab of Golden Hub.
// Translate words, sentences, PDFs, images, Word and text files between Arabic, English, Spanish, Italian, French and German.
// Everything runs on this device (models are downloaded once and then work offline). The optional "Smart" engine uses Gemini and needs a key and internet.
// Speech: Supertonic (all 6 languages), Piper voices (men and women, and voices you add yourself) and the voices of the device.
// The tab draws itself into a host element and keeps its state (queue, text, voices) while you visit other tabs.
import {
  paragraphsFromItems,
  sentencesToTranslate,
  sentencesOf,
  assembleTranslation,
  makeAnalyzer,
  cleanRowData,
  imageBoxes,
  itemsToSegments,
  groupSegments,
  finalizeParagraphs,
  obstaclesFromSegments,
  uncoveredInk,
  planInline,
  drawingRanges,
  isCode,
  inkColor,
  findColumns,
  planPanel,
  wrapText,
} from "./layout.js";
import { buildPdf } from "./pdfwriter.js";
import { buildZip } from "./zipwriter.js";
import * as smart from "./smart.js";
window.__trBuild = "speed1-2026-12-20"; // type __trBuild in the browser console: if it prints this, the new file is the one running

const PDFJS_VERSION = "4.5.136";
const PDFJS_BASE = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}`;
const FONT_STACK =
  '"Segoe UI", Tahoma, "Noto Naskh Arabic", "Noto Sans Arabic", "Geeza Pro", "Arabic Typesetting", Arial, sans-serif';

// settings are kept per user on this device (same prefix the hub uses for its own data)
const pk = (n) => (typeof PFX !== "undefined" ? PFX : "modather-hub") + "-tr-" + n;

let ROOT = null; // the whole tab; it is built once and moved into the page each time the tab opens
const $ = (id) => ROOT.querySelector("#tr_" + id);

const LANGS = {
  ar: { name: "Arabic", native: "العربية", rtl: true },
  en: { name: "English", native: "English", rtl: false },
  es: { name: "Spanish", native: "Español", rtl: false },
  it: { name: "Italian", native: "Italiano", rtl: false },
  fr: { name: "French", native: "Français", rtl: false },
  de: { name: "German", native: "Deutsch", rtl: false },
};
const isRtl = (c) => !!LANGS[c].rtl;
const langLabel = (c) => (c === "en" ? "English" : `${LANGS[c].name} (${LANGS[c].native})`);

function setStatus(text, kind) {
  const el = $("status");
  if (!el) return;
  // writing the same value again still wakes every page observer, so only real changes are written
  if (el.textContent !== text) el.textContent = text;
  const cls = "trchip " + (kind || "");
  if (el.className !== cls) el.className = cls;
  // the bar only shows while something is downloading or has failed; the idle "ready / pick packs" notes are hidden
  const hide = !(kind === "busy" || kind === "err");
  if (el.parentNode && el.parentNode.hidden !== hide) el.parentNode.hidden = hide;
}

// the hub's own message bar
function toast(msg) {
  try {
    if (typeof window.toast === "function") window.toast(msg);
  } catch (e) {}
}

// the hub's confirm window when it exists
function ask(msg, fn, label) {
  if (typeof confirmBox === "function") return confirmBox(msg, fn, label);
  if (confirm(msg)) fn();
}


function fmtMB(bytes) {
  return (bytes / 1048576).toFixed(0) + " MB";
}

// ------------------------------------------------------------------ translation cache (IndexedDB)

let dbPromise = null;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const r = indexedDB.open("hub-tr-cache", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("t");
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  return dbPromise;
}

async function cacheGetMany(keys) {
  const out = new Map();
  try {
    const db = await openDb();
    await new Promise((resolve) => {
      const tx = db.transaction("t", "readonly");
      const store = tx.objectStore("t");
      for (const k of keys) {
        const req = store.get(k);
        req.onsuccess = () => {
          if (req.result) out.set(k, req.result);
        };
      }
      tx.oncomplete = resolve;
      tx.onerror = resolve;
      tx.onabort = resolve;
    });
  } catch (e) {
    /* no cache available: just translate again */
  }
  return out;
}

async function cachePutMany(entries) {
  try {
    const db = await openDb();
    await new Promise((resolve) => {
      const tx = db.transaction("t", "readwrite");
      const store = tx.objectStore("t");
      for (const [k, v] of entries) store.put(v, k);
      tx.oncomplete = resolve;
      tx.onerror = resolve;
      tx.onabort = resolve;
    });
  } catch (e) {
    /* ignore */
  }
}

// ------------------------------------------------------------------ translation worker

let worker = null;
let reqId = 0;
const pending = new Map();
const fileProgress = new Map();
let lastProgress = 0;
let showingProgress = false;

function onModelProgress(p) {
  if (!p || !p.file) return;
  if (p.status === "progress" && p.total) fileProgress.set(p.file, { loaded: p.loaded || 0, total: p.total });
  if (p.status === "done" && fileProgress.has(p.file)) {
    const f = fileProgress.get(p.file);
    fileProgress.set(p.file, { loaded: f.total, total: f.total });
  }
  let loaded = 0;
  let total = 0;
  for (const f of fileProgress.values()) {
    loaded += f.loaded;
    total += f.total;
  }
  if (total && loaded < total) {
    if (Date.now() - lastProgress < 250) return; // 4 screen updates a second are enough
    lastProgress = Date.now();
    showingProgress = true;
    setStatus(`Downloading translation model: ${Math.round((loaded / total) * 100)}% (${fmtMB(loaded)} of ${fmtMB(total)})`, "busy");
  } else if (total && showingProgress) {
    setStatus("Download complete. Preparing the model...", "busy");
  }
}

function failAll(message) {
  for (const p of pending.values()) p.reject(new Error(message));
  pending.clear();
}

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === "progress") return onModelProgress(m.p);
    const p = pending.get(m.id);
    if (!p) return;
    if (m.type === "tick") return p.onTick && p.onTick(m.done, m.total);
    pending.delete(m.id);
    if (showingProgress && !pending.size) {
      showingProgress = false;
      setStatus("", "");
    }
    if (m.type === "error") p.reject(new Error(m.error));
    else p.resolve(m.type === "result" ? m.out : true);
  };
  worker.onerror = (ev) => {
    worker = null;
    const why = ev && ev.message ? " (" + String(ev.message).slice(0, 120) + ")" : "";
    failAll("Could not start the translation engine. Connect to the internet once and try again." + why);
  };
  return worker;
}

function callWorker(msg, onTick) {
  return new Promise((resolve, reject) => {
    const id = ++reqId;
    pending.set(id, { resolve, reject, onTick });
    getWorker().postMessage({ ...msg, id });
  });
}

// ---- translation engines: "fast" (opus-mt), "best" (NLLB 600M), "chrome" (the browser's built-in translator)
const ENGINE_KEY = pk("engine");
const hasChromeTranslator = () => typeof self.Translator !== "undefined" && typeof self.Translator.create === "function";
function currentEngine() {
  const v = ($("engine") && $("engine").value) || "fast";
  if (v === "chrome" && !hasChromeTranslator()) return "fast";
  if (v === "smart" && (!smart.hasKey() || navigator.onLine === false)) return "fast"; // no internet: the local engine at once, no waiting for retries
  if (v === "best" && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || "")) return "fast"; // the 1 GB model does not fit in a phone's memory
  return v;
}
const chromeTr = new Map();
function chromeGet(a, b) {
  const k = a + ">" + b;
  if (!chromeTr.has(k)) {
    const p = (async () => {
      const av = await self.Translator.availability({ sourceLanguage: a, targetLanguage: b });
      if (av === "unavailable") throw new Error(`This browser does not support translating ${a} to ${b}`);
      return self.Translator.create({
        sourceLanguage: a,
        targetLanguage: b,
        monitor(m) {
          m.addEventListener("downloadprogress", (e) => setStatus(`Downloading browser model: ${Math.round(e.loaded * 100)}%`, "busy"));
        },
      });
    })();
    p.catch(() => chromeTr.delete(k));
    chromeTr.set(k, p);
  }
  return chromeTr.get(k);
}
async function chromeTranslate(list, src, tgt, onTick) {
  const steps = src === "en" || tgt === "en" ? [[src, tgt]] : [[src, "en"], ["en", tgt]];
  const trs = [];
  for (const [a, b] of steps) trs.push(await chromeGet(a, b));
  const out = [];
  for (let i = 0; i < list.length; i++) {
    let cur = list[i];
    try {
      for (const t of trs) cur = await t.translate(cur);
    } catch (e) {
      cur = null;
    }
    out.push(cur && cur.trim() ? cur : null);
    if (i % 3 === 2 || i === list.length - 1) onTick && onTick(i + 1, list.length);
  }
  return out;
}

// sentences -> Map(sentence -> Arabic or null)
const SE_TERMS = {
  planning: "التخطيط", estimation: "التقدير", scheduling: "الجدولة", "risk analysis": "تحليل المخاطر",
  communication: "التواصل", modeling: "النمذجة", analysis: "التحليل", design: "التصميم",
  construction: "البناء", code: "كتابة الشيفرة", test: "الاختبار", deployment: "النشر",
  delivery: "التسليم", feedback: "التغذية الراجعة", start: "البداية",
  "waterfall model problems": "مشاكل نموذج الشلال",
  "product backlog: prioritized product features desired by the customer": "قائمة أعمال المنتج: ميزات المنتج المطلوبة من العميل مرتبة حسب الأولوية",
  "sprint backlog: feature(s) assigned to sprint": "قائمة أعمال السبرنت: الميزات المخصصة للسبرنت",
  "30 days": "30 يومًا", "every 24 hours": "كل 24 ساعة", "new functionality is demonstrated at end of sprint": "تُعرض الوظائف الجديدة في نهاية السبرنت",
  "feature(s) assigned to sprint": "الميزات المخصصة للسبرنت", "backlog items expanded by team": "بنود القائمة التي فصّلها الفريق",
  "prioritized product features desired by the customer": "ميزات المنتج المطلوبة من العميل مرتبة حسب الأولوية",
  "define outline requirements": "تحديد المتطلبات العامة", "assign requirements to increments": "توزيع المتطلبات على الزيادات",
  "design system architecture": "تصميم بنية النظام", "develop system increment": "تطوير زيادة النظام",
  "validate increment": "التحقق من الزيادة", "integrate increment": "دمج الزيادة", "validate system": "التحقق من النظام",
  "final system": "النظام النهائي", "system incomplete": "النظام غير مكتمل", "feasibility study": "دراسة الجدوى", feasibility: "الجدوى",
  "requirements elicitation and analysis": "استنباط المتطلبات وتحليلها", "requirements specification": "توصيف المتطلبات",
  "requirements validation": "التحقق من المتطلبات", "requirements document": "وثيقة المتطلبات", "system models": "نماذج النظام",
  "user and system requirements": "متطلبات المستخدم والنظام", "architectural design": "التصميم المعماري",
  "abstract specification": "التوصيف المجرد", "interface design": "تصميم الواجهات", "component design": "تصميم المكونات",
  "data structure design": "تصميم هياكل البيانات", "algorithm design": "تصميم الخوارزميات", "software specification": "توصيف البرمجيات",
  "interface specification": "توصيف الواجهات", "component specification": "توصيف المكونات", "algorithm specification": "توصيف الخوارزميات",
  "data structure specification": "توصيف هياكل البيانات", "design activities": "أنشطة التصميم", "design products": "مخرجات التصميم",
  "component testing": "اختبار المكونات", "system testing": "اختبار النظام",
  pros: "المزايا", cons: "العيوب", communication: "التواصل", "quick plan": "خطة سريعة",
  design: "التصميم", planning: "التخطيط", coding: "البرمجة", testing: "الاختبار", release: "الإصدار",
  refactoring: "إعادة هيكلة الكود", "pair programming": "البرمجة الثنائية", "unit test": "اختبار الوحدة",
  "continuous integration": "التكامل المستمر", "unit test continuous integration": "اختبار الوحدة والتكامل المستمر",
  "acceptance testing": "اختبار القبول", "user stories": "قصص المستخدم", "iteration plan": "خطة التكرار",
  "simple design": "تصميم بسيط", "crc cards": "بطاقات CRC", "simple design crc cards": "تصميم بسيط وبطاقات CRC",
  "spike solutions": "حلول استكشافية", prototypes: "نماذج أولية", "spike solutions prototypes": "حلول استكشافية ونماذج أولية",
  "software increment": "الزيادة البرمجية", "project velocity computed": "حساب سرعة إنجاز المشروع",
  "software increment project velocity computed": "الزيادة البرمجية وحساب سرعة المشروع",
  scrum: "سكرم", "15-minute daily meeting": "اجتماع يومي مدته 15 دقيقة",
  "scrum: 15-minute daily meeting": "سكرم: اجتماع يومي مدته 15 دقيقة",
  "product backlog": "قائمة أعمال المنتج", "sprint backlog": "قائمة أعمال السبرنت",
  "concurrent activities": "الأنشطة المتزامنة", specification: "التوصيف", development: "التطوير", validation: "التحقق",
  "initial version": "النسخة الأولية", "intermediate versions": "النسخ الوسيطة", versions: "النسخ", "final version": "النسخة النهائية",
  "outline description": "وصف موجز", "evolutionary development": "التطوير التطوري", "waterfall model": "نموذج الشلال",
  "generic process model": "نموذج العملية العام", "software process": "عملية البرمجيات", "process framework": "إطار العملية",
  "umbrella activities": "الأنشطة الشاملة", "task sets": "مجموعات المهام", "work tasks": "مهام العمل", "work products": "مخرجات العمل",
  "quality assurance points": "نقاط ضمان الجودة", "project milestones": "معالم المشروع", "framework activity": "نشاط الإطار",
  "software engineering action": "إجراء هندسة البرمجيات", "implementation and unit testing": "التنفيذ واختبار الوحدات",
  "integration and system testing": "التكامل واختبار النظام", "operation and maintenance": "التشغيل والصيانة",
  "requirements analysis and definition": "تحليل المتطلبات وتعريفها", "system and software design": "تصميم النظام والبرمجيات",
};

// requirement types (and other short labels the small model invents answers for): fixed wording, also for the pieces of a split label
{
  const ADJ = { product: "المنتج", organisational: "التنظيمية", organizational: "التنظيمية", external: "الخارجية", efficiency: "الكفاءة", reliability: "الموثوقية",
    portability: "قابلية النقل", interoperability: "قابلية التشغيل البيني", ethical: "الأخلاقية", usability: "قابلية الاستخدام", delivery: "التسليم",
    implementation: "التنفيذ", standards: "المعايير", legislative: "التشريعية", performance: "الأداء", space: "المساحة", privacy: "الخصوصية", safety: "السلامة",
    functional: "الوظيفية", "non-functional": "غير الوظيفية", security: "الأمان", regulatory: "التنظيمية", operational: "التشغيلية", accounting: "المحاسبية" };
  const SIDE = { organisational: 1, organizational: 1, external: 1, legislative: 1, ethical: 1, functional: 1, "non-functional": 1, regulatory: 1, operational: 1 };
  for (const [en, ar] of Object.entries(ADJ)) {
    SE_TERMS[en + " requirements"] ??= SIDE[en] ? "المتطلبات " + ar : "متطلبات " + ar;
    SE_TERMS[en] ??= ar;
  }
  Object.assign(SE_TERMS, {
    requirements: "المتطلبات", requirement: "المتطلب", "thank you": "شكرًا لك", "thank you for watching": "شكرًا لمشاهدتكم", "thank you for listening": "شكرًا لاستماعكم",
    "thank you for your attention": "شكرًا لحسن استماعكم", questions: "أسئلة", "questions?": "أسئلة؟", "any questions": "هل من أسئلة؟", "any questions?": "هل من أسئلة؟",
    "for watching": "للمشاهدة", "agility principles": "مبادئ الرشاقة", "agile principles": "مبادئ الرشاقة",
  });
}

// the publisher's copyright notice gets a fixed, correct wording
function noticeAr(s) {
  if (!/all rights reserved/i.test(s) || !/distribution/i.test(s)) return null;
  const who = /mcgraw/i.test(s) ? "McGraw-Hill Education" : "الناشر";
  return `حقوق النشر © ${who}. جميع الحقوق محفوظة، ويُمنع النسخ أو التوزيع دون إذن كتابي مسبق.`;
}

// computer-networking terms: the small offline model gets these wrong
const NET_TERMS = {
  "computer network": "شبكة الحاسب",
  "network devices": "أجهزة الشبكة",
  "modem": "مودم",
  "nic": "كارت الشبكة (NIC)",
  "repeater": "مكرر الإشارة",
  "hub": "موزع (Hub)",
  "switch": "مبدل (Switch)",
  "switches": "المبدلات",
  "router": "موجه (Router)",
  "bridge": "جسر",
  "gateway": "بوابة",
  "server": "خادم",
  "client": "عميل",
  "laptop": "حاسب محمول",
  "mobile": "هاتف محمول",
  "components": "المكونات",
  "benefits": "الفوائد",
  "advantages": "المزايا",
  "disadvantages": "العيوب",
  "introduction to networks": "مقدمة عن الشبكات",
  "introduction to computer networks": "مقدمة عن شبكات الحاسب",
  "the internet": "الإنترنت",
  "application layer": "طبقة التطبيقات",
  "transport layer": "طبقة النقل",
  "network layer": "طبقة الشبكة",
  "mesh topology": "الطوبولوجيا الشبكية",
  "star topology": "طوبولوجيا النجمة",
  "bus topology": "طوبولوجيا الناقل",
  "ring topology": "طوبولوجيا الحلقة",
  "tree topology": "طوبولوجيا الشجرة",
  "hybrid topology": "الطوبولوجيا الهجينة",
  "packet-switching": "تبديل الحزم",
  "circuit switching": "تبديل الدوائر",
  "socket": "المقبس (Socket)",
  "socket programming": "برمجة المقابس",
  "throughput": "معدل النقل",
  "protocol": "البروتوكول",
  "cookies": "ملفات تعريف الارتباط (Cookies)",
  "tunneling": "النفق (Tunneling)",
  "subnet": "الشبكة الفرعية",
  "multiplexing": "تجميع الإرسال (Multiplexing)",
  "demultiplexing": "فك التجميع (Demultiplexing)",
  "half-duplex": "نصف مزدوج",
  "full-duplex": "مزدوج كامل",
  "simplex": "أحادي الاتجاه"
};
// reviewed translations of whole sentences (Network Summary, chapter 0): used offline instead of the small model
const DOC_TM = new Map([["networkappshttpsmtpimap", "تطبيقات الشبكة: HTTP وSMTP وIMAP"],["processtoprocesstcpudp", "من عملية إلى عملية: TCP وUDP"],["routingdatagramsiproutingprotocols", "توجيه وحدات البيانات: IP وبروتوكولات التوجيه"],["neighbortoneighborethernetwifippp", "من جار إلى جار: Ethernet وWiFi وPPP"],["bitsonthewire", "البتات «على السلك»"],
 [
  "acomputernetworkisasetofcomputerssharingresourceslocatedonorprovidedbynetworknodes",
  "شبكة الحاسب هي مجموعة من الحواسيب تتشارك موارد موجودة على عُقد الشبكة أو تقدمها هذه العقد."
 ],
 [
  "thecomputersusecommoncommunicationprotocolsoverdigitalinterconnectionstocommunicatewitheachother",
  "تستخدم الحواسيب بروتوكولات اتصال مشتركة عبر وصلات رقمية للتواصل فيما بينها."
 ],
 [
  "theseinterconnectionsaremadeupoftelecommunicationnetworktechnologiesbasedonphysicallywiredopticalandwirelessradiofrequencymethodsthatmaybearrangedinavarietyofnetworktopologies",
  "تتكون هذه الوصلات من تقنيات شبكات الاتصالات، وتعتمد على وسائط سلكية وضوئية ولاسلكية بترددات الراديو، ويمكن ترتيبها في طوبولوجيات شبكية متنوعة."
 ],
 [
  "aserverisadevicethatprovidesfunctionsorservicesforclients",
  "الخادم هو جهاز يقدم وظائف أو خدمات للعملاء."
 ],
 [
  "aserverisacomputerprogramordevicethatprovidesaservicetoanothercomputerprogramanditsuseralsoknownastheclient",
  "الخادم برنامج أو جهاز حاسوبي يقدم خدمة لبرنامج آخر ولمستخدمه، ويسمى هذا الأخير العميل."
 ],
 [
  "aclientisanycomputerhardwareorsoftwaredevicethatrequestsaccesstoaserviceprovidedbyaserver",
  "العميل هو أي جهاز أو برنامج حاسوبي يطلب الوصول إلى خدمة يقدمها خادم."
 ],
 [
  "switchisanetworkdevicewhoseresponsibilityistoconnectnetworkdevices",
  "المبدل (Switch) جهاز شبكة وظيفته ربط أجهزة الشبكة ببعضها."
 ],
 [
  "routerisadevicewhichdirectsthepacketsordatatotheirdestination",
  "الموجه (Router) جهاز يوجه الحزم أو البيانات إلى وجهتها."
 ],
 [
  "apointtopointnetworkisawayofconnectingtwonodescomputerlaptopmobiledevicerouterhuborswitchthroughacommonmedium",
  "شبكة نقطة إلى نقطة طريقة لربط عقدتين (حاسب أو حاسب محمول أو هاتف أو موجه أو موزع أو مبدل) عبر وسط مشترك."
 ],
 [
  "themediumcanbewiredcableorwirelesssatellite",
  "قد يكون الوسط كابلًا سلكيًا أو قمرًا صناعيًا لاسلكيًا."
 ],
 [
  "inthesimplexmodeofcommunicationonlyonenodecansenddata",
  "في نمط الاتصال أحادي الاتجاه (Simplex) ترسل عقدة واحدة فقط البيانات."
 ],
 [
  "inhalfduplexbothdevicesnodescansenddatabutoneatatime",
  "في النمط نصف المزدوج يستطيع الجهازان (العقدتان) الإرسال، لكن واحدًا في كل مرة."
 ],
 [
  "infullduplexbothdevicescansenddataatatime",
  "في النمط المزدوج الكامل يرسل الجهازان البيانات في الوقت نفسه."
 ],
 [
  "afullyconnectedmeshnetworkhasnn12physicalchannelstolinkndevices",
  "الشبكة المتشابكة (Mesh) كاملة الاتصال تحتاج إلى [n (n-1) / 2] قناة مادية لربط n من الأجهزة."
 ],
 [
  "abustopologyismultipoint",
  "طوبولوجيا الناقل (Bus) متعددة النقاط."
 ],
 [
  "onelongcableactsasabackbonetolinkallthedevicesinthenetwork",
  "يعمل كابل طويل واحد كعمود فقري يربط كل أجهزة الشبكة."
 ],
 [
  "atreetopologyisatypeofnetworktopologythatresemblesatree",
  "طوبولوجيا الشجرة نوع من طوبولوجيا الشبكات يشبه الشجرة."
 ],
 [
  "alocalareanetworkisacomputernetworkthatinterconnectscomputerswithinalimitedareasuchasaresidenceschoollaboratoryuniversitycampusorofficebuilding",
  "الشبكة المحلية (LAN) شبكة حاسوبية تربط الحواسيب داخل منطقة محدودة مثل منزل أو مدرسة أو مختبر أو حرم جامعي أو مبنى مكاتب."
 ]
]);
function termOf(s) {
  const tm = DOC_TM.get(s.toLowerCase().replace(/[^a-z0-9]/g, ""));
  if (tm) return tm;
  const k = s.toLowerCase().replace(/\s+/g, " ").replace(/[.:]+$/, "").trim();
  if (NET_TERMS[k]) return NET_TERMS[k];
  const box = { "access isp": "مزود وصول", "regional isp": "مزود إقليمي", "tier 1 isp": "مزود المستوى 1", "google (content)": "جوجل (محتوى)", "ixp": "نقطة تبادل" };
  if (box[k]) return box[k];
  return SE_TERMS[s.toLowerCase().replace(/\s*#\s*[\w.]+$/, "").replace(/\s+/g, " ").replace(/[.:]+$/, "").trim()];
}

// some slides draw words in pieces ("Requir ements"): glue the pieces back when they form a known word
const VOCAB = new Set("usability efficiency reliability portability interoperability ethical delivery implementation standards legislative performance privacy safety organisational organizational external product requirements requirement elicitation analysis specification validation validate feasibility study outline architecture architectural increment increments incomplete integrate develop system define assign design abstract interface component structure algorithm software activities products document models final concurrent development initial versions version description evolutionary intermediate implementation integration operation maintenance framework umbrella quality assurance milestones".split(" "));
function repairWords(text) {
  const t = text.split(" ");
  for (let i = 0; i < t.length; i++)
    for (let n = 4; n > 1; n--) {
      if (i + n > t.length) continue;
      const joined = t.slice(i, i + n).join("");
      if (VOCAB.has(joined.toLowerCase()) && !t.slice(i, i + n).every((w) => VOCAB.has(w.toLowerCase()))) {
        t.splice(i, n, joined);
        break;
      }
    }
  return t.join(" ");
}

// a tiny footnote number stuck to a title ("Agility Principles 1"): the words are translated alone and the number is put back
function splitFootnote(s) {
  const m = s.match(/^([^\d]{3,70}?)\s*(\d{1,2})$/);
  if (!m) return null;
  const base = m[1].trim();
  if (/[.!?:;,\u061F]$/.test(base)) return null;
  if (base.split(/\s+/).length < 2 && !termOf(base)) return null;
  return { base, num: m[2] };
}

async function translateSentences(list, src, tgt, onTick, quiet) {
  if (src !== "en") return translateClean(list, src, tgt, onTick, quiet);
  const fixed = list.map(repairWords);
  const parts = fixed.map(splitFootnote);
  const keys = fixed.map((f, i) => (parts[i] ? parts[i].base : f));
  const got = await translateClean([...new Set(keys)], src, tgt, onTick, quiet);
  return new Map(list.map((s, i) => {
    const r = got.get(keys[i]);
    return [s, r && parts[i] ? r + " " + parts[i].num : r];
  }));
}

// a sentence the model could not translate is cut into smaller and smaller pieces (offline engine, one batch per round).
// A piece that still fails stays in its original words, so nothing disappears. Partial answers are never cached.
async function rescue(list, result, src, tgt, engine) {
  const bySize = (t, n) => {
    const w = t.split(/\s+/).filter(Boolean), out = [];
    for (let i = 0; i < w.length; i += n) out.push(w.slice(i, i + n).join(" "));
    return out;
  };
  let jobs = list.filter((s) => !result.get(s)).map((s) => ({ s, parts: s.split(/(?<=[,;:.!?)])\s+/).map((t) => ({ t })) }));
  for (const size of [0, 7, 3]) {
    if (size) for (const j of jobs) j.parts = j.parts.flatMap((x) => (x.ar ? [x] : bySize(x.t, size).map((t) => ({ t }))));
    const ask = [...new Set(jobs.flatMap((j) => j.parts.filter((x) => !x.ar && x.t !== j.s).map((x) => x.t)))];
    if (!ask.length) continue;
    let out;
    try {
      out = await callWorker({ type: "translate", engine: engine === "best" ? "best" : "fast", src, tgt, texts: ask });
    } catch (e) {
      break; // the model itself is not available
    }
    const got = new Map(ask.map((t, i) => [t, out[i] && !badTranslation(t, out[i]) ? out[i] : null]));
    for (const j of jobs) for (const x of j.parts) if (!x.ar && got.get(x.t)) x.ar = got.get(x.t);
  }
  for (const j of jobs) if (j.parts.some((x) => x.ar)) result.set(j.s, j.parts.map((x) => x.ar || x.t).join(" "));
}

// shared sanity check for every engine and for cached answers: invented numbers, runaway length, "......", repeated words
function repeats(t) {
  const w = t.toLowerCase().split(/[\s\u060C,.!?\u061F]+/).filter(Boolean);
  for (let n = 1; n <= 4; n++)
    for (let i = 0; i + (n === 1 ? 3 : 2 * n) <= w.length; i++) {
      if (n === 1 ? w[i] === w[i + 1] && w[i] === w[i + 2] : w.slice(i, i + n).join(" ") === w.slice(i + n, i + 2 * n).join(" ")) return true;
    }
  return false;
}
function badTranslation(src, out) {
  if (!out) return true;
  const digits = (t) => t.replace(/[\u0660-\u0669]/g, (d) => d.charCodeAt(0) - 0x660);
  const has = new Set(digits(src).match(/\d+/g) || []);
  const words = /\b(one|two|three|four|five|six|seven|eight|nine|ten|first|second|third|hundred|thousand)\b/i.test(src);
  if (!words && (digits(out).match(/\d+/g) || []).some((n) => !has.has(n))) return true;
  if (out.length > src.length * 3 + 25) return true;
  const sw = src.split(/\s+/).length;
  if (sw >= 4 && out.split(/\s+/).length > sw * 2.2 + 4) return true; // far more words than the original: something was invented
  if (/(\.{3,}|\u2026)/.test(out) && !/(\.{3,}|\u2026)/.test(src)) return true; // "......"
  const glued = out.match(/(\p{L}{2,6})\1+/u); // letters repeating inside one word: "أماماماً"
  if (glued && glued[0].length >= 6 && !/(\p{L}{2,6})\1+/u.test(src)) return true;
  if (/["\u201C\u201D'\u00AB\u00BB]{2,}/.test(out) && !/["\u201C\u201D'\u00AB\u00BB]{2,}/.test(src)) return true; // """ garbage
  return repeats(out) && !repeats(src);
}

// a sentence that already failed twice (prefetch + its page) is not run through the model again for every repeated header
const failCount = new Map();
async function translateClean(list, src, tgt, onTick, quiet) {
  const result = new Map();
  const engine = currentEngine();
  // long files go in small portions and each portion is SAVED as soon as it is done: after a cancel, refresh or crash it continues from there
  const STEP_SIZE = engine === "smart" ? 120 : 36;
  if (list.length > STEP_SIZE) {
    const sorted = [...list].sort((a, b) => a.length - b.length); // similar lengths together: faster batches
    for (let i = 0; i < sorted.length; i += STEP_SIZE) {
      const got = await translateClean(sorted.slice(i, i + STEP_SIZE), src, tgt, onTick && ((d) => onTick(Math.min(sorted.length, i + d), sorted.length)), quiet);
      for (const [k, v] of got) result.set(k, v);
      onTick && onTick(Math.min(sorted.length, i + STEP_SIZE), sorted.length);
    }
    return result;
  }
  // "fast" keeps the old cache keys, the better engines have their own so results are never mixed
  const K = (s) => `v4:${engine === "fast" ? "" : engine + ":"}${src}>${tgt}|${s}`;
  // fixed professional wording for common software-engineering labels (the small offline model gets these wrong)
  if (src === "en" && tgt === "ar") {
    for (const s of list) {
      const n = s.match(/#\s*[\w.]+$/); // "framework activity #1": translate the words, keep the number
      const hit = termOf(s);
      if (hit) result.set(s, n ? `${hit} ${n[0]}` : hit);
    }
    list = list.filter((s) => !result.has(s));
  }
  const cached = await cacheGetMany(list.map(K));
  const todo = [];
  for (const s of list) {
    if (cached.has(K(s)) && !badTranslation(s, cached.get(K(s)))) result.set(s, cached.get(K(s)));
    else if ((engine === "fast" || engine === "best") && failCount.get(K(s)) >= 2) result.set(s, null);
    else todo.push(s);
  }
  if (todo.length) {
    if (!quiet) stage("translating (the first time loads the translation model, this can take minutes)");
    let out;
    let trusted = null; // smart engine: only its own answers are cached under the "smart:" keys
    if (engine === "smart") {
      try {
        out = await smart.translateTexts(todo, src, tgt, onTick);
      } catch (e) {
        toast("Smart translation is not available (" + (((e && e.message) || "") + "").slice(0, 90) + "). Continuing with the local engine.");
        out = new Array(todo.length).fill(null);
      }
      trusted = out.map((x) => !!x);
      const miss = todo.map((_, i) => i).filter((i) => !out[i]);
      if (miss.length) {
        try {
          const loc = await callWorker({ type: "translate", engine: "fast", src, tgt, texts: miss.map((i) => todo[i]) });
          miss.forEach((i, k) => (out[i] = loc[k]));
        } catch (e) {}
      }
    } else if (engine === "chrome") out = await chromeTranslate(todo, src, tgt, onTick);
    else out = await callWorker({ type: "translate", engine, src, tgt, texts: todo }, onTick);
    const toStore = [];
    todo.forEach((s, i) => {
      if (out[i] && badTranslation(s, out[i])) {
        try { console.warn("[translate] rejected bad answer:", s, "=>", out[i]); } catch (e) {}
        out[i] = null;
      }
      result.set(s, out[i]);
      if (!out[i]) failCount.set(K(s), (failCount.get(K(s)) || 0) + 1);
      if (out[i] && (!trusted || trusted[i])) toStore.push([K(s), out[i]]);
    });
    await cachePutMany(toStore);
  }
  await rescue(list, result, src, tgt, engine);
  return result;
}

// ------------------------------------------------------------------ pdf.js

let pdfjsPromise = null;
// every library has more than one mirror: if one is blocked or down, the next one is tried
const PDFJS_MIRRORS = [
  [PDFJS_BASE + "/build/pdf.min.mjs", PDFJS_BASE + "/build/pdf.worker.min.mjs"],
  [`https://unpkg.com/pdfjs-dist@${PDFJS_VERSION}/build/pdf.min.mjs`, `https://unpkg.com/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.mjs`],
  [`https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}/pdf.min.mjs`, `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}/pdf.worker.min.mjs`],
];
function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      let last = null;
      for (const [lib, wk] of PDFJS_MIRRORS) {
        try {
          const mod = await import(lib);
          // fetch the worker through the page so the service worker can keep a copy for offline use
          const res = await fetch(wk);
          if (!res.ok) throw new Error("HTTP " + res.status);
          const code = await res.text();
          mod.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
          return mod;
        } catch (e) {
          last = e;
        }
      }
      throw new Error("Could not load the PDF reader (" + ((last && last.message) || "connection failed") + "). Connect to the internet once and try again.");
    })().catch((e) => {
      pdfjsPromise = null;
      throw e;
    });
  }
  return pdfjsPromise;
}

// ------------------------------------------------------------------ drawing

const measureCtx = document.createElement("canvas").getContext("2d");
function measureFor(px) {
  measureCtx.font = `${px}px ${FONT_STACK}`;
  return (s) => measureCtx.measureText(s).width;
}

// the row that is stretched into the new gap: thin marks that appear only on this row (the tops of tall letters,
// bits of formulas) are replaced with the background, long vertical lines (page border, card edges) are kept
function cleanStrip(src, y, W, H) {
  const sctx = src.getContext("2d");
  const d = Math.max(8, Math.round(W * 0.035));
  const get = (yy) => sctx.getImageData(0, Math.max(0, Math.min(H - 1, yy)), W, 1).data;
  const row = get(y);
  const up = get(y - d);
  const down = get(y + d);
  const out = new ImageData(cleanRowData(row, up, down, W), W, 1);
  const c = document.createElement("canvas");
  c.width = W;
  c.height = 1;
  c.getContext("2d").putImageData(out, 0, 0);
  return c;
}

function tailFreeStrip(src, y, W, H, S) {
  const depth = Math.min(Math.ceil(6 * S), H - y);
  const data = src.getContext("2d").getImageData(0, y, W, Math.max(1, depth)).data;
  const diff = (i, c) => Math.abs(data[i] - c[0]) + Math.abs(data[i + 1] - c[1]) + Math.abs(data[i + 2] - c[2]);
  const out = new ImageData(new Uint8ClampedArray(data.slice(0, W * 4)), W, 1);
  const R = Math.ceil(7 * S);
  for (let x = 0; x < W; x++) {
    const near = [];
    for (let k = Math.max(0, x - R); k <= Math.min(W - 1, x + R); k += 2) near.push(k);
    near.sort((a, b) => data[a * 4] + data[a * 4 + 1] + data[a * 4 + 2] - data[b * 4] - data[b * 4 + 1] - data[b * 4 + 2]);
    const m = near[near.length >> 1] * 4, bg = [data[m], data[m + 1], data[m + 2]];
    if (diff(x * 4, bg) <= 24) continue;
    for (let j = 1; j < depth; j++)
      if (diff((j * W + x) * 4, bg) <= 12) {
        out.data.set([bg[0], bg[1], bg[2], 255], x * 4);
        break;
      }
  }
  const c = document.createElement("canvas");
  c.width = W;
  c.height = 1;
  c.getContext("2d").putImageData(out, 0, 0);
  return c;
}

function composeInline(src, plan, W, H) {
  const out = document.createElement("canvas");
  out.width = W;
  out.height = plan.totalH;
  const ctx = out.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W, out.height);
  ctx.textBaseline = "top";
  const rtl = plan.rtl;
  ctx.direction = rtl ? "rtl" : "ltr";
  ctx.textAlign = rtl ? "right" : "left";

  let prev = 0;
  let offset = 0;
  for (const cut of plan.cuts) {
    if (cut.y > prev) ctx.drawImage(src, 0, prev, W, cut.y - prev, 0, prev + offset, W, cut.y - prev);
    const gy = cut.y + offset;
    // continue the background / card colours through the new gap
    let strip = null;
    try {
      const at = Math.max(0, Math.min(H - 1, cut.y - 1));
      strip = plan.tight ? tailFreeStrip(src, at, W, H, plan.S) : cleanStrip(src, at, W, H);
    } catch (e) {}
    if (strip) ctx.drawImage(strip, 0, 0, W, 1, 0, gy, W, cut.gap);
    else ctx.drawImage(src, 0, Math.max(0, cut.y - 1), W, 1, 0, gy, W, cut.gap);
    for (const it of cut.items) {
      ctx.fillStyle = it.color || "#1F2937";
      let y = gy + 1 + (it.dy || 0);
      ctx.font = `${it.fontPx}px ${FONT_STACK}`;
      for (const line of it.lines) {
        ctx.fillText(line, rtl ? it.x1 : it.x0, y);
        y += it.lineH;
      }
    }
    offset += cut.gap;
    prev = cut.y;
  }
  if (prev < H) ctx.drawImage(src, 0, prev, W, H - prev, 0, prev + offset, W, H - prev);
  return out;
}

// words written sideways (a chart's Y axis): the left edge is turned upright, read, and the translation is written
// sideways BESIDE the original, only on an empty area, so the drawing is never covered
async function verticalLabels(src, opts) {
  const W = src.width, H = src.height, sw = Math.round(W * 0.22);
  const rc = document.createElement("canvas");
  rc.width = H;
  rc.height = sw;
  const r = rc.getContext("2d", { willReadFrequently: true });
  r.translate(H, 0);
  r.rotate(Math.PI / 2);
  r.drawImage(src, 0, 0, sw, H, 0, 0, sw, H);
  const found = (await ocrParas(rc, opts.src, 70, 2000)).filter((l) => (l.text.match(/\p{L}/gu) || []).length >= 4 && l.x1 - l.x0 > 3 * (l.y1 - l.y0) && l.x1 - l.x0 > H * 0.1);
  rc.width = rc.height = 0;
  if (!found.length) return [];
  const done = [];
  const got = await translateSentences(found.map((l) => l.text), opts.src, opts.tgt, null, true);
  const ctx = src.getContext("2d");
  const empty = (x, y, w, h) => {
    if (x < 0 || y < 0 || x + w > W || y + h > H) return false;
    const d = ctx.getImageData(x, y, w, h).data;
    let lo = 255, hi = 0;
    for (let i = 0; i < d.length; i += 4) {
      const v = (d[i] + d[i + 1] + d[i + 2]) / 3;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    return hi - lo < 40;
  };
  for (const l of found) {
    const t = got instanceof Map ? got.get(l.text) : got && got[l.text];
    if (!t) continue;
    const wide = l.y1 - l.y0, long = l.x1 - l.x0;
    const h = Math.round(wide * 1.1), y = Math.max(0, Math.round(H - l.x1)), len = Math.round(long);
    const x = [l.y0 - h - 4, l.y1 + 4].map(Math.round).find((v) => empty(v, y, h, len));
    if (x === undefined) continue;
    // the translation takes the colour of the original sideways writing
    const own = inkColor(ctx.getImageData(Math.max(0, Math.floor(l.y0)), y, Math.max(1, Math.ceil(wide)), Math.max(1, len)).data);
    ctx.save();
    ctx.translate(x + h / 2, y + len / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.font = `500 ${Math.round(wide * 0.75)}px ${FONT_STACK}`;
    ctx.direction = isRtl(opts.tgt) ? "rtl" : "ltr";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = own || "#1F2937";
    ctx.fillText(t, 0, 0, len);
    ctx.restore();
    done.push({ x0: l.y0, x1: l.y1, y0: H - l.x1, y1: H - l.x0 });
  }
  return done;
}

function composePanel(src, plan, W, H, S) {
  const out = document.createElement("canvas");
  out.width = W;
  out.height = plan.totalH;
  const ctx = out.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W, out.height);
  ctx.drawImage(src, 0, 0);
  // the added strip takes the page's own background colour (middle value of its bottom rows, so logos and text do not change it)
  const px = src.getContext("2d").getImageData(0, Math.max(0, H - 6), W, Math.min(6, H)).data;
  const bg = [0, 1, 2].map((c) => {
    const v = [];
    for (let i = c; i < px.length; i += 16) v.push(px[i]);
    return v.sort((a, b) => a - b)[v.length >> 1];
  });
  const dark = bg[0] * 0.299 + bg[1] * 0.587 + bg[2] * 0.114 < 128; // light text on a dark page
  ctx.fillStyle = `rgb(${bg.join(",")})`;
  ctx.fillRect(0, H, W, plan.extra);
  ctx.fillStyle = "#1F4E79";
  ctx.fillRect(0, H, W, Math.max(1, 1.5 * S));
  ctx.textBaseline = "top";
  let y = H + 12 * S;
  for (const it of plan.items) {
    ctx.fillStyle = dark ? "#dddddd" : "#444444";
    ctx.font = `${it.enPx}px ${FONT_STACK}`;
    ctx.direction = plan.srcRtl ? "rtl" : "ltr";
    ctx.textAlign = plan.srcRtl ? "right" : "left";
    for (const line of it.enLines) {
      ctx.fillText(line, plan.srcRtl ? W - plan.margin : plan.margin, y);
      y += it.enPx * 1.35;
    }
    // same colour as the original writing, unless it would not be visible on this strip (e.g. white title text)
    const rgb = (it.color || "").match(/\d+/g);
    const seen = rgb && Math.abs(rgb[0] * 0.299 + rgb[1] * 0.587 + rgb[2] * 0.114 - (bg[0] * 0.299 + bg[1] * 0.587 + bg[2] * 0.114)) > 60;
    ctx.fillStyle = seen ? it.color : dark ? "#a9d1ff" : "#1F4E79";
    ctx.font = `${it.arPx}px ${FONT_STACK}`;
    ctx.direction = plan.rtl ? "rtl" : "ltr";
    ctx.textAlign = plan.rtl ? "right" : "left";
    for (const line of it.arLines) {
      ctx.fillText(line, plan.rtl ? W - plan.margin : plan.margin, y);
      y += it.arPx * 1.4;
    }
    y += 10 * S;
  }
  return out;
}

function toJpeg(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      async (blob) => {
        if (!blob) return reject(new Error("Could not turn the page into an image (out of memory?). Try a lower quality."));
        resolve(new Uint8Array(await blob.arrayBuffer()));
      },
      "image/jpeg",
      quality
    );
  });
}


// ------------------------------------------------------------------ OCR (images and scanned pages)

const TESS_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
const OCR_LANG = { ar: "ara", en: "eng", es: "spa", it: "ita", fr: "fra", de: "deu" };
let tessLoad = null;
let tessWorker = null;
let tessLang = "";

function loadTesseract() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!tessLoad) {
    tessLoad = new Promise((res, rej) => {
      const urls = [TESS_URL, "https://unpkg.com/tesseract.js@5.1.1/dist/tesseract.min.js", "https://cdnjs.cloudflare.com/ajax/libs/tesseract.js/5.1.1/tesseract.min.js"];
      const next = (k) => {
        if (k >= urls.length) {
          tessLoad = null;
          return rej(new Error("Could not load the image reader (OCR). Connect to the internet once and try again."));
        }
        const sc = document.createElement("script");
        sc.src = urls[k];
        sc.onload = () => res(window.Tesseract);
        sc.onerror = () => next(k + 1);
        document.head.appendChild(sc);
      };
      next(0);
    });
  }
  return tessLoad;
}

let stage = () => {}; // shows on the card what the page is waiting for
let ocrFailedAt = 0;
// the picture reader gets 60 seconds to start; if it cannot (no internet, not downloaded yet) pictures are skipped for 5 minutes instead of freezing every page
async function ocrWorker(code) {
  if (Date.now() - ocrFailedAt < 300000) throw new Error("the picture reader is not downloaded");
  stage("loading the picture reader");
  let timer;
  const limit = new Promise((_, no) => (timer = setTimeout(() => no(new Error("the picture reader did not start in 60 seconds")), 60000)));
  try {
    const w = await Promise.race([startOcr(code), limit]);
    stage("reading the pictures");
    return w;
  } catch (e) {
    ocrFailedAt = Date.now();
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
// MORE THAN ONE READER: a page needs 2-3 readings (sparse, page, without frames) and every reading takes seconds. They are independent,
// so on a computer with several cores they run side by side on extra readers of the same language (the first reader is always there).
// The result is exactly the same, only sooner. 2 cores or less: no extra readers, everything runs one after the other as before.
const OCR_EXTRA = Math.max(0, Math.min(2, (navigator.hardwareConcurrency || 2) - 2, (navigator.deviceMemory || 4) >= 4 ? (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || "") ? 1 : 2) : 0));
let tessStarting = null; // { code, p }: a start is made once, even if several readings ask at the same time
let tessExtra = [];
let tessGen = 0;
const tessBusy = new Set();
const tessWait = [];
function takeReader() {
  const free = [tessWorker, ...tessExtra].find((w) => w && !tessBusy.has(w));
  if (free) {
    tessBusy.add(free);
    return Promise.resolve(free);
  }
  return new Promise((res) => tessWait.push(res));
}
function giveReader(w) {
  if (w !== tessWorker && !tessExtra.includes(w)) return; // the language changed meanwhile: this reader is gone
  const n = tessWait.shift();
  if (n) n(w);
  else tessBusy.delete(w);
}
// runs fn(reader) on a free reader that is set to the wanted page-segmentation mode ("3" page, "11" sparse text)
async function ocrRun(code, psm, fn) {
  await ocrWorker(code);
  const w = await takeReader();
  try {
    if (w.__psm !== psm) {
      await w.setParameters({ tessedit_pageseg_mode: psm });
      w.__psm = psm;
    }
    return await fn(w);
  } finally {
    giveReader(w);
  }
}
// only the lines and words are used: the hOCR / TSV copies of the same result cost time and are never read
const OCR_OUT = { blocks: true, text: true, hocr: false, tsv: false };
async function ocrStop() {
  tessGen++;
  const all = [tessWorker, ...tessExtra].filter(Boolean);
  tessWorker = null;
  tessLang = "";
  tessExtra = [];
  tessBusy.clear();
  await Promise.all(all.map((w) => w.terminate().catch(() => {})));
}
function spawnExtras(T, l, opts, gen) {
  (async () => {
    for (let i = 0; i < OCR_EXTRA; i++) {
      if (gen !== tessGen) return;
      try {
        const w = await T.createWorker(l, 1, opts);
        if (gen !== tessGen) {
          w.terminate().catch(() => {});
          return;
        }
        w.__psm = "3";
        tessExtra.push(w);
        const n = tessWait.shift();
        if (n) {
          tessBusy.add(w);
          n(w);
        }
      } catch (e) {
        return; // the first reader keeps working alone
      }
    }
  })();
}
async function startOcr(code) {
  const T = await loadTesseract();
  if (tessWorker && tessLang === code) return tessWorker;
  if (tessStarting && tessStarting.code === code) return tessStarting.p;
  const p = (async () => {
    await ocrStop();
    const l = OCR_LANG[code];
    const opts = { langPath: `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${l}/4.0.0_best_int` };
    const gen = tessGen;
    const w = await T.createWorker(l, 1, opts);
    w.__psm = "3";
    tessWorker = w;
    tessLang = code;
    spawnExtras(T, l, opts, gen);
    return w;
  })();
  tessStarting = { code, p };
  try {
    return await p;
  } finally {
    if (tessStarting && tessStarting.p === p) tessStarting = null;
  }
}

// words found in the picture -> the same {str, x, y, w, size} items a PDF gives (points, y = baseline)
async function ocrItems(canvas, code, S, minConf = 30) {
  const data = await ocrRun(code, "3", async (w) => (await w.recognize(canvas, {}, OCR_OUT)).data);
  const items = [];
  for (const wd of data.words || []) {
    const t = (wd.text || "").trim();
    if (!t || wd.confidence < minConf) continue;
    const b = wd.bbox;
    const h = b.y1 - b.y0;
    items.push({ str: t, x: b.x0 / S, w: (b.x1 - b.x0) / S, y: (b.y1 - 0.2 * h) / S, size: Math.max(6, (0.8 * h) / S) });
  }
  return items;
}

// text blocks for pictures: Tesseract lines, junk filtered out, neighbouring lines of one label merged. Boxes are px on the canvas.
function plausible(t) {
  const letters = (t.match(/\p{L}/gu) || []).length;
  if (letters < 3) return false;
  if ((t.match(/[\p{L}\p{N}]/gu) || []).length / t.replace(/\s/g, "").length < 0.75) return false; // "30 days" is real text
  const words = t.split(" ");
  const short = words.filter((w) => w.length <= 1).length;
  return !(words.length > 2 && short / words.length > 0.4);
}
function grayCopy(src) {
  const c = document.createElement("canvas");
  c.width = src.width;
  c.height = src.height;
  const x = c.getContext("2d");
  x.filter = "grayscale(1)";
  x.drawImage(src, 0, 0);
  return c;
}
function withoutFrames(src) {
  const W = src.width, H = src.height;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const x = c.getContext("2d");
  x.drawImage(src, 0, 0);
  const img = x.getImageData(0, 0, W, H), d = img.data;
  const dark = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) dark[i] = d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114 < 140 ? 1 : 0;
  const long = Math.max(50, W * 0.045);
  const sweep = (n, m, at) => {
    for (let a = 0; a < n; a++)
      for (let b = 0, s = 0; b <= m; b++) {
        if (b < m && dark[at(a, b)]) continue;
        if (b - s > long) for (let k = s; k < b; k++) d.fill(255, at(a, k) * 4, at(a, k) * 4 + 3);
        s = b + 1;
      }
  };
  sweep(H, W, (y, k) => y * W + k);
  sweep(W, H, (k, y) => y * W + k);
  x.putImageData(img, 0, 0);
  return c;
}
// a grayscale copy no wider than maxSide: Tesseract's time grows with the number of pixels, so this is the biggest speed-up
function smallGray(src, maxSide) {
  // small pictures (screenshots, slides) are ENLARGED and sharpened, otherwise numbers and first letters are lost ("30 days" read as "days")
  const long = Math.max(src.width, src.height);
  const k = long > maxSide ? maxSide / long : Math.min(3, 3000 / long);
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(src.width * k));
  c.height = Math.max(1, Math.round(src.height * k));
  const x = c.getContext("2d");
  x.filter = "grayscale(1)";
  x.imageSmoothingQuality = "high";
  x.drawImage(src, 0, 0, c.width, c.height);
  if (k > 1) sharpen(x, c.width, c.height);
  return { c, k };
}
// unsharp mask on the gray picture: pixel + 1.5 x (pixel - the average around it)
function sharpen(x, W, H) {
  const img = x.getImageData(0, 0, W, H), d = img.data;
  const g = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) g[i] = d[i * 4];
  const r = 3;
  const blur = (from, n, m, step, line) => {
    const to = new Uint8Array(W * H);
    for (let a = 0; a < n; a++) {
      const at = (b) => from[a * line + Math.min(m - 1, Math.max(0, b)) * step];
      let sum = 0;
      for (let b = -r; b <= r; b++) sum += at(b);
      for (let b = 0; b < m; b++) {
        to[a * line + b * step] = sum / (2 * r + 1);
        sum += at(b + r + 1) - at(b - r);
      }
    }
    return to;
  };
  const soft = blur(blur(g, H, W, 1, W), W, H, W, 1);
  for (let i = 0; i < W * H; i++) d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = Math.max(0, Math.min(255, g[i] + 1.5 * (g[i] - soft[i])));
  x.putImageData(img, 0, 0);
}
const COPYRIGHT = /copyright|all rights reserved|mcgraw|\u00a9/i;
// the same picture repeated on many pages (logos, slide designs) is read only ONCE, then its result is reused
const ocrSeen = new Map();
async function ocrParas(canvas, code, minConf = 68, maxSide = 1500, frames = false) {
  let key = null;
  try {
    const px = new Uint32Array(canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data.buffer);
    let a = 2166136261, b = 5381;
    for (let i = 0; i < px.length; i++) {
      a = Math.imul(a ^ px[i], 16777619);
      b = (Math.imul(b, 31) + px[i]) | 0;
    }
    key = [code, minConf, maxSide, frames, canvas.width, canvas.height, a, b].join();
  } catch (e) {}
  if (key && ocrSeen.has(key)) return ocrSeen.get(key).map((p) => ({ ...p }));
  const res = await ocrParasRead(canvas, code, minConf, maxSide, frames);
  if (key) {
    ocrSeen.set(key, res.map((p) => ({ ...p })));
    if (ocrSeen.size > 80) ocrSeen.delete(ocrSeen.keys().next().value);
  }
  return res;
}
async function ocrParasRead(canvas, code, minConf, maxSide, frames) {
  await ocrWorker(code);
  // the reduced gray copy is made ONCE and shared by the two readings of the same picture (it used to be made twice)
  const g = smallGray(canvas, maxSide);
  const nf = frames ? withoutFrames(canvas) : null; // words inside boxes are lost behind thick frames: a reading with every long line erased finds them
  const gn = nf ? smallGray(nf, maxSide) : null;
  const read = (gc, psm) => ocrRun(code, psm, async (w) => (await w.recognize(gc.c, {}, OCR_OUT)).data);
  const parse = (data, k) => {
    const back = (b) => ({ x0: b.x0 / k, y0: b.y0 / k, x1: b.x1 / k, y1: b.y1 / k });
    const out = [];
    // one "line" can join two labels that sit far apart: cut it at wide gaps first
    const parts = (data.lines || []).flatMap((ln) => {
      const cuts = [];
      let prev = null;
      for (const w of ln.words || []) {
        const b = w.bbox;
        if (!prev || b.x0 - prev.x1 > 3 * (b.y1 - b.y0)) cuts.push({ words: [], text: "", confidence: ln.confidence, bbox: ln.bbox });
        cuts[cuts.length - 1].words.push(w);
        prev = b;
      }
      return cuts.length > 1 ? cuts : [ln];
    });
    for (const ln of parts) {
      // arrows and curves are often "read" as symbols: keep only the words the reader is sure about
      const all = ln.words || [];
      const good = all.filter((w) => w.confidence >= minConf && /[\p{L}\p{N}]/u.test(w.text));
      const text = (all.length ? good.map((w) => w.text).join(" ") : ln.text || "").replace(/\s+/g, " ").trim();
      if (!text || ln.confidence < minConf || !plausible(text)) continue;
      const b = back(
        good.length
          ? { x0: Math.min(...good.map((w) => w.bbox.x0)), y0: Math.min(...good.map((w) => w.bbox.y0)), x1: Math.max(...good.map((w) => w.bbox.x1)), y1: Math.max(...good.map((w) => w.bbox.y1)) }
          : ln.bbox
      );
      out.push({ text, x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, lines: 1, lh: b.y1 - b.y0 });
    }
    return out;
  };
  const L = [];
  try {
    // ONE reading in "sparse text" mode (each label of a drawing is read on its own), a second one in "page" mode picks up labels the first one
    // missed (text inside circles, arrows ...), a third one on the copy without frames. They are independent: all are started together.
    const [d1, d2, d3] = await Promise.all([read(g, "11"), read(g, "3"), gn ? read(gn, "11") : null]);
    L.push(...parse(d1, g.k));
    for (const l of parse(d2, g.k)) {
      // same place read twice: keep the fuller reading ("15-minute daily" over "minute daily")
      const same = L.filter((p) => l.x0 < p.x1 && p.x0 < l.x1 && l.y0 < p.y1 && p.y0 < l.y1);
      const size = (t) => t.replace(/[^\p{L}\p{N}]/gu, "").length;
      if (same.length && size(l.text) <= same.reduce((n, p) => n + size(p.text), 0)) continue;
      for (const p of same) L.splice(L.indexOf(p), 1);
      L.push(l);
    }
    if (d3) {
      for (const l of parse(d3, gn.k)) {
        const cx = (l.x0 + l.x1) / 2, cy = (l.y0 + l.y1) / 2;
        if (!L.some((p) => cx >= p.x0 - 4 && cx <= p.x1 + 4 && cy >= p.y0 - 4 && cy <= p.y1 + 4)) L.push(l);
      }
    }
  } finally {
    g.c.width = g.c.height = 0;
    if (gn) gn.c.width = gn.c.height = 0;
    if (nf) nf.width = nf.height = 0;
  }
  L.sort((p, q) => p.y0 - q.y0 || p.x0 - q.x0);
  const out = [];
  for (const l of L) {
    const h = l.y1 - l.y0;
    let t = null;
    for (let k = out.length - 1; k >= Math.max(0, out.length - 6); k--) {
      const p = out[k];
      const gap = l.y0 - p.y1;
      if (gap < -0.3 * h || gap > 0.7 * h) continue;
      if (h / p.lh < 0.65 || h / p.lh > 1.5) continue;
      if (Math.abs(l.x0 - p.x0) > 1.5 * h && Math.abs((l.x0 + l.x1) / 2 - (p.x0 + p.x1) / 2) > 1.5 * h) continue;
      // two known labels under each other are a list ("work tasks / work products"), not one sentence
      if (!/:$/.test(p.text) && termOf(p.text) && termOf(l.text)) continue;
      t = p;
      break;
    }
    if (t) {
      t.text += " " + l.text;
      t.x0 = Math.min(t.x0, l.x0);
      t.x1 = Math.max(t.x1, l.x1);
      t.y1 = Math.max(t.y1, l.y1);
      t.lines++;
    } else out.push({ ...l });
  }
  return out;
}

async function loadBitmap(file) {
  try {
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch (e) {
    return await new Promise((res, rej) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = () => rej(new Error("This browser cannot open this image (try PNG or JPG)."));
      img.src = url;
    });
  }
}

// ------------------------------------------------------------------ one page

async function processPage(page, opts, onTick) {
  const S = opts.scale;
  const vp1 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: S });
  const W = Math.floor(vp.width);
  let H = Math.floor(vp.height);

  let src = document.createElement("canvas");
  src.width = W;
  src.height = H;
  let sctx = src.getContext("2d", { willReadFrequently: true });
  sctx.fillStyle = "#ffffff";
  sctx.fillRect(0, 0, W, H);
  await page.render({ canvasContext: sctx, viewport: vp }).promise;

  const tc = await page.getTextContent();
  let items = [];
  for (const it of tc.items) {
    if (!("str" in it) || !it.str.trim()) continue;
    const tr = it.transform;
    const [x, y] = vp1.convertToViewportPoint(tr[4], tr[5]);
    items.push({ str: it.str, x, y, w: it.width, size: Math.hypot(tr[2], tr[3]) || it.height || 10, mono: !!(tc.styles && tc.styles[it.fontName] && tc.styles[it.fontName].fontFamily === "monospace") });
  }
  // pictures / shapes next to the text (formula images...): the translation must never cut through them
  let obstacles = [];
  opts._big = false;
  opts._draw = [];
  let bigPicture = false; // a picture of at least 3% of the page: it may hold writing, so it is always read
  if (items.length) {
    try {
      const lib = await loadPdfjs();
      const opl = await page.getOperatorList();
      opts._draw = drawingRanges(opl.fnArray, opl.argsArray, lib.OPS, (x, y) => vp1.convertToViewportPoint(x, y), vp1.width,
        itemsToSegments(items, {}).filter((g) => g.text.split(/\s+/).length > 6).map((g) => (g.y0 + g.y1) / 2));
      const boxes = imageBoxes(opl.fnArray, opl.argsArray, lib.OPS, (x, y) => vp1.convertToViewportPoint(x, y), vp1.width, vp1.height);
      obstacles = boxes.map((r) => ({ y0: r.y0 * S, y1: r.y1 * S }));
      bigPicture = boxes.some((r) => (r.x1 - r.x0) * (r.y1 - r.y0) >= 0.03 * vp1.width * vp1.height); opts._big = bigPicture;
      opts._pics = boxes.filter((r) => (r.x1 - r.x0) * (r.y1 - r.y0) >= 0.03 * vp1.width * vp1.height).slice(0, 3).map((r) => ({ x0: r.x0 * S, y0: r.y0 * S, x1: r.x1 * S, y1: r.y1 * S }));
    } catch (e) {}
  }
  // the text layer does not depend on what is found inside the pictures, so its translation starts NOW (the translation engine and the picture
  // readers are different threads) and is only waited for when the page is put together. Same sentences, same answers, just no waiting in a row.
  let pre = null;
  if (items.length && currentEngine() !== "smart") {
    try {
      pre = translateSentences(neededOf(items, false, opts), opts.src, opts.tgt, null, true);
      pre.catch(() => {});
    } catch (e) {
      pre = null;
    }
  }
  let ocred = false;
  if (!items.length && currentEngine() === "smart") {
    // scanned page: the smart engine reads, translates and paints only the text areas
    try {
      const regions = await smart.readAndTranslate(src, opts.src, opts.tgt);
      if (regions.length) {
        const w0 = src.width;
        const out = smart.openUnder(src, regions, opts.tgt, FONT_STACK);
        const jpeg = await toJpeg(out, opts.quality);
        const res = { jpeg, wPx: out.width, hPx: out.height, wPt: w0 / S, hPt: ((w0 / S) * out.height) / out.width, failed: 0, kept: regions.length };
        out.width = out.height = 0;
        return res;
      }
    } catch (e) {
      opts._ocrErr = String((e && e.message) || e);
    }
  }
  if (!items.length) {
    // no text layer: a scanned page, read it as a picture
    try {
      items = await ocrItems(src, opts.src, S);
      ocred = items.length > 0;
    } catch (e) {
      opts._ocrErr = String((e && e.message) || e);
    }
  }
  // a page can have a text layer AND pictures with writing inside (pasted slides, diagrams, screenshots).
  // Their labels are translated BESIDE the original (empty spot next to it) directly on the page: the drawing is never cut, stretched or covered.
  let figRanges = [];
  opts._art = obstacles.length > 0; // this page has pictures or drawings
  if (items.length && !ocred) {
    try {
      const segs0 = itemsToSegments(items, {});
      const rects = segs0.map((g) => ({ x0: g.x0 * S, y0: g.y0 * S, x1: g.x1 * S, y1: g.y1 * S }));
      const ratio = uncoveredInk(sctx.getImageData(0, 0, W, H).data, W, H, rects);
      if (bigPicture) { // vector diagrams of a text PDF are left untouched: no picture reading, no painting over them // small logos and page numbers do not need the (slow) picture reader; a light line drawing has little ink, so the limit is low
        opts._art = true;
        const regs = await figureRegions(src, W, H, rects, opts, onTick);
        if (regs.length) {
          figRanges = figureRanges(regs, H);
          const cv = smart.paintBeside(src, regs, opts.tgt, FONT_STACK, { keepSize: true, inPlace: !!opts.figReplace });
          if (cv !== src) {
            src = cv;
            H = src.height;
            sctx = src.getContext("2d", { willReadFrequently: true });
          }
        }
      }
    } catch (e) {
      if (e && /cancel/i.test(e.message || "")) throw e;
      opts._ocrErr = String((e && e.message) || e);
    }
  }
  return finishPage(src, sctx, items, W, H, S, opts, onTick, ocred, obstacles.concat(figRanges.map(([a, b]) => ({ y0: a, y1: b }))), figRanges, ocred ? null : pre);
}

// every sentence of a page that has to be translated (the same list finishPage works with)
function neededOf(items, ocred, opts) {
  const segs = itemsToSegments(items, ocred && isRtl(opts.src) ? { rtl: true } : {});
  const needed = new Set();
  for (const p of finalizeParagraphs(groupSegments(segs))) for (const s of sentencesToTranslate(p.text)) needed.add(s);
  return [...needed];
}

// how many separate dark things a horizontal line across the page runs through
function darkRuns(ctx, y, W, H) {
  const d = ctx.getImageData(0, Math.max(0, Math.min(H - 1, Math.round(y))), W, 1).data;
  let runs = 0, on = false;
  for (let i = 0; i < W; i++) {
    const dark = d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114 < 140;
    if (dark && !on) runs++;
    on = dark;
  }
  return runs;
}

// each label: right under the English one, else right above it, smaller if needed; only where the pixels are empty
function writeLabels(ctx, labels, W, H, S, sideOnly) {
  const done = new Set();
  const orig = ctx.getImageData(0, 0, W, H).data;
  const taken = [];
  let own = 0; // background pixel of the current label: the Arabic must sit on the same colour
  const diff = (a, b) => Math.abs(orig[a] - orig[b]) + Math.abs(orig[a + 1] - orig[b + 1]) + Math.abs(orig[a + 2] - orig[b + 2]);
  const smooth = (x, y, w, h) => { // same background that only fades slowly, starting from the heading's own colour
    if (x < 0 || y < 0 || x + w > W || y + h > H || diff((y * W + x) * 4, own) > 90) return false;
    for (let j = 0; j < h; j++)
      for (let i = 0; i < w; i++) {
        const k = ((y + j) * W + x + i) * 4;
        if ((i && diff(k, k - 4) > 24) || (j && diff(k, k - W * 4) > 24)) return false;
      }
    return true;
  };
  const free = (x, y, w, h) => {
    if (x < 0 || y < 0 || x + w > W || y + h > H) return false;
    if (taken.some((t) => x < t.x + t.w && t.x < x + w && y < t.y + t.h && t.y < y + h)) return false;
    const b = (y * W + x) * 4;
    if (Math.abs(orig[b] - orig[own]) + Math.abs(orig[b + 1] - orig[own + 1]) + Math.abs(orig[b + 2] - orig[own + 2]) > 45) return false;
    for (let j = 0; j < h; j++)
      for (let i = 0; i < w; i++) {
        const k = ((y + j) * W + x + i) * 4;
        if (Math.abs(orig[k] - orig[b]) + Math.abs(orig[k + 1] - orig[b + 1]) + Math.abs(orig[k + 2] - orig[b + 2]) > 30) return false;
      }
    return true;
  };
  const intoBox = (p, ar, color) => {
    const x0 = Math.floor(p.x0 * S), x1 = Math.ceil(p.x1 * S), y0 = Math.floor(p.y0 * S), y1 = Math.ceil(p.y1 * S);
    const th = y1 - y0, mid = Math.round((y0 + y1) / 2), probe = x0 - 3;
    if (probe < 1 || x1 + 3 >= W || y0 < 1 || y1 >= H - 1 || th < 4) return false;
    const at = (mid * W + probe) * 4;
    const same = (x, y) => { const k = (y * W + x) * 4; return Math.abs(orig[k] - orig[at]) + Math.abs(orig[k + 1] - orig[at + 1]) + Math.abs(orig[k + 2] - orig[at + 2]) <= 30; };
    let l = probe, r = x1 + 3, t = mid, b = mid;
    while (l > 0 && same(l - 1, mid)) l--;
    while (r < W - 1 && same(r + 1, mid)) r++;
    while (t > 0 && same(probe, t - 1)) t--;
    while (b < H - 1 && same(probe, b + 1)) b++;
    const bw = r - l, bh = b - t;
    if (!same(x1 + 3, mid) || bw > W * 0.45 || bh < th * 1.35 || bh > th * 5) return false;
    let f = Math.min(p.size * S * 0.85, bh * 0.4);
    ctx.font = `${f}px ${FONT_STACK}`;
    const wide = ctx.measureText(ar).width;
    if (wide > bw - 6) f *= (bw - 6) / wide;
    if (f < p.size * S * 0.45) return false;
    // the original English pixels are kept, only made a little smaller
    const sw = x1 - x0 + 4, sh = th + 2;
    const tmp = document.createElement("canvas");
    tmp.width = sw;
    tmp.height = sh;
    tmp.getContext("2d").drawImage(ctx.canvas, x0 - 2, y0 - 1, sw, sh, 0, 0, sw, sh);
    ctx.fillStyle = `rgb(${orig[at]},${orig[at + 1]},${orig[at + 2]})`;
    ctx.fillRect(x0 - 2, y0 - 1, sw, sh);
    const k = Math.min(1, (bh * 0.48) / sh), cx = (x0 + x1) / 2;
    ctx.drawImage(tmp, cx - (sw * k) / 2, t + bh * 0.29 - (sh * k) / 2, sw * k, sh * k);
    ctx.font = `${f}px ${FONT_STACK}`;
    ctx.fillStyle = color || "#1F2937";
    ctx.fillText(ar, cx, t + bh * 0.73);
    return true;
  };
  ctx.save();
  ctx.direction = "rtl";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const { p, ar } of labels) {
    own = (Math.max(0, Math.round(p.y0 * S)) * W + Math.max(0, Math.round(p.x0 * S) - 3)) * 4;
    const oneLine = p.y1 - p.y0 < p.size * (sideOnly ? 2.2 : 1.8);
    const color = inkColor(ctx.getImageData(Math.floor(p.x0 * S), Math.floor(p.y0 * S), Math.max(1, Math.ceil((p.x1 - p.x0) * S)), Math.max(1, Math.ceil((p.y1 - p.y0) * S))).data);
    const cx = ((p.x0 + p.x1) / 2) * S;
    if (!sideOnly && oneLine && intoBox(p, ar, color)) {
      done.add(p);
      continue;
    }
    placing: for (let k = 0.9; k >= (sideOnly ? 0.45 : 0.55); k -= 0.07) {
      const f = p.size * S * k;
      ctx.font = `${f}px ${FONT_STACK}`;
      const w = Math.ceil(ctx.measureText(ar).width) + 2, h = Math.ceil(f * (sideOnly ? 1.15 : 1.3));
      const x = Math.round(w <= (p.x1 - p.x0) * S ? cx - w / 2 : p.x0 * S); // centred under a short label, otherwise starting where it starts
      const beside = [Math.round(p.x1 * S + 6 * S), Math.round(((p.y0 + p.y1) / 2) * S - h / 2)];
      const spots = oneLine ? [beside] : [];
      if (!sideOnly) for (const y of [p.y1 * S + 1, p.y0 * S - h - 1, p.y1 * S + 4].map(Math.round)) spots.push([x, y]);
      for (const [x, y] of spots) {
        if (!(sideOnly ? smooth(x, y, w, h) || (/^\d\s*\u00B7/.test(p.text) && smooth(x, y + Math.round(h * 0.2), w, Math.round(h * 0.6))) : free(x, y, w, h))) continue;
        const bg = (y * W + x) * 4;
        const light = (v) => v.length === 3 && Math.min(...v) > 190;
        const ink = !color ? [] : color[0] === "#" ? [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16)) : (color.match(/\d+/g) || []).slice(0, 3).map(Number);
        // white writing that lands outside its coloured box takes the box colour, so it matches and stays visible
        const b0 = (Math.max(0, Math.round(p.y0 * S) + 1) * W + Math.max(0, Math.round(p.x0 * S) - 2)) * 4;
        const boxColor = [orig[b0], orig[b0 + 1], orig[b0 + 2]];
        ctx.fillStyle = !color ? "#1F2937" : light(ink) && light([orig[bg], orig[bg + 1], orig[bg + 2]]) ? (light(boxColor) ? "#1F2937" : `rgb(${boxColor.join(",")})`) : color;
        ctx.fillText(ar, x + w / 2, y + h / 2);
        taken.push({ x, y, w, h });
        done.add(p);
        break placing;
      }
    }
  }
  ctx.restore();
  return done;
}

async function finishPage(src, sctx, items, W, H, S, opts, onTick, ocred, obstacles = [], figRanges = [], pre = null) {
  const segs = itemsToSegments(items, ocred && isRtl(opts.src) ? { rtl: true } : {});
  // writing that is ALREADY Arabic is left alone (translating it as English produces nonsense)
  const AR_TEXT = /[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
  const toRead = opts.tgt === "ar" && opts.src !== "ar" ? segs.filter((g) => !AR_TEXT.test(g.text)) : segs.slice();
  // program code stays exactly as written: by its monospace font or by its look
  const codeRows = items.filter((i) => i.mono);
  const code = (g) => isCode(g.text) || codeRows.some((i) => i.x >= g.x0 - 1 && i.x < g.x1 && i.y > g.y0 && i.y <= g.y1);
  for (let i = toRead.length - 1; i >= 0; i--) if (!ocred && code(toRead[i])) toRead.splice(i, 1);
  const inDraw = (g) => !ocred && (opts._draw || []).some((d) => d.diagram && (g.y0 + g.y1) / 2 > d.y0 && (g.y0 + g.y1) / 2 < d.y1);
  const isHead = (g) => /^\d\s*\u00B7/.test(g.text.trim());
  const alone = (g) => inDraw(g) || isHead(g);
  const paras = finalizeParagraphs(groupSegments(toRead.filter((g) => !alone(g)))).concat(toRead.filter(alone).flatMap((g) => finalizeParagraphs(groupSegments([g]))));
  const fromText = obstaclesFromSegments(segs);
  const hardObs = obstacles.concat(fromText.hard.map((r) => ({ y0: r.y0 * S, y1: r.y1 * S })));
  const softObs = fromText.soft.map((r) => ({ y0: r.y0 * S, y1: r.y1 * S }));

  // two columns: each one is opened up on its own, so a gap in one never cuts through the writing of the other
  if (!ocred && !items.length && !opts._split && opts.mode !== "panel") {
    const col = findColumns(segs, W / S, H / S);
    if (col && emptyLane(sctx, Math.round(col.x * S), Math.floor(col.top * S), Math.ceil(col.bot * S), H)) {
      return composeColumns(src, items, W, H, S, col, opts, onTick, obstacles, figRanges, pre);
    }
  }

  const needed = new Set();
  for (const p of paras) for (const s of sentencesToTranslate(p.text)) needed.add(s);
  let dict = pre ? await pre : null;
  const miss = dict ? [...needed].filter((x) => !dict.has(x)) : [...needed]; // (never expected; a safety net so no sentence is ever skipped)
  if (miss.length) {
    const more = await translateSentences(miss, opts.src, opts.tgt, onTick);
    dict = dict ? new Map([...dict, ...more]) : more;
  }

  const kept = [];
  const arabic = [];
  let failed = 0;
  for (const p of paras) {
    const ar = (opts.src === "en" && opts.tgt === "ar" && noticeAr(p.text)) || assembleTranslation(p.text, (s) => dict.get(s) || null);
    if (ar) {
      kept.push(p);
      arabic.push(ar);
    } else failed++;
  }

  // labels inside a diagram get their Arabic written INTO free space of the drawing: nothing is cut or covered
  const labels = [];
  for (let i = 0; i < kept.length; i++) {
    const cy = (kept[i].y0 + kept[i].y1) / 2;
    if (!ocred && (opts._draw || []).some((d) => d.diagram && cy > d.y0 && cy < d.y1)) labels.push({ p: kept[i], ar: arabic[i] });
  }
  if (labels.length) {
    const placed = writeLabels(sctx, labels, W, H, S);
    for (let i = kept.length - 1; i >= 0; i--)
      if (placed.has(kept[i])) {
        kept.splice(i, 1);
        arabic.splice(i, 1);
      }
  }
  if (!ocred && kept.length) {
    const sizes = kept.map((p) => p.size).sort((a, b) => a - b);
    const usual = sizes[sizes.length >> 1];
    const heads = kept.map((p, i) => ({ p, ar: arabic[i] })).filter(({ p }) => p.size >= usual * 1.15 || /^\d\s*\u00B7/.test(p.text));
    const beside = writeLabels(sctx, heads, W, H, S, true);
    for (let i = kept.length - 1; i >= 0; i--)
      if (beside.has(kept[i])) {
        kept.splice(i, 1);
        arabic.splice(i, 1);
      }
  }
  const noCut = ocred ? [] : (opts._draw || []).map((d) => ({ y0: d.y0 * S, y1: d.y1 * S }));

  let out = src;
  if (kept.length) {
    if ((opts._big || ocred) && currentEngine() !== "smart") {
      // a sideways label gets ONE translation (the sideways one): the flat reading of the same word is dropped
      const done = await verticalLabels(src, opts).catch((e) => (console.warn("[vertical]", e), []));
      for (let i = kept.length - 1; i >= 0; i--) {
        const p = kept[i], cx = ((p.x0 + p.x1) / 2) * S;
        if (done.some((v) => cx > v.x0 - v.x1 + v.x0 && cx < v.x1 + v.x1 - v.x0 && p.y0 * S < v.y1 && p.y1 * S > v.y0 - (v.x1 - v.x0) * 2 && (p.x1 - p.x0) * S < (v.x1 - v.x0) * 4)) {
          kept.splice(i, 1);
          arabic.splice(i, 1);
        }
      }
    }
    const common = { W, H, S, paras: kept, arabic, measureFor, arScale: opts.arScale };
    const dirs = { rtl: isRtl(opts.tgt), srcRtl: isRtl(opts.src) };
    const panel = () => Object.assign(planPanel(common), dirs);
    if (opts.mode === "panel") {
      const plan = panel();
      plan.items.forEach((it, i) => {
        const p = kept[i];
        it.color = inkColor(sctx.getImageData(Math.floor(p.x0 * S), Math.floor(p.y0 * S), Math.max(1, Math.ceil((p.x1 - p.x0) * S)), Math.max(1, Math.ceil((p.y1 - p.y0) * S))).data);
      });
      out = composePanel(src, plan, W, H, S);
    } else {
      const pix = sctx.getImageData(0, 0, W, H).data; // the page is read ONCE; every check below uses this copy
      const analyzer = makeAnalyzer(pix, W, H);
      const seen = new Map();
      const runsAt = (y) => { // same test as darkRuns(), without reading the canvas again, remembered per row
        const row = Math.max(0, Math.min(H - 1, Math.round(y)));
        let runs = seen.get(row);
        if (runs !== undefined) return runs;
        runs = 0;
        for (let i = 0, on = false, p = row * W * 4; i < W; i++, p += 4) {
          const dark = pix[p] * 0.299 + pix[p + 1] * 0.587 + pix[p + 2] * 0.114 < 140;
          if (dark && !on) runs++;
          on = dark;
        }
        seen.set(row, runs);
        return runs;
      };
      const flat = new Map();
      const plain = (y) => { if (!flat.has(y)) flat.set(y, analyzer.plainRow(y, 0.9, 70)); return flat.get(y); };
      const inFig = (y) => figRanges.some(([a, b]) => y > a + 2 && y < b - 2);
      // on a page with a drawing a gap is opened only on a row that nothing crosses, not even one thin line, and never inside a picture
      const untouched = (y) => {
        const row = Math.max(0, Math.min(H - 1, Math.round(y)));
        for (let x = Math.floor(W * 0.07) + 1, p = (row * W + x) * 4; x < W * 0.93; x++, p += 4)
          if (Math.abs(pix[p] - pix[p - 4]) + Math.abs(pix[p + 1] - pix[p - 3]) + Math.abs(pix[p + 2] - pix[p - 2]) > 40) return false;
        return true;
      };
      // independent of the drawing list: a row may only be repeated if it looks the same just above and below it.
      // Slanted arrows, curves, corners and shape edges all fail this, so they are never stretched or sliced.
      const still = (y) => {
        const row = Math.max(3, Math.min(H - 4, Math.round(y)));
        for (const d of [-3, 3]) {
          let n = 0;
          for (let x = Math.floor(W * 0.04), p = (row * W + x) * 4, q = ((row + d) * W + x) * 4; x < W * 0.96; x++, p += 4, q += 4)
            if (Math.abs(pix[p] - pix[q]) + Math.abs(pix[p + 1] - pix[q + 1]) + Math.abs(pix[p + 2] - pix[q + 2]) > 40 && ++n > 2) return false;
        }
        return true;
      };
      // a row with no text on it: identical to the rows touching it (slanted lines and drawings are excluded by noCut below)
      const onText = (y) => segs.some((g) => y > g.y0 * S + 2 && y < g.y1 * S - 2);
      const snug = (y) => {
        if (onText(y)) return false;
        const row = Math.max(1, Math.min(H - 2, Math.round(y)));
        if (!plain(row) || noCut.some((r) => row > r.y0 + 2 && row < r.y1 - 2) || obstacles.some((r) => row > r.y0 + 2 && row < r.y1 - 2)) return false;
        for (const d of [-1, 1]) {
          let n = 0;
          for (let x = Math.floor(W * 0.04), p = (row * W + x) * 4, q = ((row + d) * W + x) * 4; x < W * 0.96; x++, p += 4, q += 4)
            if (Math.abs(pix[p] - pix[q]) + Math.abs(pix[p + 1] - pix[q + 1]) + Math.abs(pix[p + 2] - pix[q + 2]) > 40 && ++n > 2) return false;
        }
        return true;
      };
      const inPic = (y) => obstacles.some((r) => y > r.y0 + 2 && y < r.y1 - 2);
      const tight = !ocred; // a normal text PDF: the translation always goes right UNDER its line
      const safe = ocred ? null : tight ? (y) => !onText(y) && plain(y) && still(y) && !inPic(y) && !softObs.some((r) => y > r.y0 + 2 && y < r.y1 - 2) && !noCut.some((r) => y > r.y0 + 2 && y < r.y1 - 2) : (y) => !inFig(y) && !softObs.some((r) => y > r.y0 + 2 && y < r.y1 - 2) && plain(y) && !(opts._art && (inPic(y) || !untouched(y)));
      const plan = Object.assign(planInline({ ...common, tight, noCut, snug, analyzer, safe, colorOf: (p) => inkColor(sctx.getImageData(Math.floor(p.x0 * S), Math.floor(p.y0 * S), Math.max(1, Math.ceil((p.x1 - p.x0) * S)), Math.max(1, Math.ceil((p.y1 - p.y0) * S))).data), obstacles: hardObs, softObstacles: softObs }), dirs, { tight, S });
      // a cut that would go through a drawing (or smear shapes on a scanned page) is never made: the whole translation goes under the page instead
      // pictures on the page no longer force "beside": the cuts already go around pictures, so the text keeps its translation UNDER each line
      const smears = ocred || plan.cuts.some((c) => !plain(c.y)); // a faint slide background is not a shape: the translation stays UNDER its line
      // a drawing made of lines is not a "picture" the cuts know about: opening a gap would slice it, so such a page is never cut
      const drawn = opts._art && plan.cuts.some((c) => inFig(c.y) || inPic(c.y) || !untouched(c.y));
      if (!tight && (plan.totalH > H * 3.5 || W * plan.totalH > 15e6 || smears || drawn)) {
        // the page cannot be opened up between lines: write each translation under (or beside) its own line, in empty space
        const regions = kept.map((p, i) => ({
          box_2d: [((p.y0 * S) / H) * 1000, ((p.x0 * S) / W) * 1000, ((p.y1 * S) / H) * 1000, ((p.x1 * S) / W) * 1000],
          text: p.text,
          translation: arabic[i],
          lines: Math.max(1, Math.round((p.y1 - p.y0) / (p.size * 1.2))),
          under: !!noticeAr(p.text),
        }));
        out = smart.paintBeside(src, regions, opts.tgt, FONT_STACK, { keepSize: true });
        H = out.height;
      }
      else out = composeInline(src, plan, W, H);
    }
  }

  const jpeg = await toJpeg(out, opts.quality);
  const res = { jpeg, wPx: out.width, hPx: out.height, wPt: out.width / S, hPt: out.height / S, failed, kept: kept.length };
  if (opts.wantCanvas) {
    res.canvas = out; // the caller saves it as an image and frees it
    if (out !== src) src.width = src.height = 0;
    return res;
  }
  if (out !== src) out.width = out.height = 0;
  src.width = src.height = 0;
  return res;
}

// true when the lane between the columns holds no line or picture
function emptyLane(ctx, x, y0, y1, H) {
  const d = ctx.getImageData(x, y0, 1, Math.max(1, Math.min(H, y1) - y0)).data;
  let changes = 0;
  for (let i = 4; i < d.length; i += 4) if (Math.abs(d[i] - d[i - 4]) + Math.abs(d[i + 1] - d[i - 3]) + Math.abs(d[i + 2] - d[i - 2]) > 40) changes++;
  return changes <= 2;
}

// the page is split into: what is above the columns, the two columns, what is below. Each part is translated by itself and put back.
async function composeColumns(src, items, W, H, S, col, opts, onTick, obstacles, figRanges, pre) {
  const gx = Math.round(col.x * S), top = Math.floor(col.top * S), bot = Math.min(H, Math.ceil(col.bot * S));
  const part = async (x0, y0, w, h) => {
    if (w < 1 || h < 1) return null;
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const cx = c.getContext("2d", { willReadFrequently: true });
    cx.drawImage(src, x0, y0, w, h, 0, 0, w, h);
    const mine = items
      .filter((i) => i.x * S >= x0 - 1 && i.x * S < x0 + w && i.y * S > y0 && i.y * S <= y0 + h)
      .map((i) => ({ ...i, x: i.x - x0 / S, y: i.y - y0 / S }));
    const clip = (a, b) => [Math.max(0, a - y0), Math.min(h, b - y0)];
    const obs = obstacles.map((r) => clip(r.y0, r.y1)).filter(([a, b]) => b > a).map(([a, b]) => ({ y0: a, y1: b }));
    const figs = figRanges.map(([a, b]) => clip(a, b)).filter(([a, b]) => b > a);
    const r = await finishPage(c, cx, mine, w, h, S, { ...opts, _split: true, wantCanvas: true, _draw: (opts._draw || []).map((d) => ({ ...d, y0: d.y0 - y0 / S, y1: d.y1 - y0 / S })) }, onTick, false, obs, figs, pre);
    return r;
  };
  const head = await part(0, 0, W, top);
  const left = await part(0, top, gx, bot - top);
  const right = await part(gx, top, W - gx, bot - top);
  const foot = await part(0, bot, W, H - bot);
  const tall = (r) => (r ? r.canvas.height : 0);
  const mid = Math.max(tall(left), tall(right));
  const out = document.createElement("canvas");
  out.width = W;
  out.height = tall(head) + mid + tall(foot);
  const ctx = out.getContext("2d");
  const put = (r, x, y) => r && ctx.drawImage(r.canvas, x, y);
  put(head, 0, 0);
  for (const [r, x] of [[left, 0], [right, gx]]) {
    put(r, x, tall(head));
    // the shorter column is completed with its own bottom background
    if (r && tall(r) < mid) ctx.drawImage(r.canvas, 0, tall(r) - 1, r.canvas.width, 1, x, tall(head) + tall(r), r.canvas.width, mid - tall(r));
  }
  put(foot, 0, tall(head) + mid);
  let failed = 0, kept = 0;
  for (const r of [head, left, right, foot]) if (r) { failed += r.failed; kept += r.kept; r.canvas.width = r.canvas.height = 0; }
  src.width = src.height = 0;
  const res = { jpeg: await toJpeg(out, opts.quality), wPx: out.width, hPx: out.height, wPt: out.width / S, hPt: out.height / S, failed, kept };
  if (opts.wantCanvas) res.canvas = out;
  else out.width = out.height = 0;
  return res;
}

// ------------------------------------------------------------------ one file

// Speed: the text of ALL pages is collected first and translated in one go (big batches, no waiting between pages).
// The answers go into the usual cache, so each page below finds its sentences ready. Same sentences, same answers, just much faster.
async function prefetchPdfText(pdf, opts, row) {
  if (currentEngine() === "smart") return;
  try {
    const N = pdf.numPages;
    let group = new Set();
    let from = 1;
    const flush = async (to) => {
      if (!group.size) return;
      const list = [...group];
      group = new Set();
      const label = `pages ${from}-${to} of ${N}`;
      row.set((from / N) * 100, `Translating ${label} (the first time loads the translation model, this can take a few minutes)`);
      await translateSentences(list, opts.src, opts.tgt, (done, total) => row.set(((from - 1 + (to - from + 1) * (done / Math.max(1, total))) / N) * 100, `Translating ${label}: ${done}/${total}`), true);
    };
    for (let n = 1; n <= N; n++) {
      row.check();
      row.set(((n - 1) / N) * 100, `Reading the text of page ${n} of ${N}`);
      const page = await pdf.getPage(n);
      const vp1 = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
      const items = [];
      for (const it of tc.items) {
        if (!("str" in it) || !it.str.trim()) continue;
        const tr = it.transform;
        const [x, y] = vp1.convertToViewportPoint(tr[4], tr[5]);
        items.push({ str: it.str, x, y, w: it.width, size: Math.hypot(tr[2], tr[3]) || it.height || 10, mono: !!(tc.styles && tc.styles[it.fontName] && tc.styles[it.fontName].fontFamily === "monospace") });
      }
      page.cleanup();
      if (items.length) for (const t of neededOf(items, false, opts)) group.add(t);
      // translate every ~10 pages (or 120 sentences): steady progress on screen, still big enough batches to be fast
      if (n - from + 1 >= 10 || group.size >= 120) {
        await flush(n);
        from = n + 1;
      }
    }
    await flush(N);
  } catch (e) {
    if (String((e && e.message) || e) === "__cancelled__") throw e;
    /* the page-by-page way below still works */
  }
}

// lets the browser paint and answer clicks between heavy pages (not slowed down in a background tab)
const breathe = () =>
  self.scheduler && self.scheduler.yield
    ? self.scheduler.yield()
    : new Promise((r) => {
        const c = new MessageChannel();
        c.port1.onmessage = () => { c.port1.close(); r(); };
        c.port2.postMessage(0);
      });

async function translateFile(file, opts, row) {
  failCount.clear();
  // ask the browser never to throw away the downloaded models and the saved translations when space runs low
  try { navigator.storage && navigator.storage.persist && navigator.storage.persist().catch(() => {}); } catch (e) {}
  const lib = await loadPdfjs();
  const data = await file.arrayBuffer();
  const pdf = await lib.getDocument({
    data,
    cMapUrl: `${PDFJS_BASE}/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${PDFJS_BASE}/standard_fonts/`,
  }).promise;

  try {
    return await translatePdf(pdf, opts, row);
  } finally {
    await pdf.destroy().catch(() => {});
  }
}

async function translatePdf(pdf, opts, row) {
  await prefetchPdfText(pdf, opts, row);
  const pages = [];
  const blank = [];
  let failed = 0;
  // two pages are worked on at the same time (one waits for the picture reader while the other is being built); nothing is skipped, the order is kept
  const PHONE = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || "");
  const lanes = PHONE && currentEngine() !== "smart" ? 1 : 2; // a phone has little memory for two local readers
  let nextPage = 1, done = 0, stop = false;
  const show = (t) => row.set((done / pdf.numPages) * 100, `Finished ${done} of ${pdf.numPages} pages${t ? " - " + t : ""}`);
  stage = show;
  const lane = async () => {
    while (!stop && nextPage <= pdf.numPages) {
      const n = nextPage++;
      row.check();
      await breathe();
      const page = await pdf.getPage(n);
      const own = { ...opts }; // each page keeps its own notes about its pictures
      const r = await processPage(page, own, (d, total) => show(`page ${n}: translating ${d}/${total}`));
      if (own._ocrErr) opts._ocrErr = own._ocrErr;
      failed += r.failed;
      pages[n - 1] = r;
      if (!r.kept) blank.push(n);
      page.cleanup();
      done++;
      show();
    }
  };
  await Promise.all(Array.from({ length: lanes }, () => lane().catch((e) => { stop = true; throw e; })));
  blank.sort((x, y) => x - y);
  if (opts._ocrErr) row.ocrNote = "Could not read pictures with OCR (" + opts._ocrErr.slice(0, 120) + "). Connect to the internet once so it can download.";
  if (blank.length) row.note = "Pages with no text to translate: " + (blank.length > 8 ? blank.slice(0, 8).join(", ") + "…" : blank.join(", "));
  const eng = currentEngine() === "smart" ? "Engine: Smart (Gemini)" : "Engine: Local (for diagrams choose Smart and add a Gemini key)";
  row.note = row.note ? eng + " — " + row.note : eng;
  row.check();
  row.set(100, "Building the file...");
  return { bytes: buildPdf(pages), failed };
}


// paragraphs read from a picture -> regions {box_2d, text, translation, lines} (the format of the Smart engine)
async function parasToRegions(paras, W, H, opts, onTick) {
  const needed = new Set();
  for (const p of paras) for (const s of sentencesToTranslate(p.text)) needed.add(s);
  const dict = await translateSentences([...needed], opts.src, opts.tgt, onTick);
  const regions = [];
  let failed = 0;
  for (const p of paras) {
    if (/^\s*page\s*\d+\s*$/i.test(p.text)) continue;
    const ar = (opts.src === "en" && opts.tgt === "ar" && noticeAr(p.text)) || assembleTranslation(p.text, (s) => dict.get(s) || null);
    if (!ar) { failed++; continue; }
    regions.push({ box_2d: [(p.y0 / H) * 1000, (p.x0 / W) * 1000, (p.y1 / H) * 1000, (p.x1 / W) * 1000], text: p.text, translation: ar, lines: p.lines, under: !!noticeAr(p.text) });
  }
  return { regions, failed };
}

const ocrMemo = new Map(); // picture fingerprint -> what was read in it (positions relative to the picture)
// two 32-bit fingerprints of the pixels: different pictures never share both
function pixHash(d) {
  const u = new Uint32Array(d.buffer, d.byteOffset, d.length >> 2);
  let a = 2166136261 >>> 0, b = 5381 >>> 0;
  for (let i = 0; i < u.length; i++) {
    a = Math.imul(a ^ u[i], 16777619) >>> 0;
    b = (Math.imul(b, 33) + u[i]) >>> 0;
  }
  return a.toString(36) + "-" + b.toString(36);
}
// the writing that sits INSIDE pictures of a page (not in its text layer): Smart engine = one quick look of the AI, local = OCR lines
async function figureRegions(src, W, H, rects, opts, onTick) {
  const inText = (cx, cy) => rects.some((r) => cx >= r.x0 - 4 && cx <= r.x1 + 4 && cy >= r.y0 - 4 && cy <= r.y1 + 4);
  if (currentEngine() === "smart") {
    try {
      const regs = await smart.readAndTranslate(src, opts.src, opts.tgt);
      return regs.filter((r) => {
        const [y0, x0, y1, x1] = r.box_2d.map(Number);
        return !inText(((x0 + x1) / 2000) * W, ((y0 + y1) / 2000) * H);
      });
    } catch (e) {
      if (e && /cancel/i.test(e.message || "")) throw e; // anything else: the local reader below takes over
    }
  }
  // the picture itself is cut out and enlarged before reading: writing inside a slide figure is small (about 10 px), the reader needs about 30 px
  let found = [];
  const pics = opts._pics || [];
  if (pics.length) {
    // pictures are read side by side. A picture that is IDENTICAL (pixel by pixel) to one already read in this session (a logo or a frame
    // repeated on every page) is not read again: the same pixels always give the same answer.
    const sctx2 = src.getContext("2d", { willReadFrequently: true });
    const reads = await Promise.all(
      pics.map(async (r) => {
        const x0 = Math.max(0, Math.floor(r.x0 - 4)), y0 = Math.max(0, Math.floor(r.y0 - 4));
        const cw = Math.min(W, Math.ceil(r.x1 + 4)) - x0, ch = Math.min(H, Math.ceil(r.y1 + 4)) - y0;
        if (cw < 40 || ch < 40) return [];
        let key = null;
        try {
          key = `${opts.src}|${cw}x${ch}|${pixHash(sctx2.getImageData(x0, y0, cw, ch).data)}`;
        } catch (e) {}
        const hit = key && ocrMemo.get(key);
        if (hit) return hit.map((p) => ({ ...p, x0: x0 + p.x0, x1: x0 + p.x1, y0: y0 + p.y0, y1: y0 + p.y1 }));
        const k = Math.max(1, Math.min(3, 2200 / Math.max(cw, ch)));
        const cc = document.createElement("canvas");
        cc.width = Math.round(cw * k);
        cc.height = Math.round(ch * k);
        const cx = cc.getContext("2d");
        cx.fillStyle = "#fff";
        cx.fillRect(0, 0, cc.width, cc.height);
        cx.imageSmoothingQuality = "high";
        cx.drawImage(src, x0, y0, cw, ch, 0, 0, cc.width, cc.height);
        try {
          const local = (await ocrParas(cc, opts.src, 55, 4000, true)).map((p) => ({ ...p, x0: p.x0 / k, x1: p.x1 / k, y0: p.y0 / k, y1: p.y1 / k, lh: p.lh / k }));
          if (key) {
            ocrMemo.set(key, local);
            if (ocrMemo.size > 40) ocrMemo.delete(ocrMemo.keys().next().value);
          }
          return local.map((p) => ({ ...p, x0: x0 + p.x0, x1: x0 + p.x1, y0: y0 + p.y0, y1: y0 + p.y1 }));
        } finally {
          cc.width = cc.height = 0;
        }
      })
    );
    for (const a of reads) found.push(...a);
  } else found = await ocrParas(src, opts.src, 55, 2400, true);
  const paras = found.filter((p) => !inText((p.x0 + p.x1) / 2, (p.y0 + p.y1) / 2));
  if (!paras.length) return [];
  return (await parasToRegions(paras, W, H, opts, onTick)).regions;
}

// vertical zones (px) of the page that belong to drawings: the cuts of the page translation must stay out of them
function figureRanges(regs, H) {
  const zs = regs.map((r) => [(r.box_2d[0] / 1000) * H, (r.box_2d[2] / 1000) * H]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const z of zs) {
    const last = out[out.length - 1];
    if (last && z[0] <= last[1] + 0.05 * H) last[1] = Math.max(last[1], z[1]);
    else out.push([z[0], z[1]]);
  }
  return out.map(([a, b]) => [Math.max(0, a - 6), Math.min(H, b + 6)]);
}

// an image = one page, its text is read with OCR
// local engine, pictures: the translation is painted over each text block only; the picture is never cut or stretched
async function overlayImage(src, paras, W, H, opts, onTick) {
  const { regions, failed } = await parasToRegions(paras, W, H, opts, onTick);
  return { canvas: regions.length ? smart.paintBeside(src, regions, opts.tgt, FONT_STACK, { inPlace: !!opts.figReplace }) : src, failed };
}

async function translateImageSmart(file, opts, row) {
  row.set(5, "Loading the image...");
  const bmp = await loadBitmap(file);
  const bw = bmp.width || bmp.naturalWidth, bh = bmp.height || bmp.naturalHeight;
  const k = Math.min(1, 2400 / Math.max(bw, bh)); // keeps the original resolution (no shrinking to 800px)
  let cv = document.createElement("canvas");
  cv.width = Math.max(1, Math.round(bw * k));
  cv.height = Math.max(1, Math.round(bh * k));
  const cx = cv.getContext("2d", { willReadFrequently: true });
  cx.fillStyle = "#ffffff";
  cx.fillRect(0, 0, cv.width, cv.height);
  cx.drawImage(bmp, 0, 0, cv.width, cv.height);
  if (bmp.close) bmp.close();
  row.set(20, "The AI is reading and translating the image...");
  const regions = await smart.readAndTranslate(cv, opts.src, opts.tgt);
  if (!regions.length) throw new Error("No text was found in the image. Check that the file language is right.");
  row.check();
  row.set(85, "Writing the translation next to the original text...");
  cv = opts.figReplace ? smart.paintBeside(cv, regions, opts.tgt, FONT_STACK, { inPlace: true }) : smart.openUnder(cv, regions, opts.tgt, FONT_STACK);
  const n = file.name.toLowerCase();
  let mime = "image/png", ext = "png";
  if (/\.jpe?g$/.test(n) || file.type === "image/jpeg") [mime, ext] = ["image/jpeg", /\.jpeg$/.test(n) ? "jpeg" : "jpg"];
  else if (/\.webp$/.test(n) || file.type === "image/webp") [mime, ext] = ["image/webp", "webp"];
  const blob = await new Promise((res) => cv.toBlob(res, mime, 0.95));
  cv.width = cv.height = 0;
  if (!blob) throw new Error("Could not save the image (it is too large). Try a lower quality.");
  return { bytes: new Uint8Array(await blob.arrayBuffer()), failed: 0, mime, ext };
}

async function translateImage(file, opts, row) {
  row.note = "Engine: " + (currentEngine() === "smart" ? "Smart (Gemini)" : "Local");
  if (currentEngine() === "smart") {
    try {
      return await translateImageSmart(file, opts, row);
    } catch (e) {
      if (e && /cancel/i.test(e.message || "")) throw e;
      toast("Smart mode could not read this image (" + (((e && e.message) || "") + "").slice(0, 80) + "). Trying normal reading.");
    }
  }
  row.set(5, "Loading the image...");
  const bmp = await loadBitmap(file);
  const S = opts.scale;
  const W = Math.round(800 * S);
  const H = Math.max(1, Math.round(((bmp.height || bmp.naturalHeight) * W) / (bmp.width || bmp.naturalWidth)));
  const src = document.createElement("canvas");
  src.width = W;
  src.height = H;
  const sctx = src.getContext("2d", { willReadFrequently: true });
  sctx.fillStyle = "#ffffff";
  sctx.fillRect(0, 0, W, H);
  sctx.drawImage(bmp, 0, 0, W, H);
  if (bmp.close) bmp.close();
  row.set(15, "Reading the text in the image (OCR)...");
  const items = await ocrParas(src, opts.src, 60);
  if (!items.length) throw new Error("No text could be read in the image. Check the file language and that the image is clear.");
  const r = await overlayImage(src, items, W, H, opts, (d, t) => row.set(30 + (d / t) * 65, `translating ${d}/${t}`));
  row.check();
  row.set(100, "Saving the image...");
  // the result is saved in the same kind of image that came in (jpg -> jpg, png -> png, webp -> webp)
  const n = file.name.toLowerCase();
  let mime = "image/png";
  let ext = "png";
  if (/\.jpe?g$/.test(n) || file.type === "image/jpeg") [mime, ext] = ["image/jpeg", /\.jpeg$/.test(n) ? "jpeg" : "jpg"];
  else if (/\.webp$/.test(n) || file.type === "image/webp") [mime, ext] = ["image/webp", "webp"];
  const blob = await new Promise((res) => r.canvas.toBlob(res, mime, 0.92));
  r.canvas.width = r.canvas.height = 0;
  if (!blob) throw new Error("Could not save the image (it is too large). Try a lower quality.");
  return { bytes: new Uint8Array(await blob.arrayBuffer()), failed: r.failed, mime, ext };
}

// ------------------------------------------------------------------ text-like files (txt, docx, html ...)

let mammothLoad = null;
function loadMammoth() {
  if (window.mammoth) return Promise.resolve(window.mammoth);
  if (!mammothLoad) {
    mammothLoad = new Promise((res, rej) => {
      const sc = document.createElement("script");
      sc.src = "https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js";
      sc.onload = () => res(window.mammoth);
      sc.onerror = () => {
        mammothLoad = null;
        rej(new Error("Could not load the Word reader. Connect to the internet once and try again."));
      };
      document.head.appendChild(sc);
    });
  }
  return mammothLoad;
}

function htmlToText(html) {
  const t = document.createElement("textarea");
  const txt = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|blockquote)>|<br\s*\/?>/gi, "\n\n")
    .replace(/<[^>]+>/g, " ");
  t.innerHTML = txt;
  return t.value;
}

async function readTextFile(file) {
  const name = file.name.toLowerCase();
  if (name.endsWith(".docx")) {
    const m = await loadMammoth();
    return (await m.extractRawText({ arrayBuffer: await file.arrayBuffer() })).value;
  }
  let text = await file.text();
  if (/\.html?$/.test(name) || file.type === "text/html") text = htmlToText(text);
  else if (name.endsWith(".srt")) text = text.replace(/^\d+\s*$/gm, "").replace(/^\d\d:\d\d:\d\d[,.]\d+ --> .*$/gm, "");
  // a file that is not really text (binary) is refused
  const bad = (text.slice(0, 2000).match(/[\u0000-\u0008\u000E-\u001F\uFFFD]/g) || []).length;
  if (bad > 20) throw new Error("This file type is not supported. Supported: PDF, images, Word (docx) and text files (txt, html, srt, csv...).");
  return text;
}

async function translateDoc(file, opts, row) {
  row.set(3, "Reading the file...");
  const raw = await readTextFile(file);
  const paras = raw
    .replace(/\r/g, "")
    .split(/\n\s*\n+/)
    .map((p) => p.replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim())
    .filter((p) => /\p{L}/u.test(p));
  if (!paras.length) throw new Error("There is no text in this file.");

  const needed = new Set();
  for (const p of paras) for (const s of sentencesToTranslate(p)) needed.add(s);
  const dict = await translateSentences([...needed], opts.src, opts.tgt, (d, t) => row.set(5 + (d / t) * 70, `translating ${d}/${t}`));

  const pairs = paras.map((p) => ({ src: p, tr: assembleTranslation(p, (x) => dict.get(x) || null) }));
  const failed = pairs.filter((x) => !x.tr).length;
  const n = file.name.toLowerCase();
  row.check();
  row.set(95, "Building the file...");
  if (n.endsWith(".docx")) {
    return { bytes: buildDocx(pairs, isRtl(opts.src), isRtl(opts.tgt)), failed, ext: "docx", mime: DOCX_MIME };
  }
  // text files: the original paragraph, then its translation
  const txt = pairs.map((x) => x.src + (x.tr ? "\n" + x.tr : "")).join("\n\n") + "\n";
  const ext = n.endsWith(".md") ? "md" : "txt";
  return { bytes: new TextEncoder().encode(txt), failed, ext, mime: "text/plain;charset=utf-8" };
}

// ---- a minimal .docx writer (a zip with no compression): original paragraph in grey, translation in blue
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const CRC_T = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();
function crc32(b) {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_T[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function zipStore(files) {
  const enc = new TextEncoder();
  const u16 = (v) => [v & 255, (v >> 8) & 255];
  const u32 = (v) => [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];
  const parts = [];
  const central = [];
  let off = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const head = new Uint8Array([0x50, 0x4b, 3, 4, ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc), ...u32(f.data.length), ...u32(f.data.length), ...u16(name.length), ...u16(0)]);
    central.push(new Uint8Array([0x50, 0x4b, 1, 2, ...u16(20), ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc), ...u32(f.data.length), ...u32(f.data.length), ...u16(name.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(off), ...name]));
    parts.push(head, name, f.data);
    off += head.length + name.length + f.data.length;
  }
  const cdSize = central.reduce((a, c) => a + c.length, 0);
  const end = new Uint8Array([0x50, 0x4b, 5, 6, ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length), ...u32(cdSize), ...u32(off), ...u16(0)]);
  const all = [...parts, ...central, end];
  const out = new Uint8Array(all.reduce((a, c) => a + c.length, 0));
  let p = 0;
  for (const c of all) {
    out.set(c, p);
    p += c.length;
  }
  return out;
}
function buildDocx(pairs, srcRtl, tgtRtl) {
  const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const para = (text, rtl, color, sz, after) =>
    `<w:p><w:pPr>${rtl ? "<w:bidi/>" : ""}<w:spacing w:after="${after}"/></w:pPr><w:r><w:rPr><w:color w:val="${color}"/><w:sz w:val="${sz}"/>${rtl ? "<w:rtl/>" : ""}</w:rPr><w:t xml:space="preserve">${esc(text)}</w:t></w:r></w:p>`;
  let body = "";
  for (const x of pairs) {
    body += para(x.src, srcRtl, "555555", 22, x.tr ? 40 : 200);
    if (x.tr) body += para(x.tr, tgtRtl, "1F4E79", 24, 200);
  }
  const enc = new TextEncoder();
  const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  return zipStore([
    { name: "[Content_Types].xml", data: enc.encode(X + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>') },
    { name: "_rels/.rels", data: enc.encode(X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>') },
    { name: "word/document.xml", data: enc.encode(X + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' + body + "</w:body></w:document>") },
  ]);
}

// picks the right reader for the file
async function translateAny(file, opts, row) {
  if (opts.src === "auto") {
    row.set(2, "Detecting the language...");
    const src = await detectFileLang(file);
    opts = { ...opts, src, tgt: opts.tgt === src ? (src === "ar" ? "en" : "ar") : opts.tgt };
  }
  const n = file.name.toLowerCase();
  if (file.type === "application/pdf" || n.endsWith(".pdf")) return translateFile(file, opts, row);
  if ((file.type || "").startsWith("image/") || /\.(png|jpe?g|webp|bmp|gif|avif)$/.test(n)) return translateImage(file, opts, row);
  return translateDoc(file, opts, row);
}

// ------------------------------------------------------------------ UI
function makeRow(name) {
  const card = document.createElement("div");
  card.className = "card trjob";
  const n = document.createElement("div");
  n.className = "name";
  n.textContent = name;
  const bar = document.createElement("div");
  bar.className = "bar";
  const fill = document.createElement("i");
  bar.appendChild(fill);
  const st = document.createElement("div");
  st.className = "st";
  st.textContent = "Waiting...";
  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn sm cx";
  cancelBtn.textContent = "Cancel";
  const delBtn = document.createElement("button");
  delBtn.className = "btn sm del";
  delBtn.textContent = "Remove from list";
  const showDel = () => {
    if (!delBtn.isConnected) card.appendChild(delBtn);
  };
  card.append(n, bar, st, cancelBtn);
  // long lists: cards that are off screen are not drawn until scrolled to
  if (rows.size > 40) {
    card.style.contentVisibility = "auto";
    card.style.containIntrinsicSize = "auto 140px";
  }
  $("jobs").prepend(card);
  const row = {
    card,
    cancelled: false,
    finished: false,
    cancel() {
      if (row.finished) return;
      row.cancelled = true;
      row.finished = true;
      cancelBtn.remove();
      st.textContent = "Translation cancelled";
      st.className = "st err";
      showDel();
      refreshBulk();
    },
    // removes the card (and the file from the ZIP list); a job that is still running is cancelled first
    remove() {
      row.cancel();
      row.cancelled = true;
      const i = results.indexOf(row.result);
      if (i >= 0) results.splice(i, 1);
      const link = card.querySelector("a[download]");
      if (link) URL.revokeObjectURL(link.href);
      card.remove();
      active.delete(row);
      rows.delete(row);
      refreshBulk();
    },
    check() {
      if (row.cancelled) throw new Error("__cancelled__");
    },
    set(pct, text) {
      if (row.cancelled) return;
      const w = Math.max(0, Math.min(100, pct)) + "%";
      if (fill.style.width !== w) fill.style.width = w;
      if (st.textContent !== text) st.textContent = text;
      if (st.className !== "st") st.className = "st";
    },
    fail(text) {
      row.finished = true;
      cancelBtn.remove();
      st.textContent = text;
      st.className = "st err";
      showDel();
      refreshBulk();
    },
    done(blob, outName, failed) {
      row.finished = true;
      cancelBtn.remove();
      row.result = { name: outName, blob };
      results.push(row.result);
      refreshBulk();
      fill.style.width = "100%";
      st.textContent = "Translated [v229 · " + currentEngine() + "]" + (failed ? ` (${failed} paragraph${failed > 1 ? "s" : ""} could not be translated)` : "") + (row.note ? " — " + row.note : "") + (row.ocrNote ? " — " + row.ocrNote : "");
      const a = document.createElement("a");
      a.className = "btn primary";
      a.href = URL.createObjectURL(blob);
      a.download = outName;
      a.textContent = "Download translated file";
      card.appendChild(a);
      if (/\.(pdf|png|jpe?g|webp|txt)$/i.test(outName)) {
        const v = document.createElement("button");
        v.className = "btn";
        v.textContent = "\u{1F441} Show";
        v.onclick = () => showResult(blob, outName).catch((e) => toast("Could not show the file: " + e.message));
        card.appendChild(v);
      }
      const file = new File([blob], outName, { type: blob.type });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        const b = document.createElement("button");
        b.className = "btn";
        b.textContent = "Share";
        b.onclick = () => navigator.share({ files: [file] }).catch(() => {});
        card.appendChild(b);
      }
      showDel();
    },
  };
  cancelBtn.onclick = () => row.cancel();
  delBtn.onclick = () => row.remove();
  active.add(row);
  rows.add(row);
  return row;
}

// full-screen preview of a finished file (picture, PDF pages or text)
async function showResult(blob, name) {
  const box = document.createElement("div");
  box.style.cssText = "position:fixed;inset:0;z-index:99999;background:rgba(10,14,25,.92);overflow:auto;padding:56px 12px 24px;text-align:center";
  const x = document.createElement("button");
  x.className = "btn";
  x.textContent = "\u2715 Close";
  x.style.cssText = "position:fixed;top:10px;right:12px;z-index:1";
  box.appendChild(x);
  const urls = [];
  let pdf = null;
  const close = () => {
    box.remove();
    urls.forEach((u) => URL.revokeObjectURL(u));
    if (pdf) pdf.destroy();
    document.removeEventListener("keydown", esc);
  };
  const esc = (e) => e.key === "Escape" && close();
  x.onclick = close;
  document.addEventListener("keydown", esc);
  document.body.appendChild(box);
  const fit = "display:block;margin:0 auto 12px;max-width:100%;height:auto;background:#fff";
  if (/\.pdf$/i.test(name)) {
    const lib = await loadPdfjs();
    pdf = await lib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
    for (let i = 1; i <= pdf.numPages && box.isConnected; i++) {
      const page = await pdf.getPage(i);
      const viewport = page.getViewport({ scale: Math.min(3, 1.5 * (window.devicePixelRatio || 1)) });
      const c = document.createElement("canvas");
      c.width = viewport.width;
      c.height = viewport.height;
      c.style.cssText = fit;
      box.appendChild(c);
      await page.render({ canvasContext: c.getContext("2d"), viewport }).promise;
    }
  } else if (/\.txt$/i.test(name)) {
    const p = document.createElement("pre");
    p.textContent = await blob.text();
    p.dir = "auto";
    p.style.cssText = "white-space:pre-wrap;text-align:start;background:#fff;color:#111;padding:16px;border-radius:10px";
    box.appendChild(p);
  } else {
    const img = document.createElement("img");
    urls.push(URL.createObjectURL(blob));
    img.src = urls[0];
    img.style.cssText = fit;
    box.appendChild(img);
  }
}

// ---- queue helpers: cancel everything / download everything in one ZIP
const results = []; // finished files {name, blob}
const active = new Set(); // rows that are waiting or running
const rows = new Set(); // every card on the page
// with hundreds of files the list is redrawn once per burst of changes, not once per file
let bulkTimer = 0;
function refreshBulk() {
  if (!bulkTimer) bulkTimer = setTimeout(drawBulk, 100);
}
function drawBulk() {
  bulkTimer = 0;
  for (const r of [...active]) if (r.finished) active.delete(r);
  const box = $("bulk");
  if (!box) return;
  box.hidden = !rows.size;
  $("dlall").hidden = results.length < 1;
  $("delall").hidden = ![...rows].some((r) => r.finished);
  $("dlall").textContent = `Download all translated files as one ZIP (${results.length})`;
  $("cancelall").hidden = !active.size;
}
// a ZIP made of references to the finished files: only one file at a time is read into memory (to get its checksum)
async function zipParts(list) {
  const LIMIT = 2 ** 31; // a new ZIP part after about 2 GB (the plain ZIP format stops at 4 GB)
  const enc = new TextEncoder();
  const used = new Set();
  const zips = [];
  let body = [], dir = [], offset = 0, count = 0, dirSize = 0;
  const record = (size, fill) => {
    const u = new Uint8Array(size);
    fill(new DataView(u.buffer), u);
    return u;
  };
  const close = () => {
    if (!count) return;
    const end = record(22, (v) => {
      v.setUint32(0, 0x06054b50, true);
      v.setUint16(8, count, true);
      v.setUint16(10, count, true);
      v.setUint32(12, dirSize, true);
      v.setUint32(16, offset, true);
    });
    zips.push(new Blob([...body, ...dir, end], { type: "application/zip" }));
    body = []; dir = []; offset = count = dirSize = 0;
  };
  for (const r of list) {
    // two files with the same name must not overwrite each other when unpacked
    let name = r.name;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = r.name.replace(/(\.[^.]*)?$/, (ext) => ` (${i})${ext}`);
    used.add(name.toLowerCase());
    const nm = enc.encode(name);
    const crc = crc32(new Uint8Array(await r.blob.arrayBuffer())) >>> 0;
    const size = r.blob.size;
    if (count && (offset + size > LIMIT || count >= 65000)) close();
    const common = (v, at) => {
      v.setUint16(at, 20, true);
      v.setUint16(at + 2, 0x0800, true); // UTF-8 names (Arabic)
      v.setUint16(at + 8, 0x21, true); // date: 1980-01-01
      v.setUint32(at + 10, crc, true);
      v.setUint32(at + 14, size, true);
      v.setUint32(at + 18, size, true);
      v.setUint16(at + 22, nm.length, true);
    };
    const head = record(30 + nm.length, (v, u) => {
      v.setUint32(0, 0x04034b50, true);
      common(v, 4);
      u.set(nm, 30);
    });
    const entry = record(46 + nm.length, (v, u) => {
      v.setUint32(0, 0x02014b50, true);
      v.setUint16(4, 20, true);
      common(v, 6);
      v.setUint32(42, offset, true);
      u.set(nm, 46);
    });
    body.push(head, r.blob);
    dir.push(entry);
    offset += head.length + size;
    dirSize += entry.length;
    count++;
  }
  close();
  return zips;
}
async function downloadAll() {
  if (!results.length) return;
  const btn = $("dlall");
  btn.disabled = true;
  try {
    const zips = await zipParts(results.slice());
    for (let i = 0; i < zips.length; i++) {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(zips[i]);
      a.download = zips.length > 1 ? `translated-files-${i + 1}.zip` : "translated-files.zip";
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        a.remove();
        URL.revokeObjectURL(a.href);
      }, 60000);
      if (i < zips.length - 1) await new Promise((r) => setTimeout(r, 1000));
    }
  } catch (e) {
    toast("Could not build the ZIP file: " + ((e && e.message) || e));
  }
  btn.disabled = false;
}

let chain = Promise.resolve();

function startTranslation() {
  const files = Array.from($("files").files);
  if (!files.length) {
    toast("Choose a file first");
    return;
  }
  const opts = {
    mode: $("mode").value,
    figReplace: ($("figmode") || {}).value === "replace", // pictures: false = translation UNDER the original word (default), true = replaces it
    arScale: parseFloat($("size").value),
    scale: parseFloat($("quality").value),
    quality: 0.9,
    src: $("fsrc").value,
    tgt: $("ftgt").value,
  };
  if (opts.src === opts.tgt) {
    toast("Choose two different languages");
    return;
  }
  $("files").value = "";
  for (const file of files) {
    const row = makeRow(file.name);
    chain = chain.then(async () => {
      if (row.cancelled) return;
      await breathe();
      try {
        row.set(0, "Starting...");
        const { bytes, failed, mime = "application/pdf", ext = "pdf" } = await translateAny(file, opts, row);
        row.check();
        const outName = file.name.replace(/\.[^.]+$/, "") + ` ${opts.tgt}.${ext}`;
        row.done(new Blob([bytes], { type: mime }), outName, failed);
      } catch (e) {
        const msg = String((e && e.message) || e);
        if (msg === "__cancelled__") return;
        row.fail("Something went wrong: " + (/failed to fetch|networkerror|load failed/i.test(msg) ? "a component could not be downloaded (PDF reader or translation model). Check your connection and try again; if you use a VPN or a network that blocks sites, try another network. (" + msg + ")" : msg));
      }
    });
  }
}

const PACK_KEY = pk("packs");
const readPacks = () => {
  try {
    return new Set(JSON.parse(localStorage.getItem(PACK_KEY) || "[]"));
  } catch (e) {
    return new Set();
  }
};

function renderPacks() {
  const have = readPacks();
  const box = $("packs");
  const checked = new Set([...box.querySelectorAll("input:checked")].map((i) => i.value));
  box.textContent = "";
  for (const code of Object.keys(LANGS).filter((c) => c !== "en")) {
    const l = document.createElement("label");
    l.className = "pack";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = code;
    cb.checked = checked.has(code) || (!have.size && code === "ar");
    l.append(cb, document.createTextNode(LANGS[code].name + (have.has(code) ? " ✓" : "")));
    box.appendChild(l);
  }
  setStatus(have.size ? "Ready offline: " + [...have].map((c) => LANGS[c].name).join(", ") + " ✓" : "Pick language packs and tap Download (needs internet)", have.size ? "ok" : "warn");
}

const BEST_KEY = pk("bestready");
const OCR_KEY = pk("ocrready");
const flag = (k) => {
  try {
    return localStorage.getItem(k) === "1";
  } catch (e) {
    return false;
  }
};
const setFlag = (k) => {
  try {
    localStorage.setItem(k, "1");
  } catch (e) {}
};

function updateDlTotal() {
  const el = $("dltotal");
  if (!el) return;
  const langs = [...$("packs").querySelectorAll("input:checked")].length;
  const mb = langs * 300 + ($("dlsuper").checked ? 380 : 0) + ($("dlocr").checked ? 60 : 0) + ($("dlbest").checked ? 1000 : 0);
  el.textContent = mb ? "Selected: about " + (mb >= 1000 ? (mb / 1000).toFixed(1) + " GB" : mb + " MB") : "Nothing selected";
}

async function refreshDl() {
  if (!$("bsuper")) return;
  const set = (id, ok) => {
    $(id).textContent = ok ? "Downloaded ✓" : "";
    $(id).className = "dlbadge" + (ok ? " ok" : "");
  };
  set("bsuper", await superReady());
  set("bocr", flag(OCR_KEY));
  set("bbest", flag(BEST_KEY));
  updateDlTotal();
}

async function prepareOffline() {
  const btn = $("prepare");
  const chosen = [...$("packs").querySelectorAll("input:checked")].map((i) => i.value);
  const wantSuper = $("dlsuper").checked;
  const wantOcr = $("dlocr").checked;
  const wantBest = $("dlbest").checked;
  if (!chosen.length && !wantSuper && !wantOcr && !wantBest) return toast("Choose what to download");
  btn.disabled = true;
  const failed = [];
  const why = (e) => ((e && e.message) || String(e)).slice(0, 160);
  try {
    await loadPdfjs().catch((e) => failed.push("PDF reader: " + why(e)));
    const have = readPacks();
    for (const code of chosen) {
      let ok = true;
      for (const pair of [[code, "en"], ["en", code]]) {
        fileProgress.clear();
        setStatus(`Downloading the ${LANGS[code].name} language pack...`, "busy");
        try {
          await callWorker({ type: "init", pair });
        } catch (e) {
          ok = false;
          failed.push(why(e));
        }
      }
      if (ok) {
        have.add(code);
        localStorage.setItem(PACK_KEY, JSON.stringify([...have]));
      }
    }
    if (wantBest) {
      fileProgress.clear();
      setStatus("Downloading the high-accuracy model (large, keep this page open)...", "busy");
      try {
        await callWorker({ type: "init", engine: "best" });
        setFlag(BEST_KEY);
      } catch (e) {
        failed.push("High accuracy: " + why(e));
      }
    }
    if (wantSuper && !(await superReady())) {
      setStatus("Downloading the voices (about 380 MB)...", "busy");
      try {
        await superCall({ type: "warm", voice: "F1", lang: "en" }, (ev) => {
          if (ev.type === "progress") setStatus(`Downloading the voices (${ev.n}/${ev.of}): ${Math.round((ev.loaded / ev.total) * 100)}%`, "busy");
        });
      } catch (e) {
        failed.push("Voices: " + why(e));
      }
    }
    if (wantOcr) {
      let ok = true;
      for (const code of Object.keys(LANGS)) {
        setStatus(`Downloading the image reader: ${LANGS[code].name}...`, "busy");
        try {
          await ocrWorker(code);
        } catch (e) {
          ok = false;
          failed.push("OCR " + LANGS[code].name + ": " + why(e));
        }
      }
      try {
        await ocrStop();
      } catch (e) {}
      if (ok) setFlag(OCR_KEY);
    }
    if (wantSuper || chosen.length) await loadMammoth().catch(() => {});
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
    renderPacks();
    refreshVoiceSelects();
    await refreshDl();
    keepData();
    if (failed.length) setStatus("Could not download: " + failed.join(" | "), "err");
    else if (!readPacks().size) setStatus("Downloads finished ✓", "ok");
  } catch (e) {
    setStatus("Download failed: " + why(e), "err");
  } finally {
    btn.disabled = false;
  }
}

// which of the app languages is this text? Arabic by its letters, the others by their commonest words
function detectLang(text) {
  const t = String(text || "").toLowerCase();
  if ((t.match(/[\u0600-\u06FF]/g) || []).length > (t.match(/[a-z\u00C0-\u024F]/g) || []).length) return "ar";
  const common = {
    en: "the and of to is are with for this that",
    es: "el los las y que es para por una del",
    it: "il gli che per della sono con nel di è",
    fr: "le les et des est pour une dans que du",
    de: "der die das und ist mit für ein nicht von",
  };
  const words = t.split(/[^\p{L}]+/u);
  let best = "en", top = 0;
  for (const [code, list] of Object.entries(common)) {
    const set = new Set(list.split(" "));
    const n = words.filter((w) => set.has(w)).length;
    if (LANGS[code] && n > top) [best, top] = [code, n];
  }
  return best;
}
const langOf = (id) => ($(id).value === "auto" ? detectLang($("tin").value) : $(id).value);

async function detectFileLang(file) {
  const n = file.name.toLowerCase();
  try {
    if (n.endsWith(".pdf")) {
      const pdf = await (await loadPdfjs()).getDocument({ data: await file.arrayBuffer() }).promise;
      let text = "";
      for (let i = 1; i <= Math.min(5, pdf.numPages); i++) text += " " + (await (await pdf.getPage(i)).getTextContent()).items.map((x) => x.str || "").join(" ");
      await pdf.destroy();
      return detectLang(text);
    }
    if (/\.(txt|md|csv|srt|vtt|html?)$/.test(n)) return detectLang((await file.text()).slice(0, 5000));
    if (/\.(png|jpe?g|webp|bmp)$/.test(n)) {
      const first = (await ocrRun("en", "3", (w) => w.recognize(file))).data;
      if (first.confidence >= 55) return detectLang(first.text);
      return (await ocrRun("ar", "3", (w) => w.recognize(file))).data.confidence > first.confidence ? "ar" : "en";
    }
  } catch (e) {}
  return "en"; // scanned PDFs and other files: choose the language by hand if it is not English
}

function fillLangs(id, def) {
  const sel = $(id);
  if (sel.options.length) return; // the screen is set up from two places: fill each list only once
  if (id === "tsrc" || id === "fsrc") {
    sel.add(new Option("Auto (detect language)", "auto"));
    def = "auto";
  }
  for (const [code, l] of Object.entries(LANGS)) sel.add(new Option(langLabel(code), code));
  sel.value = def;
}

async function translateText(text, src, tgt, onTick) {
  const lines = text.split("\n").map((l) => sentencesOf(l));
  const need = new Set();
  for (const ss of lines) for (const s of ss) if (/\p{L}/u.test(s)) need.add(s);
  const dict = await translateSentences([...need], src, tgt, onTick);
  let got = 0;
  const out = lines
    .map((ss) =>
      ss
        .map((s) => {
          const r = dict.get(s);
          if (r) got++;
          return r || s;
        })
        .join(" ")
    )
    .join("\n");
  return got ? out : null;
}


const TTS_LANG = { ar: "ar-SA", en: "en-US", es: "es-ES", it: "it-IT", fr: "fr-FR", de: "de-DE" };

function getVoices() {
  return new Promise((res) => {
    const s = window.speechSynthesis;
    const v = s.getVoices();
    if (v.length) return res(v);
    const done = () => res(s.getVoices());
    s.addEventListener("voiceschanged", done, { once: true });
    setTimeout(done, 1200);
  });
}

// speaks with the voices installed on the device (works offline when the voice is a local one)
async function speak(text, code, uri) {
  const s = window.speechSynthesis;
  if (!s || !window.SpeechSynthesisUtterance) return toast("This browser does not support speech");
  text = (text || "").trim();
  if (!text) return;
  s.cancel();
  const voices = await getVoices();
  const mine = voices.filter((v) => v.lang.toLowerCase().replace("_", "-").startsWith(code));
  const offline = !navigator.onLine;
  const pool = offline ? mine.filter((v) => v.localService) : mine;
  const voice = (uri && voices.find((v) => v.voiceURI === uri)) || pool.find((v) => v.localService) || pool[0];
  if (!voice) {
    return toast(
      offline
        ? `No ${LANGS[code].name} voice is installed on this device for offline speech. Add one in the device voice settings.`
        : `No ${LANGS[code].name} voice on this device. Add one in the device voice settings.`
    );
  }
  const parts = sentencesOf(text.replace(/\s+/g, " ")).filter((x) => /\p{L}/u.test(x));
  for (const part of parts.length ? parts : [text]) {
    const u = new SpeechSynthesisUtterance(part);
    u.voice = voice;
    u.lang = voice.lang;
    u.rate = { slow: 0.75, normal: 0.95, fast: 1.2 }[ttsRate()];
    s.speak(u);
  }
}

// ---- Piper voices (men / women). [id, label, approx size in MB]
const PIPER = {
  ar: [["ar_JO-kareem-medium", "Male · Kareem", 60], ["ar_JO-kareem-low", "Male · Kareem (light)", 60]],
  en: [
    ["en_US-hfc_female-medium", "Female · HFC", 60], ["en_US-amy-medium", "Female · Amy", 60], ["en_US-kristin-medium", "Female · Kristin", 60],
    ["en_GB-alba-medium", "Female · Alba (British)", 60], ["en_US-hfc_male-medium", "Male · HFC", 60], ["en_US-ryan-medium", "Male · Ryan", 60],
    ["en_US-joe-medium", "Male · Joe", 60], ["en_GB-alan-medium", "Male · Alan (British)", 60],
  ],
  de: [
    ["de_DE-kerstin-low", "Female · Kerstin", 60], ["de_DE-ramona-low", "Female · Ramona", 60], ["de_DE-eva_k-x_low", "Female · Eva (light)", 20],
    ["de_DE-thorsten-medium", "Male · Thorsten", 60], ["de_DE-thorsten-high", "Male · Thorsten (high quality)", 110], ["de_DE-karlsson-low", "Male · Karlsson", 60],
  ],
  es: [
    ["es_ES-davefx-medium", "Male · Davefx", 60], ["es_ES-carlfm-x_low", "Male · Carlfm (light)", 20], ["es_MX-ald-medium", "Male · Ald (Mexican)", 60],
    ["es_MX-claude-high", "Claude (Mexican, high quality)", 110],
  ],
  fr: [
    ["fr_FR-siwis-medium", "Female · Siwis", 60], ["fr_FR-siwis-low", "Female · Siwis (light)", 60], ["fr_FR-tom-medium", "Male · Tom", 60],
    ["fr_FR-gilles-low", "Male · Gilles", 60],
  ],
  it: [["it_IT-paola-medium", "Female · Paola", 60], ["it_IT-riccardo-x_low", "Male · Riccardo (light)", 20]],
};

async function storedVoices() {
  const out = new Set();
  try {
    const c = await caches.open("hub-tr-voices");
    for (const req of await c.keys()) if (req.url.endsWith(".onnx")) out.add(decodeURIComponent(req.url.split("/").pop().replace(".onnx", "")));
  } catch (e) {}
  return out;
}

// ---- voices added by the user from an external source (.onnx + .onnx.json, e.g. from the Piper library)
const CUSTOM_HOST = "https://custom.voice.local/";
const safeName = (n) => n.replace(/[^A-Za-z0-9_.-]+/g, "_");

async function importVoices() {
  const files = [...$("cvfiles").files];
  if (!files.length) return toast("Choose the two voice files: .onnx and .onnx.json");
  const groups = new Map();
  for (const f of files) {
    let base, kind;
    if (/\.onnx\.json$/i.test(f.name)) [base, kind] = [f.name.replace(/\.onnx\.json$/i, ""), "json"];
    else if (/\.onnx$/i.test(f.name)) [base, kind] = [f.name.replace(/\.onnx$/i, ""), "onnx"];
    else continue;
    if (!groups.has(base)) groups.set(base, {});
    groups.get(base)[kind] = f;
  }
  if (!groups.size) return toast("The files must be .onnx and .onnx.json");
  const btn = $("cvadd");
  btn.disabled = true;
  const bad = [];
  let added = 0;
  try {
    const cache = await caches.open("hub-tr-voices");
    for (const [base, g] of groups) {
      if (!g.onnx || !g.json) {
        bad.push(base + ": missing the " + (g.onnx ? ".onnx.json" : ".onnx") + " file");
        continue;
      }
      const jsonText = await g.json.text();
      let cfg;
      try {
        cfg = JSON.parse(jsonText);
        if (!cfg.audio || !cfg.espeak || !cfg.phoneme_id_map) throw 0;
      } catch (e) {
        bad.push(base + ": this .json is not a Piper voice file");
        continue;
      }
      const lang = String((cfg.language && cfg.language.family) || cfg.espeak.voice || base).split(/[-_]/)[0].toLowerCase();
      if (!LANGS[lang]) {
        bad.push(base + ": its language (" + lang + ") is not one of the six");
        continue;
      }
      const id = "custom~" + lang + "~" + safeName(base);
      await cache.put(new Request(CUSTOM_HOST + id + ".onnx.json"), new Response(jsonText));
      await cache.put(new Request(CUSTOM_HOST + id + ".onnx"), new Response(g.onnx));
      added++;
    }
  } catch (e) {
    bad.push("Could not store: " + ((e && e.message) || e));
  }
  btn.disabled = false;
  $("cvfiles").value = "";
  refreshVoiceSelects();
  renderCustom();
  const t = $("cvstat");
  if (added) toast(`Added ${added} voice${added > 1 ? "s" : ""} ✓ pick it from the voice list`);
  t.className = bad.length ? "st err" : "st";
  t.textContent = bad.join(" | ");
}

async function renderCustom() {
  const box = $("cvlist");
  if (!box) return;
  box.textContent = "";
  const mine = [...(await storedVoices())].filter((v) => v.startsWith("custom~"));
  for (const id of mine) {
    const [, lang, ...rest] = id.split("~");
    const row = document.createElement("div");
    row.className = "row";
    const span = document.createElement("span");
    span.style.flex = "1";
    span.textContent = (LANGS[lang] ? LANGS[lang].name : lang) + " - " + rest.join("~");
    const del = document.createElement("button");
    del.className = "alt sq";
    del.style.margin = "4px 0";
    del.textContent = "🗑";
    del.setAttribute("aria-label", "Delete voice");
    del.onclick = async () => {
      const c = await caches.open("hub-tr-voices");
      await c.delete(CUSTOM_HOST + id + ".onnx");
      await c.delete(CUSTOM_HOST + id + ".onnx.json");
      if (voicePick(lang) === "piper:" + id) setVoicePick(lang, "");
      renderCustom();
      refreshVoiceSelects();
    };
    row.append(span, del);
    box.appendChild(row);
  }
}

let ttsWorker = null;
let ttsReq = 0;
const ttsPending = new Map();
function getTts() {
  if (ttsWorker) return ttsWorker;
  ttsWorker = new Worker(new URL("./tts-worker.js", import.meta.url));
  ttsWorker.onmessage = (e) => {
    const m = e.data;
    const p = ttsPending.get(m.id);
    if (!p) return;
    if (m.type === "progress" || m.type === "chunk") return p.onEvent && p.onEvent(m);
    ttsPending.delete(m.id);
    if (m.type === "error") p.reject(new Error(m.error));
    else p.resolve(true);
  };
  ttsWorker.onerror = () => {
    ttsWorker = null;
    for (const p of ttsPending.values()) p.reject(new Error("Could not start the voice engine. Connect to the internet once and try again."));
    ttsPending.clear();
  };
  return ttsWorker;
}
function ttsCall(msg, onEvent) {
  return new Promise((resolve, reject) => {
    const id = ++ttsReq;
    ttsPending.set(id, { resolve, reject, onEvent });
    getTts().postMessage({ ...msg, id });
  });
}

// speech speed chosen by the person: slow / normal / fast
function ttsRate() {
  const v = $("vrate") ? $("vrate").value : "normal";
  return v === "slow" || v === "fast" ? v : "normal";
}
// the first piece is short, so the voice starts sooner (long sentences are cut at commas)
function shortFirst(parts) {
  if (!parts.length || parts[0].length <= 70) return parts;
  const bits = parts[0].split(/(?<=[,;:\u060C\u061B])\s+/);
  if (bits.length < 2) return parts;
  let head = bits[0];
  let i = 1;
  while (i < bits.length && (head + " " + bits[i]).length <= 70) head += " " + bits[i++];
  return [head, bits.slice(i).join(" "), ...parts.slice(1)].filter(Boolean);
}
// the last few things that were spoken stay in memory: pressing ▶ again starts at once
const audioCache = new Map();
function cacheKey(voice, code, text) {
  return `${voice}|${code}|${ttsRate()}|${text}`;
}
function cachePush(key, list) {
  audioCache.set(key, list);
  while (audioCache.size > 12) audioCache.delete(audioCache.keys().next().value);
}

async function piperSpeak(text, voiceId, my) {
  const parts = shortFirst(sentencesOf(text.replace(/\s+/g, " ")).filter((s) => /\p{L}/u.test(s)));
  if (!parts.length) return;
  let chain = Promise.resolve();
  const ck = cacheKey("piper:" + voiceId, "", text);
  if (audioCache.has(ck)) {
    for (const c of audioCache.get(ck)) chain = chain.then(() => (my === speakToken ? playAudio(c.audio, c.rate) : null));
    return chain;
  }
  const kept = [];
  if (!(await storedVoices()).has(voiceId)) $("tstat").textContent = "Downloading the voice (first time only)...";
  await ttsCall({ type: "speak", voiceId, texts: parts, rate: ttsRate() }, (ev) => {
    if (ev.type === "progress") $("tstat").textContent = `Downloading voice: ${Math.round((ev.loaded / ev.total) * 100)}%`;
    else {
      $("tstat").textContent = "";
      kept.push({ audio: ev.audio, rate: ev.rate });
      chain = chain.then(() => (my === speakToken ? playAudio(ev.audio, ev.rate) : null));
    }
  });
  if (my === speakToken && kept.length) cachePush(ck, kept);
  await chain;
  $("tstat").textContent = "";
  refreshVoiceSelects();
}

// ---- Supertonic 3: one multilingual voice model for all 6 languages (men / women), downloaded once (~380 MB)
const SUPER_VOICES = [
  ["F1", "Female 1"], ["F2", "Female 2"], ["F3", "Female 3"], ["F4", "Female 4"], ["F5", "Female 5"],
  ["M1", "Male 1"], ["M2", "Male 2"], ["M3", "Male 3"], ["M4", "Male 4"], ["M5", "Male 5"],
];
async function superReady() {
  try {
    const c = await caches.open("hub-tr-supertonic");
    return !!(await c.match("https://supertonic.local/ready"));
  } catch (e) {
    return false;
  }
}
let superWorker = null;
let superReq = 0;
const superPending = new Map();
function getSuper() {
  if (superWorker) return superWorker;
  superWorker = new Worker(new URL("./supertonic-worker.js", import.meta.url));
  superWorker.onmessage = (e) => {
    const m = e.data;
    const p = superPending.get(m.id);
    if (!p) return;
    if (m.type === "progress" || m.type === "chunk") return p.onEvent && p.onEvent(m);
    superPending.delete(m.id);
    if (m.type === "error") p.reject(new Error(m.error));
    else p.resolve(true);
  };
  superWorker.onerror = (ev) => {
    superWorker = null;
    const why = (ev && ev.message) || "";
    for (const p of superPending.values()) p.reject(new Error("Could not start the Supertonic engine. " + why));
    superPending.clear();
  };
  return superWorker;
}
function superCall(msg, onEvent) {
  return new Promise((resolve, reject) => {
    const id = ++superReq;
    superPending.set(id, { resolve, reject, onEvent });
    getSuper().postMessage({ ...msg, id });
  });
}
// sentences grouped into pieces of up to ~300 characters
function superChunks(text) {
  const out = [];
  let cur = "";
  for (const s of sentencesOf(text.replace(/\s+/g, " ")).filter((x) => /\p{L}/u.test(x))) {
    // the first piece is a single sentence (speech starts sooner), the next ones up to ~300 characters
    if (cur && (!out.length ? true : cur.length + s.length + 1 > 300)) {
      out.push(cur);
      cur = s;
    } else cur = cur ? cur + " " + s : s;
  }
  if (cur) out.push(cur);
  return out;
}
async function superSpeak(text, code, voice, my) {
  const texts = shortFirst(superChunks(text));
  if (!texts.length) return;
  let chain = Promise.resolve();
  const ck = cacheKey("super:" + voice, code, text);
  if (audioCache.has(ck)) {
    for (const c of audioCache.get(ck)) chain = chain.then(() => (my === speakToken ? playAudio(c.audio, c.rate) : null));
    return chain;
  }
  const kept = [];
  const t = $("tstat");
  if (!(await superReady())) t.textContent = "Downloading the Supertonic voice (first time only, about 380 MB)...";
  await superCall({ type: "speak", voice, lang: code, texts, rate: ttsRate() }, (ev) => {
    if (ev.type === "progress") t.textContent = `Downloading voice (${ev.n}/${ev.of}): ${Math.round((ev.loaded / ev.total) * 100)}%`;
    else {
      t.textContent = "";
      kept.push({ audio: ev.audio, rate: ev.rate });
      chain = chain.then(() => (my === speakToken ? playAudio(ev.audio, ev.rate) : null));
    }
  });
  if (my === speakToken && kept.length) cachePush(ck, kept);
  await chain;
  t.textContent = "";
  refreshVoiceSelects();
}

// ---- choosing a device voice (man / woman / any voice installed on the device)
const PICK_KEY = pk("voicepick");
const SAMPLE = { ar: "مرحبا", en: "Hello", es: "Hola", it: "Ciao", fr: "Bonjour", de: "Hallo" };
function voicePick(code) {
  try {
    return (JSON.parse(localStorage.getItem(PICK_KEY) || "{}") || {})[code] || "";
  } catch (e) {
    return "";
  }
}
function setVoicePick(code, uri) {
  let m = {};
  try {
    m = JSON.parse(localStorage.getItem(PICK_KEY) || "{}") || {};
  } catch (e) {}
  if (uri) m[code] = uri;
  else delete m[code];
  try {
    localStorage.setItem(PICK_KEY, JSON.stringify(m));
  } catch (e) {}
}
async function fillVoiceSelect(id, code) {
  const sel = $(id);
  const voices = window.speechSynthesis ? await getVoices() : [];
  const offline = !navigator.onLine;
  const list = voices.filter(
    (v) => v.lang.toLowerCase().replace("_", "-").startsWith(code) && (!offline || v.localService)
  );
  const have = await storedVoices();
  const sReady = await superReady();
  const cur = voicePick(code);
  sel.textContent = "";
  sel.add(new Option("Automatic (best available)", ""));
  const g1 = document.createElement("optgroup");
  g1.label = "Piper voices (work offline once downloaded)";
  for (const [vid, label, mb] of PIPER[code] || []) {
    const ok = have.has(vid);
    const o = new Option(ok ? `${label} ✓` : `${label} (download ~${mb} MB)`, "piper:" + vid);
    if (!ok && offline) o.disabled = true;
    g1.appendChild(o);
  }
  if (g1.children.length) sel.appendChild(g1);
  const mine = [...have].filter((v) => v.startsWith("custom~") && v.split("~")[1] === code);
  if (mine.length) {
    const g3 = document.createElement("optgroup");
    g3.label = "Voices you added";
    for (const v of mine) g3.appendChild(new Option(v.split("~").slice(2).join("~") + " ✓", "piper:" + v));
    sel.appendChild(g3);
  }
  const g4 = document.createElement("optgroup");
  g4.label = "Supertonic - all languages (higher quality)";
  for (const [vid, label] of SUPER_VOICES) {
    const o = new Option(sReady ? `${label} ✓` : `${label} (download ~380 MB)`, "super:" + vid);
    if (!sReady && offline) o.disabled = true;
    g4.appendChild(o);
  }
  sel.appendChild(g4);
  if (list.length) {
    const g2 = document.createElement("optgroup");
    g2.label = "Device voices";
    for (const v of list) g2.appendChild(new Option(v.name + (v.localService ? "" : " (online)"), v.voiceURI));
    sel.appendChild(g2);
  }
  sel.value = [...sel.options].some((o) => o.value === cur) ? cur : "";
}
function refreshVoiceSelects() {
  fillVoiceSelect("vsrc", langOf("tsrc"));
  fillVoiceSelect("vtgt", $("ttgt").value);
  scheduleWarm();
}

// Pressing ▶ must not wait for the engine: the voices that are already downloaded are prepared in the background.
// (Nothing big is ever downloaded here: only what is already on the device.)
let warmTimer = 0;
function scheduleWarm() {
  clearTimeout(warmTimer);
  warmTimer = setTimeout(() => {
    const run = () => ["tsrc", "ttgt"].forEach((id) => warmVoice(langOf(id)));
    if (window.requestIdleCallback) requestIdleCallback(run, { timeout: 4000 });
    else run();
  }, 1200);
}
async function warmVoice(code) {
  try {
    const chosen = voicePick(code) || (await autoVoice(code));
    if (!chosen) return;
    if (chosen.startsWith("piper:")) {
      const id = chosen.slice(6);
      if ((await storedVoices()).has(id)) ttsCall({ type: "warm", voiceId: id }).catch(() => {});
    } else if (chosen.startsWith("super:")) {
      if (await superReady()) superCall({ type: "warm", voice: chosen.slice(6), lang: code }).catch(() => {});
    }
  } catch (e) {}
}

const VOICE_KEY = pk("voices");
const readVoices = () => {
  try {
    return new Set(JSON.parse(localStorage.getItem(VOICE_KEY) || "[]"));
  } catch (e) {
    return new Set();
  }
};
const addVoice = (code) => {
  const have = readVoices();
  if (have.has(code)) return;
  have.add(code);
  try {
    localStorage.setItem(VOICE_KEY, JSON.stringify([...have]));
  } catch (e) {}
};

// ---- speech with the downloaded voice models (falls back to the device voices)
let audioCtx = null;
let curSrc = null;
let speakToken = 0;

function getAudioCtx() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!audioCtx) audioCtx = new AC();
  if (audioCtx.state === "suspended") audioCtx.resume();
  return audioCtx;
}

function playAudio(samples, rate) {
  return new Promise((resolve) => {
    const ctx = getAudioCtx();
    if (!ctx) return resolve();
    const buf = ctx.createBuffer(1, samples.length, rate);
    buf.getChannelData(0).set(samples);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.onended = () => {
      if (curSrc === src) curSrc = null;
      resolve();
    };
    curSrc = src;
    src.start();
  });
}

// when no voice was picked by hand: Supertonic (if already downloaded) > best neural/online voice of the device > MMS
async function bestDeviceVoice(code) {
  const s = window.speechSynthesis;
  if (!s || !window.SpeechSynthesisUtterance) return "";
  const vs = (await getVoices()).filter((v) => v.lang.toLowerCase().replace("_", "-").startsWith(code));
  const pool = navigator.onLine ? vs : vs.filter((v) => v.localService);
  const score = (v) =>
    (/natural|neural/i.test(v.name) ? 100 : 0) +
    (/premium|enhanced|siri/i.test(v.name) ? 60 : 0) +
    (/google/i.test(v.name) ? 40 : 0) +
    (/online/i.test(v.name) ? 10 : 0);
  pool.sort((a, b) => score(b) - score(a));
  return pool.length ? pool[0].voiceURI : "";
}
async function autoVoice(code) {
  if (await superReady()) return "super:F1";
  return bestDeviceVoice(code);
}

async function speakAny(text, code) {
  text = (text || "").trim();
  if (!text) return;
  const my = ++speakToken;
  $("tstat").className = "st";
  getAudioCtx(); // unlock audio inside the click
  let chosen = voicePick(code);
  if (!chosen) chosen = await autoVoice(code);
  if (my !== speakToken) return;
  if (window.speechSynthesis) window.speechSynthesis.cancel();
  if (curSrc) {
    try {
      curSrc.stop();
    } catch (e) {}
    curSrc = null;
  }
  if (ttsWorker) ttsWorker.postMessage({ type: "cancel", id: ++ttsReq });
  if (superWorker) superWorker.postMessage({ type: "cancel", id: ++superReq });
  if (chosen && (chosen.startsWith("piper:") || chosen.startsWith("super:"))) {
    try {
      if (chosen.startsWith("super:")) return await superSpeak(text, code, chosen.slice(6), my);
      return await piperSpeak(text, chosen.slice(6), my);
    } catch (e) {
      if (my !== speakToken) return;
      // show the REAL reason (not cut) so the problem can be fixed, then use the device voice
      const t = $("tstat");
      t.className = "st err";
      t.textContent = "Could not play the chosen voice: " + ((e && e.message) || e);
      return speak(text, code);
    }
  } else if (chosen) return speak(text, code, chosen);
  const parts = sentencesOf(text.replace(/\s+/g, " ")).filter((s) => /\p{L}/u.test(s));
  try {
    if (!readVoices().has(code)) $("tstat").textContent = "Preparing the voice...";
    for (const s of parts) {
      if (my !== speakToken) return;
      const r = await callWorker({ type: "tts", lang: code, text: s });
      if (my !== speakToken) return;
      $("tstat").textContent = "";
      addVoice(code);
      await playAudio(r.audio, r.rate);
    }
    } catch (e) {
    if (my !== speakToken) return;
    $("tstat").textContent = "";
    speak(text, code); // device voice as a fallback
  }
}

// ▶ next to a voice list: plays the voice; if it is not on the device yet, offers to download it or to hear it online first
const DEMO_SUPER = "https://huggingface.co/spaces/Supertone/supertonic-3";
const DEMO_PIPER = "https://rhasspy.github.io/piper-samples/";
async function previewVoice(vid, lid) {
  const code = langOf(lid);
  const v = $(vid).value;
  setVoicePick(code, v);
  let demo = "";
  if (v.startsWith("super:") && !(await superReady())) demo = DEMO_SUPER;
  else if (v.startsWith("piper:") && !(await storedVoices()).has(v.slice(6))) demo = DEMO_PIPER;
  if (demo) {
    const ok = confirm(
      "This voice must be downloaded before it can play (up to 380 MB).\n\nOK = download it now and listen.\nCancel = open an online samples page to hear it first, without downloading."
    );
    if (!ok) return void window.open(demo, "_blank", "noopener");
  }
  speakAny(SAMPLE[code], code);
}

function initEngine() {
  const sel = $("engine");
  if (hasChromeTranslator()) sel.querySelector('option[value="chrome"]').hidden = false;
  let saved = "fast";
  try {
    saved = localStorage.getItem(ENGINE_KEY) || "fast";
  } catch (e) {}
  sel.value = [...sel.options].some((o) => o.value === saved && !o.hidden) ? saved : "fast";
  const sync = () => {
    if ($("dlbest") && sel.value === "best") $("dlbest").checked = true;
    updateDlTotal();
    if ($("smartbox")) $("smartbox").hidden = sel.value !== "smart";
    try {
      localStorage.setItem(ENGINE_KEY, sel.value);
    } catch (e) {}
  };
  sel.onchange = sync;
  sync();
  if ($("gkey")) {
    $("gkey").value = smart.getKey();
    $("gsave").onclick = async () => {
      const v = $("gkey").value.trim();
      smart.setKey(v);
      if (!v) return setStatus("Key removed. Back to the local engine.", "warn");
      setStatus("Testing the key...", "busy");
      try {
        const r = await smart.translateTexts(["Hello"], "en", "ar");
        if (!r[0]) throw new Error("No answer");
        setStatus("Smart translation works ✓ (" + r[0] + ")", "ok");
      } catch (e) {
        setStatus("The key does not work: " + (((e && e.message) || String(e)).slice(0, 160)), "err");
      }
    };
  }
}

function initTextTool() {
  fillLangs("tsrc", "en");
  fillLangs("ttgt", "ar");
  fillLangs("fsrc", "en");
  fillLangs("ftgt", "ar");
  $("tswap").onclick = () => {
    const a = langOf("tsrc");
    $("tsrc").value = $("ttgt").value;
    $("ttgt").value = a;
    if (!$("tout").hidden) $("tin").value = $("tout").textContent;
    $("tout").hidden = $("tcopy").hidden = $("tspk").hidden = true;
    refreshVoiceSelects();
  };
  $("tgo").onclick = async () => {
    const text = $("tin").value.trim();
    const src = langOf("tsrc");
    const tgt = $("ttgt").value;
    if (!text) return;
    if (src === tgt) return toast("Choose two different languages");
    $("tgo").disabled = true;
    failCount.clear();
    $("tstat").className = "st";
    $("tstat").textContent = "Translating...";
    try {
      const r = await translateText(text, src, tgt);
      if (!r) throw new Error("This text could not be translated");
      const o = $("tout");
      o.textContent = r;
      o.dir = isRtl(tgt) ? "rtl" : "ltr";
      o.hidden = $("tcopy").hidden = $("tspk").hidden = false;
      o.dataset.lang = tgt;
      $("tstat").textContent = "";
    } catch (e) {
      $("tstat").textContent = "Translation failed: " + ((e && e.message) || e) + " (offline, you need to have downloaded both language packs).";
    } finally {
      $("tgo").disabled = false;
    }
  };
  $("tcopy").onclick = () =>
    navigator.clipboard.writeText($("tout").textContent).then(() => toast("Copied ✓"), () => toast("Could not copy"));
  $("tspkin").onclick = () => speakAny($("tin").value, langOf("tsrc"));
  $("tspk").onclick = () => speakAny($("tout").textContent, $("tout").dataset.lang || $("ttgt").value);
  if ($("vrate")) {
    try {
      $("vrate").value = localStorage.getItem(pk("rate")) || "normal";
    } catch (e) {}
    $("vrate").onchange = () => {
      try {
        localStorage.setItem(pk("rate"), $("vrate").value);
      } catch (e) {}
    };
  }
  if ($("cvadd")) $("cvadd").onclick = importVoices;
  initEngine();
  renderCustom();
  for (const [vid, lid, pid] of [["vsrc", "tsrc", "pvsrc"], ["vtgt", "ttgt", "pvtgt"]]) {
    $(lid).addEventListener("change", refreshVoiceSelects);
    $(vid).onchange = async () => {
      const code = langOf(lid);
      const v = $(vid).value;
      setVoicePick(code, v);
      // choosing a voice must never start a big download by itself: ▶ asks first
      if (v.startsWith("super:") && !(await superReady())) return toast("This voice is not downloaded yet. Tap ▶ to hear it.");
      if (v.startsWith("piper:") && !(await storedVoices()).has(v.slice(6))) return toast("This voice is not downloaded yet. Tap ▶ to hear it.");
      speakAny(SAMPLE[code], code);
    };
    $(pid).onclick = () => previewVoice(vid, lid);
  }
  if (window.speechSynthesis) window.speechSynthesis.addEventListener("voiceschanged", refreshVoiceSelects);
  refreshVoiceSelects();
}

// ------------------------------------------------------------------ the tab

async function keepData() {
  const v = $("ver");
  if (!v) return;
  let ok = false;
  let used = "";
  try {
    ok = !!(navigator.storage && navigator.storage.persisted && (await navigator.storage.persisted()));
  } catch (e) {}
  try {
    used = fmtMB((await navigator.storage.estimate()).usage || 0);
  } catch (e) {}
  v.textContent = "Stored on this device: " + (used || "unknown") + (ok ? " · permanent storage ✓" : " · the browser may clear downloads when space is low (installing the app helps)");
}

const HTML = `
<div class="trhero">
  <div class="trhero-ico"></div>
  <div class="trhero-t">Translator</div>
  <div class="trhero-s">Text, files and voice. Works offline once downloaded.</div>
</div>
<div class="trstat" hidden><span id="tr_status" class="trchip">…</span></div>

<div class="trtabs" id="tr_itabs" role="tablist"></div>
<div class="card trtabed" id="tr_tabeditor" hidden></div>

<section class="trpane" id="tr_pane_text">
  <div class="card trc">
    <div class="trlang">
      <select class="in" id="tr_tsrc" aria-label="From"></select>
      <button class="btn" id="tr_tswap" aria-label="Swap languages" title="Swap languages"></button>
      <select class="in" id="tr_ttgt" aria-label="To"></select>
    </div>
    <textarea class="in trta" id="tr_tin" rows="4" dir="auto" placeholder="Type a word or a sentence…  (Ctrl+Enter to translate)"></textarea>
    <div class="row trbtns">
      <button class="btn primary" id="tr_tgo">Translate</button>
      <button class="btn" id="tr_tspkin" aria-label="Listen to the text">Listen</button>
    </div>
    <div id="tr_tstat" class="trst"></div>
    <div id="tr_tout" class="trout" hidden></div>
    <div class="row trbtns">
      <button class="btn" id="tr_tspk" hidden>Listen to the translation</button>
      <button class="btn" id="tr_tcopy" hidden>Copy translation</button>
    </div>
    <details class="trd trvx">
      <summary>Voice and speed</summary>
      <div class="trgrid">
        <div><label class="trl" for="tr_vsrc">Voice for the text</label>
          <div class="trvoice"><select class="in" id="tr_vsrc"></select><button class="btn" id="tr_pvsrc" aria-label="Try this voice"></button></div></div>
        <div><label class="trl" for="tr_vtgt">Voice for the translation</label>
          <div class="trvoice"><select class="in" id="tr_vtgt"></select><button class="btn" id="tr_pvtgt" aria-label="Try this voice"></button></div></div>
        <div><label class="trl" for="tr_vrate">Speaking speed</label>
          <select class="in" id="tr_vrate"><option value="slow">Slow</option><option value="normal" selected>Normal</option><option value="fast">Fast</option></select></div>
      </div>
    </details>
  </div>
</section>

<section class="trpane" id="tr_pane_files" hidden>
  <div class="card trc">
    <label class="trl" for="tr_files" style="margin-top:0">Files and images · PDF, photos, scans, Word, text</label>
    <input class="in" type="file" id="tr_files" multiple>
    <div class="trgrid">
      <div><label class="trl" for="tr_fsrc">From</label><select class="in" id="tr_fsrc"></select></div>
      <div><label class="trl" for="tr_ftgt">To</label><select class="in" id="tr_ftgt"></select></div>
    </div>
    <details class="trd trmore">
      <summary>More options</summary>
      <div class="trgrid">
        <div><label class="trl" for="tr_mode">Where to put the translation</label>
          <select class="in" id="tr_mode"><option value="inline">Under each line, inside the page</option><option value="panel">All together under the page</option></select></div>
        <div><label class="trl" for="tr_figmode">Text inside pictures</label>
          <select class="in" id="tr_figmode"><option value="under" selected>Under the original word (keeps the original)</option><option value="replace">In place of the original word (translation language only)</option></select></div>
        <div><label class="trl" for="tr_size">Translation text size</label>
          <select class="in" id="tr_size"><option value="0.75">Small</option><option value="0.9" selected>Medium</option><option value="1.1">Large</option><option value="1.3">Very large</option></select></div>
        <div><label class="trl" for="tr_quality">Page quality</label>
          <select class="in" id="tr_quality"><option value="1.2">Light (weak phones)</option><option value="1.6">Medium</option><option value="2.2" selected>High (bigger file)</option><option value="3">Very high (strong phones)</option></select></div>
      </div>
      <p class="muted trnote">A PDF stays a PDF, an image stays an image, a Word file stays a Word file. Pictures and scanned pages are read with OCR (download it once in the Downloads tab). The translated PDF is made of page images, so its text cannot be selected.</p>
    </details>
    <div class="row trbtns"><button class="btn primary" id="tr_go">Translate files</button></div>
  </div>

  <div id="tr_bulk" class="card trc" hidden>
    <div class="row">
      <button class="btn" id="tr_addbtn">Add files to the queue</button>
      <input type="file" id="tr_addfiles" multiple hidden>
      <button class="btn primary" id="tr_dlall" hidden>Download all</button>
      <button class="btn" id="tr_cancelall" hidden>Cancel everything in the queue</button>
      <button class="btn" id="tr_delall" hidden>Clear finished files</button>
    </div>
  </div>
  <div id="tr_jobs"></div>
</section>

<section class="trpane" id="tr_pane_dl" hidden>
  <div class="card trc">
    <div class="dlrow">
      <div class="dlh"><span class="dli i-lang"></span><div><b>Translation languages</b><small>about 300 MB per language, works offline</small></div></div>
      <div id="tr_packs"></div>
    </div>
    <label class="dlrow dlchk"><input type="checkbox" id="tr_dlsuper" checked>
      <span class="dli i-voice"></span><div><b>Voices</b><small>Supertonic · 10 voices, all 6 languages · about 380 MB</small></div><span class="dlbadge" id="tr_bsuper"></span></label>
    <label class="dlrow dlchk"><input type="checkbox" id="tr_dlocr" checked>
      <span class="dli i-ocr"></span><div><b>Reading text from images and scans</b><small>OCR for pictures and scanned PDFs · about 60 MB for all languages</small></div><span class="dlbadge" id="tr_bocr"></span></label>
    <label class="dlrow dlchk"><input type="checkbox" id="tr_dlbest">
      <span class="dli i-best"></span><div><b>High-accuracy model</b><small>NLLB · one large model of about 1 GB · optional</small></div><span class="dlbadge" id="tr_bbest"></span></label>
    <div class="dltotal" id="tr_dltotal"></div>
    <div class="row trbtns"><button class="btn primary big" id="tr_prepare">Download selected</button></div>
    <p class="muted trnote">Use Wi-Fi. Everything stays on your device and nothing is sent to a server. <span id="tr_ver"></span></p>
  </div>

  <div class="card trc">
    <label class="trl" for="tr_engine" style="margin-top:0">Translation engine</label>
    <select class="in" id="tr_engine" aria-label="Translation engine">
      <option value="fast">Fast (light, about 150 MB per direction)</option>
      <option value="best">High accuracy (NLLB, about 1 GB)</option>
      <option value="smart">Smart (Gemini: faster and more exact, needs internet)</option>
      <option value="chrome" hidden>Built into the browser (Chrome, fast and exact)</option>
    </select>
    <div id="tr_smartbox" hidden>
      <label class="trl" for="tr_gkey">Gemini key (free from aistudio.google.com/apikey)</label>
      <input class="in" id="tr_gkey" type="password" autocomplete="off" dir="ltr" placeholder="AIza...">
      <div class="row trbtns"><button class="btn" id="tr_gsave">Save and test the key</button></div>
      <p class="muted trnote">The key stays on this device only. In this mode the text and pictures are sent to Google to be translated.</p>
    </div>
    <details class="trd trmore">
      <summary>Add your own voice</summary>
      <p class="muted">Choose its two files, <b>.onnx</b> and <b>.onnx.json</b> (any Piper voice). It is stored on this device and works offline.</p>
      <input class="in" type="file" id="tr_cvfiles" multiple accept=".onnx,.json">
      <div class="row trbtns"><button class="btn primary" id="tr_cvadd">Add voice</button></div>
      <div id="tr_cvstat" class="st"></div>
      <div id="tr_cvlist"></div>
    </details>
  </div>
</section>
`;

// ---------------------------------------------------------------- inner tabs (names and colors can be changed)
const ITAB_KEY = pk("itabs");
const ITAB_CUR = pk("itab");
const ITAB_DEF = [
  { id: "text", n: "Text and voice", c: "#1f8aa6", i: "languages" },
  { id: "files", n: "Files and images", c: "#7b61d6", i: "file" },
  { id: "dl", n: "Downloads", c: "#2f9e6e", i: "cloud" },
];
function readTabs() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(ITAB_KEY) || "{}") || {};
  } catch (e) {}
  return ITAB_DEF.map((d) => {
    const s = saved[d.id] || {};
    return {
      ...d,
      n: typeof s.n === "string" && s.n.trim() ? s.n.trim().slice(0, 24) : d.n,
      c: /^#[0-9a-f]{6}$/i.test(s.c || "") ? s.c : d.c,
    };
  });
}
function saveTab(id, patch) {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(ITAB_KEY) || "{}") || {};
  } catch (e) {}
  saved[id] = { ...(saved[id] || {}), ...patch };
  try {
    localStorage.setItem(ITAB_KEY, JSON.stringify(saved));
  } catch (e) {}
}
let curTab = "text";
function setTab(id) {
  const tabs = readTabs();
  const t = tabs.find((x) => x.id === id) || tabs[0];
  curTab = t.id;
  for (const d of ITAB_DEF) $("pane_" + d.id).hidden = d.id !== t.id;
  ROOT.style.setProperty("--tc", t.c);
  try {
    localStorage.setItem(ITAB_CUR, t.id);
  } catch (e) {}
  drawTabs();
  if (t.id === "dl") {
    refreshDl();
    keepData();
  }
}
function drawTabs() {
  const bar = $("itabs");
  bar.textContent = "";
  for (const t of readTabs()) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "trtab" + (t.id === curTab ? " on" : "");
    b.setAttribute("role", "tab");
    b.setAttribute("aria-selected", t.id === curTab ? "true" : "false");
    b.style.setProperty("--c", t.c);
    const ic = document.createElement("span");
    ic.className = "ti i-" + t.i;
    const nm = document.createElement("span");
    nm.className = "tn";
    nm.textContent = t.n;
    b.append(ic, nm);
    b.onclick = () => setTab(t.id);
    bar.appendChild(b);
  }
  const ed = document.createElement("button");
  ed.type = "button";
  ed.className = "trtabedit";
  ed.id = "tr_tabedit";
  ed.title = "Rename tabs and change their colors";
  ed.setAttribute("aria-label", "Edit tabs");
  ed.onclick = () => {
    const box = $("tabeditor");
    box.hidden = !box.hidden;
    if (!box.hidden) drawEditor();
  };
  bar.appendChild(ed);
}
function drawEditor() {
  const box = $("tabeditor");
  box.textContent = "";
  const head = document.createElement("div");
  head.className = "tedh";
  head.textContent = "Rename the tabs and pick their colors";
  box.appendChild(head);
  for (const t of readTabs()) {
    const row = document.createElement("div");
    row.className = "ted";
    const col = document.createElement("input");
    col.type = "color";
    col.value = t.c;
    col.setAttribute("aria-label", "Color");
    const nm = document.createElement("input");
    nm.type = "text";
    nm.className = "in";
    nm.maxLength = 24;
    nm.value = t.n;
    nm.placeholder = ITAB_DEF.find((d) => d.id === t.id).n;
    nm.setAttribute("aria-label", "Name");
    const rs = document.createElement("button");
    rs.type = "button";
    rs.className = "btn sm";
    rs.textContent = "Reset";
    const apply = () => {
      if (curTab === t.id) ROOT.style.setProperty("--tc", readTabs().find((x) => x.id === t.id).c);
      drawTabs();
    };
    col.oninput = () => {
      saveTab(t.id, { c: col.value });
      apply();
    };
    nm.oninput = () => {
      saveTab(t.id, { n: nm.value });
      apply();
    };
    rs.onclick = () => {
      saveTab(t.id, { n: "", c: "" });
      drawEditor();
      apply();
    };
    row.append(col, nm, rs);
    box.appendChild(row);
  }
  const done = document.createElement("button");
  done.type = "button";
  done.className = "btn primary sm";
  done.textContent = "Done";
  done.onclick = () => ($("tabeditor").hidden = true);
  box.appendChild(done);
}
function initInnerTabs() {
  let cur = "text";
  try {
    cur = localStorage.getItem(ITAB_CUR) || "text";
  } catch (e) {}
  setTab(cur);
  for (const id of ["dlsuper", "dlocr", "dlbest"]) $(id).addEventListener("change", updateDlTotal);
  $("packs").addEventListener("change", updateDlTotal);
}

function initAll() {
  fillLangs("tsrc", "en");
  fillLangs("ttgt", "ar");
  fillLangs("fsrc", "en");
  fillLangs("ftgt", "ar");
  keepData();
  ROOT.addEventListener(
    "click",
    () => {
      try {
        navigator.storage && navigator.storage.persist && navigator.storage.persist();
      } catch (e) {}
    },
    { once: true }
  );
  $("go").onclick = startTranslation;
  // finished files live in this page: ask before closing it while files are still waiting or running
  window.addEventListener("beforeunload", (e) => {
    if ([...active].some((r) => !r.finished)) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
  $("dlall").onclick = downloadAll;
  $("delall").onclick = () => {
    if ([...rows].some((r) => r.finished)) ask("Remove all finished files from the list?", () => [...rows].filter((r) => r.finished).forEach((r) => r.remove()), "Remove");
  };
  $("addbtn").onclick = () => $("addfiles").click();
  $("addfiles").onchange = () => {
    const picked = Array.from($("addfiles").files);
    $("addfiles").value = "";
    if (!picked.length) return;
    try {
      const dt = new DataTransfer();
      picked.forEach((f) => dt.items.add(f));
      $("files").files = dt.files;
      startTranslation(); // same settings as the form above; the files join the queue
    } catch (e) {
      toast("Choose the files in the Files box above, then tap Start");
      $("files").scrollIntoView({ behavior: "smooth", block: "center" });
    }
  };
  $("cancelall").onclick = () => [...active].forEach((r) => r.cancel());
  $("prepare").onclick = prepareOffline;
  $("tin").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      $("tgo").click();
    }
  });
  initTextTool();
  renderPacks();
  initInnerTabs();
  refreshDl();
}

let built = false;
function ensure() {
  if (built) return;
  built = true;
  ROOT = document.createElement("div");
  ROOT.className = "tr";
  ROOT.innerHTML = HTML;
  initAll();
}

// the hub calls these: attach() puts the tab into the page, alive() says that it is already on screen
window.TR = {
  attach(host) {
    ensure();
    if (host && ROOT.parentNode !== host) host.replaceChildren(ROOT);
    refreshVoiceSelects();
    keepData();
  },
  alive() {
    return !!ROOT && ROOT.isConnected;
  },
};
window.dispatchEvent(new Event("tr-ready"));

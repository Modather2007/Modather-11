// Supabase Edge Function: accounts
// Public:  signup  -> creates a BLOCKED (pending) account and tells the admin on WhatsApp
// Admin:   list | approve | update | delete   (caller must be signed in as the admin account "Modather")
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const WA_TOKEN = Deno.env.get("WA_TOKEN"), WA_PHONE_ID = Deno.env.get("WA_PHONE_ID");
const ADMIN_PHONE = Deno.env.get("ADMIN_PHONE");                       // admin WhatsApp, e.g. 201012345678
const T_REQUEST = Deno.env.get("WA_TEMPLATE_REQUEST") ?? "new_signup_request";   // body: {{1}} = username
const T_APPROVED = Deno.env.get("WA_TEMPLATE_APPROVED");               // optional, body: {{1}} = username
const WA_LANG = Deno.env.get("WA_LANG") ?? "en";
const ADMIN_USERNAME = "modather";                                      // the admin account (case-insensitive)
let adminId: string | null = null;
const BLOCK = "876000h";
const PL_CATS = ["abs", "arm", "back", "bench", "leg", "shoulder"];   // exercise picture library folders
const PL_PAGE = 40;                                                    // pictures sent per request
const PL_MAX = 400;                                                    // pictures per folder
const PL_IMG = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+\/=]+$/;

// ---- devices signed in to an account. Each device sends its own random id with every ping (stored in user_metadata.devs).
// kick[deviceId] = time the admin signed that device out; kall = time the admin signed ALL devices out.
// A device remembers both values from the moment it signed in, so it is only sent away by a NEWER kick, never by an old one.
const DID = /^[a-z0-9]{8,32}$/;
const DEV_DAYS = 45, DEV_MAX = 15;
const devsOf = (m: any) => (m?.devs && typeof m.devs === "object" ? { ...m.devs } : {});
const isKicked = (m: any, did: string, ka: any, kd: any) =>
  (Number(m?.kall) || 0) > (Number(ka) || 0) || (!!did && !!(m?.kick || {})[did] && String((m.kick || {})[did]) !== String(kd || ""));
const tidyDevs = (devs: any, now: number) => {
  const cut = now - DEV_DAYS * 864e5, o: any = {};
  Object.keys(devs).filter((k) => DID.test(k) && Date.parse(devs[k]?.at || "") >= cut)
    .sort((a, c) => String(devs[c].at).localeCompare(String(devs[a].at))).slice(0, DEV_MAX).forEach((k) => (o[k] = devs[k]));
  return o;
};

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type" };
const out = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const err = (m: string, s = 400) => out({ error: m }, s);

// ---- short in-memory cache (per running instance). Only used for things every user asks for and that change rarely.
// The admin saving a new look clears it; otherwise it expires by itself after the given seconds, so nothing is ever stale for long.
const memo = new Map<string, { t: number; v: any }>();
const cached = async <T>(key: string, secs: number, fn: () => Promise<T>): Promise<T> => {
  const h = memo.get(key);
  if (h && Date.now() - h.t < secs * 1000) return h.v as T;
  const v = await fn();
  memo.set(key, { t: Date.now(), v });
  return v;
};
const dropMemo = () => memo.clear();

// same login email the app builds in sbMail()
const mailOf = async (u: string) => {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("u:" + u.trim().toLowerCase())));
  return "dseero2007+u" + [...h].slice(0, 12).map((x) => x.toString(16).padStart(2, "0")).join("") + "@gmail.com";
};
const sha = async (t: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)))].map((x) => x.toString(16).padStart(2, "0")).join("");
const pad = (p: string) => (p.length < 6 ? p + "\u00b7mh" : p);
// the number is saved exactly as typed (only spaces and dashes are dropped); normPhone is used just to message WhatsApp
const keepPhone = (p: string) => String(p || "").replace(/[^\d+]/g, "");
const normPhone = (p: string) => { let d = String(p || "").replace(/\D/g, ""); if (d.startsWith("00")) d = d.slice(2); if (d.startsWith("0")) d = "20" + d.slice(1); return d; };

async function wa(to: string | undefined, template: string | undefined, username: string) {
  if (!to || !template || !WA_TOKEN || !WA_PHONE_ID) return;
  try {
    await fetch(`https://graph.facebook.com/v20.0/${WA_PHONE_ID}/messages`, {
      method: "POST", headers: { Authorization: `Bearer ${WA_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", to: normPhone(to), type: "template",
        template: { name: template, language: { code: WA_LANG }, components: [{ type: "body", parameters: [{ type: "text", text: username }] }] } }),
    });
  } catch (e) { console.error(e); }
}


// owner public key (same as OWNER_PUB in the app). Only the owner's private key can decrypt what this makes.
const OWNER_PUB = {"kty":"RSA","n":"qmbIcow_5HrQEBA2EbRKAHzi_g3s2xJJHDHTmnIrSNoHXC6X1k9SyY7r4khAZsu-50kD3nV5A_lF2lrPb7fhnrZ4P5YCDnTTsY7Ts2PnHBCKBUL7eskEKvMrPoNefxmcBMR67-R_A1V2Pg5k_E_vd912GkAAbbgAWwIID9_hM7_eoAQ4UNrHiQ7_aHg451_kK_GaHhjrTfvNaVu449eQ1PfLaNNABM9UIHUFluJl-YN1gtTf_-W3wBviKtIpX4Qya8jyc3lABI_9sKjTkxmu2iGPYN1BQyrmwpEx-z_kZ1KVfxz2nGncSl-85wviegB5iuRCR6lPDKvWFOlMpjp4rQ","e":"AQAB"};
const escrow = async (u: string, p: string) => {
  const k = await crypto.subtle.importKey("jwk", OWNER_PUB, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
  const c = new Uint8Array(await crypto.subtle.encrypt({ name: "RSA-OAEP" }, k, new TextEncoder().encode(JSON.stringify({ u, p }))));
  let s = ""; c.forEach((x) => (s += String.fromCharCode(x))); return btoa(s);
};

// Owner private key lives ONLY in the Supabase secret OWNER_PRIV (Edge Functions -> Secrets), never in the app or the repo.
// The "list" action (admin only, checked above) decrypts each saved copy (rec) here and returns the password as "pw",
// so the admin never has to paste a key in the browser. If the secret is missing, "list" still works and returns pwWhy="nokey".
let ownerKey: CryptoKey | null | undefined;
const getOwnerKey = async () => {
  if (ownerKey !== undefined) return ownerKey;
  try {
    const raw = (Deno.env.get("OWNER_PRIV") || "").trim();
    if (!raw) { ownerKey = null; return null; }
    const jwk = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    if (!jwk.d) { ownerKey = null; return null; }
    ownerKey = await crypto.subtle.importKey("jwk", jwk, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["decrypt"]);
  } catch { ownerKey = null; }
  return ownerKey;
};
const unescCache = new Map<string, { pw?: string; why?: string }>();
const unescrow = async (rec: string): Promise<{ pw?: string; why?: string }> => {
  if (!rec) return { why: "norec" };
  const hit = unescCache.get(rec);
  if (hit) return hit;
  const r = await unescrowRaw(rec);
  if (r.pw && unescCache.size < 5000) unescCache.set(rec, r);   // only successful results are kept
  return r;
};
const unescrowRaw = async (rec: string): Promise<{ pw?: string; why?: string }> => {
  if (!rec) return { why: "norec" };
  const k = await getOwnerKey();
  if (!k) return { why: "nokey" };
  try {
    const bin = Uint8Array.from(atob(String(rec).trim()), (c) => c.charCodeAt(0));
    const d = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "RSA-OAEP" }, k, bin)));
    return typeof d.p === "string" ? { pw: d.p } : { why: "bad" };
  } catch { return { why: "bad" }; }
};

// ---- shared look (tab bar colors + gym colors): the admin sets it, every account reads it. Stored in the admin's user_metadata.look
const findAdminId = async () => {
  if (adminId) return adminId;
  const want = await mailOf(ADMIN_USERNAME);
  for (let page = 1; page <= 20 && !adminId; page++) {
    const { data: lu } = await sb.auth.admin.listUsers({ page, perPage: 1000 });
    const f = lu?.users?.find((x: any) => String(x.email).toLowerCase() === want);
    if (f) adminId = f.id;
    if (!lu || lu.users.length < 1000) break;
  }
  return adminId;
};
const HEX = /^#[0-9a-f]{6}$/i;
const cleanLook = (o: any) => {
  const r: any = { tabui: {}, fcol: {}, segc: "", imgbg: "", fonts: {}, ap: "" };
  if (!o || typeof o !== "object") return r;
  for (const m of ["light", "dark"]) {
    const u = o.tabui?.[m]; if (!u || typeof u !== "object") continue;
    const c: any = {}; for (const k of ["bg", "fg"]) if (HEX.test(u[k] || "")) c[k] = u[k];
    if (Object.keys(c).length) r.tabui[m] = c;
  }
  if (o.fcol && typeof o.fcol === "object") for (const k of Object.keys(o.fcol).slice(0, 30)) if (HEX.test(o.fcol[k] || "")) r.fcol[String(k).slice(0, 40)] = o.fcol[k];
  if (HEX.test(o.segc || "")) r.segc = o.segc;
  if (HEX.test(o.imgbg || "")) r.imgbg = o.imgbg;
  if (o.fonts && typeof o.fonts === "object") for (const k of ["h", "b", "a"]) { const v = o.fonts[k]; if (typeof v === "string" && /^[A-Za-z0-9 ]{1,40}$/.test(v)) r.fonts[k] = v; }
  if (o.ap === "0" || o.ap === "1") r.ap = o.ap;
  return r;
};

// ---- login page look (title, texts, colors): the admin sets it, it is PUBLIC so the sign-in page can use it before anyone signs in. Stored in the admin's user_metadata.loginui
const LP_KEYS: [string, number][] = [["t", 40], ["si", 80], ["su", 80], ["wt", 40], ["ws", 80], ["wm", 260], ["wn", 260], ["wb", 40]];
const cleanLogin = (o: any) => {
  const r: any = { mode: "dark", logo: "", rad: 0, bgm: "", vid: "", vend: "loop", dim: 30, blur: 0, mb: "", ct: [], light: {}, dark: {} };
  for (const [k] of LP_KEYS) { r[k] = ""; r["a" + k] = ""; }
  if (!o || typeof o !== "object") return r;
  const txt = (v: any, n: number) => (typeof v === "string" ? v.replace(/[<>]/g, "").trim().slice(0, n) : "");
  for (const [k, n] of LP_KEYS) { r[k] = txt(o[k], n); r["a" + k] = txt(o["a" + k], n); }
  r.mb = txt(o.mb, 40);                                   // footer: "Made by" + this name
  r.ct = (Array.isArray(o.ct) ? o.ct : []).slice(0, 6).map((c: any) => ({ t: ["wa", "tg", "ms", "ig", "fb", "li", "mail", "tel", "link"].includes(c?.t) ? c.t : "wa", v: txt(c?.v, 200) }));
  const lg = txt(o.logo, 24);
  r.logo = /^i:[a-z0-9]{1,20}$/.test(lg) || lg === "img" ? lg : Array.from(lg).slice(0, 2).join("");
  const rad = Math.round(Number(o.rad)); if (isFinite(rad) && rad >= 6 && rad <= 32) r.rad = rad;
  if (o.mode === "light") r.mode = "light";
  if (typeof o.vid === "string" && /^bg-\d{6,16}\.(mp4|webm|mov)$/.test(o.vid)) r.vid = o.vid;
  if (o.vend === "stop") r.vend = "stop";
  else if (o.vend === "image") r.vend = "image";
  if (o.bgm === "image") r.bgm = "image"; else if (o.bgm === "video" && r.vid) r.bgm = "video";
  const dim = Math.round(Number(o.dim)); if (isFinite(dim) && dim >= 0 && dim <= 70) r.dim = dim;
  const blur = Math.round(Number(o.blur)); if (isFinite(blur) && blur >= 0 && blur <= 12) r.blur = blur;
  for (const m of ["light", "dark"]) {
    const u = o[m]; if (!u || typeof u !== "object") continue;
    for (const k of ["bg1", "bg2", "card", "acc"]) if (HEX.test(u[k] || "")) r[m][k] = u[k];
  }
  return r;
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  let b: any; try { b = await req.json(); } catch { return err("Bad request"); }

  // ---------- public: sign-up request ----------
  if (b.action === "signup") {
    const username = String(b.username || "").trim(), password = String(b.password || ""), phone = keepPhone(b.phone);
    if (username.length < 2 || username.length > 40) return err("Choose a username of 2 to 40 characters.");
    if (password.length < 4) return err("Use a password of 4+ characters.");
    if (phone && phone.replace(/\D/g, "").length < 7) return err("Enter a valid phone number, or leave it empty.");
    const k = String(b.k || "");
    const { data: cu, error } = await sb.auth.admin.createUser({
      email: await mailOf(username), password: pad(password), email_confirm: true, ban_duration: BLOCK,
      user_metadata: { username, phone, rec: String(b.rec || ""), status: "pending", sk: k.length >= 16 ? await sha(k) : "" },
    });
    if (error) return err(/already|registered|exists/i.test(error.message) ? "This username is already taken." : "Could not create the request.");
    await wa(ADMIN_PHONE, T_REQUEST, username);
    return out({ ok: true, id: cu?.user?.id });
  }

  // ---------- public: the waiting page asks "approved yet?" (needs the secret only that browser knows) ----------
  if (b.action === "wait") {
    const k = String(b.k || ""), wid = String(b.id || "");
    if (k.length < 16 || !wid) return err("Bad request");
    const { data: wu } = await sb.auth.admin.getUserById(wid);
    const w = wu?.user;
    if (!w) return out({ state: "gone" });
    if (!w.user_metadata?.sk || w.user_metadata.sk !== await sha(k)) return out({ state: "none" });
    return out({ state: w.user_metadata?.status === "pending" ? "pending" : "approved" });
  }

  // ---------- public: the look of the sign-in page (nothing secret in it) ----------
  if (b.action === "login_get") {
    const res = await cached("login_get", 45, async () => {
      const aid = await findAdminId();
      if (!aid) return { login: null };
      const { data: au } = await sb.auth.admin.getUserById(aid);
      const lk = au?.user?.user_metadata?.loginui;
      let bgv = "";
      try { const { data: bg } = await sb.from("login_bg").select("updated_at").eq("id", "main").maybeSingle(); bgv = bg?.updated_at || ""; } catch (_) { /* table not created yet */ }
      let logov = "";
      try { const { data: lg } = await sb.from("login_bg").select("updated_at").eq("id", "logo").maybeSingle(); logov = lg?.updated_at || ""; } catch (_) { /* table not created yet */ }
      return { login: lk ? cleanLogin(lk) : null, bgv, logov };
    });
    return out(res);
  }

  // ---------- public: the round icon picture on the sign-in page (stored in the same table, row "logo") ----------
  if (b.action === "login_logo_get") {
    const { data: lg, error } = await sb.from("login_bg").select("d,updated_at").eq("id", "logo").maybeSingle();
    if (error) return err("The background table is missing. Run login-bg.sql once in Supabase, SQL Editor.", 500);
    return out({ d: lg?.d || "", v: lg?.updated_at || "" });
  }

  // ---------- public: the sign-in page's background picture (one small picture, only downloaded when it changed) ----------
  if (b.action === "login_bg_get") {
    const { data: bg, error } = await sb.from("login_bg").select("d,updated_at").eq("id", "main").maybeSingle();
    if (error) return err("The background table is missing. Run login-bg.sql once in Supabase, SQL Editor.", 500);
    return out({ d: bg?.d || "", v: bg?.updated_at || "" });
  }

  // ---------- any signed-in user: the admin's exercise pictures, for new accounts ----------
  const jwt0 = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (b.action === "gym_tpl") {
    const { data: gu } = await sb.auth.getUser(jwt0);
    if (!gu?.user) return err("Sign in first.", 401);
    if (!adminId) {
      const want = await mailOf(ADMIN_USERNAME);
      for (let page = 1; page <= 20 && !adminId; page++) {
        const { data: lu } = await sb.auth.admin.listUsers({ page, perPage: 1000 });
        const f = lu?.users?.find((x: any) => String(x.email).toLowerCase() === want);
        if (f) adminId = f.id;
        if (!lu || lu.users.length < 1000) break;
      }
    }
    if (!adminId) return out({ fresh: false });
    // only brand-new accounts (nothing saved yet) get the admin's starting gym and apps
    const { data: mine } = await sb.from("hub").select("id").eq("user_id", gu.user.id).limit(1);
    if (mine && mine.length) return out({ fresh: false });
    const { data: base } = await sb.from("hub").select("id,data").eq("user_id", adminId).in("id", ["gym", "core"]);
    let gym: any = null, appGroups: any = null;
    (base || []).forEach((r: any) => { try { const o = JSON.parse(r.data?.j || "{}"); if (r.id === "gym") gym = o; if (r.id === "core") appGroups = o.appGroups; } catch (_) { /* skip */ } });
    const { data: rows } = await sb.from("hub").select("id,data").eq("user_id", adminId).like("id", "img-%");
    const imgs: Record<string, string> = {};
    (rows || []).forEach((r: any) => { try { const d = JSON.parse(r.data?.j || "{}").d; if (d) imgs[String(r.id).slice(4)] = d; } catch (_) { /* skip */ } });
    return out({ fresh: true, gym, appGroups, imgs });
  }

  // ---------- any signed-in user: the colors the admin chose for everyone ----------
  if (b.action === "look_get") {
    const { data: lu } = await sb.auth.getUser(jwt0);
    if (!lu?.user) return err("Sign in first.", 401);
    const res = await cached("look_get", 60, async () => {
      const aid = await findAdminId();
      if (!aid) return { look: null };
      const { data: au } = await sb.auth.admin.getUserById(aid);
      const lk = au?.user?.user_metadata?.look;
      return { look: lk ? cleanLook(lk) : null };
    });
    return out(res);
  }

  // ---------- any signed-in user: the exercise picture library (the admin uploads it, everyone can read it) ----------
  if (b.action === "plib_meta" || b.action === "plib_get") {
    const { data: pu } = await sb.auth.getUser(jwt0);
    if (!pu?.user) return err("Sign in first.", 401);
    if (b.action === "plib_meta") {
      let cats: Record<string, { n: number; v: string }> = {};
      try {
        cats = await cached("plib_meta", 60, async () => {
          const o: Record<string, { n: number; v: string }> = {};
          await Promise.all(PL_CATS.map(async (c) => {
            const { data, count, error } = await sb.from("pic_lib").select("updated_at", { count: "exact" }).eq("cat", c).order("updated_at", { ascending: false }).limit(1);
            if (error) throw error;
            o[c] = { n: count ?? 0, v: (count ?? 0) + ":" + (data?.[0]?.updated_at || "") };
          }));
          return o;
        });
      } catch (e) {
        console.error(e);
        return err("The picture table is missing or not readable. Run pic-lib.sql once in Supabase, SQL Editor.", 500);
      }
      return out({ cats });
    }
    const cat = String(b.cat || ""), from = Math.max(0, Math.floor(Number(b.from) || 0));
    if (!PL_CATS.includes(cat)) return err("Unknown folder.");
    const { data, error } = await sb.from("pic_lib").select("id,name,d").eq("cat", cat).order("name").order("id").range(from, from + PL_PAGE - 1);
    if (error) return err("Could not load the pictures. Run pic-lib.sql once in Supabase, SQL Editor.", 500);
    const items = (data || []).map((r: any) => ({ id: r.id, n: r.name, d: r.d }));
    return out({ items, next: items.length === PL_PAGE ? from + PL_PAGE : null });
  }

  // ---------- any signed-in user: "I opened the app" (his own login time and last open, online or offline) ----------
  // The client never sends this while the admin is looking inside his account, so the admin's visits are not counted.
  if (b.action === "ping") {
    const { data: pu } = await sb.auth.getUser(jwt0);
    const pr = pu?.user;
    if (!pr) return err("Sign in first.", 401);
    if (pr.user_metadata?.status === "pending") return out({ ok: true });
    // "bye" = the page is being closed or left (the admin going back from a client's account sends it too): it must never register a device or count as an open
    if (b.bye === true) return out({ ok: true });
    const now = Date.now();
    // this device: was it signed out by the admin? then it is not counted, it just learns it must leave
    const did = DID.test(String(b.dev || "")) ? String(b.dev) : "";
    // the admin's own device right after he opened this account from Control: not a device, not a login, not a visit
    const im = pr.user_metadata?.imp;
    if (did && im && im.dev === did && now - (Date.parse(im.at || "") || 0) < 6 * 36e5) return out({ ok: true });
    if (b.ka !== undefined && isKicked(pr.user_metadata, did, b.ka, b.kd)) return out({ ok: true, kicked: true });
    let devPatch: any = null;
    if (did) {
      const devs = devsOf(pr.user_metadata);
      if (b.out === true) delete devs[did];                     // the user signed out by himself
      else {
        const o = devs[did] || {}, iso = new Date(now).toISOString();
        devs[did] = { n: String(b.dn || o.n || "Device").replace(/[<>]/g, "").slice(0, 60), c: String(b.dc !== undefined ? b.dc : (o.c || "")).replace(/[<>]/g, "").trim().slice(0, 30), at: iso, li: b.login === true ? iso : (o.li || iso) };
      }
      devPatch = tidyDevs(devs, now);
    }
    if (b.out === true) {
      if (devPatch) await sb.auth.admin.updateUserById(pr.id, { user_metadata: { devs: devPatch } });
      return out({ ok: true });
    }
    // heartbeat: "this device has the app open right now" (the client sends it every 2 minutes while the page is visible)
    if (b.hb === true) {
      if (!devPatch && now - (Date.parse(pr.user_metadata?.hb_at || "") || 0) < 60000) return out({ ok: true });   // already recorded a moment ago
      const hp: any = { hb_at: new Date(now).toISOString() };
      if (devPatch) hp.devs = devPatch;
      const { error: he } = await sb.auth.admin.updateUserById(pr.id, { user_metadata: hp });
      if (he) return err("Could not save.", 500);
      return out({ ok: true });
    }
    let opened = Number(b.opened);
    if (!isFinite(opened) || opened > now + 300000 || opened < now - 90 * 864e5) opened = now;
    const prev = Date.parse(pr.user_metadata?.seen_at || "") || 0;
    const patch: any = {};
    if (opened >= prev) { patch.seen_at = new Date(opened).toISOString(); patch.seen_mode = b.mode === "offline" ? "offline" : "online"; }
    if (b.login === true) patch.login_at = new Date(now).toISOString();
    // opens per day: counted once per open (fresh), on the user's own local day
    if (b.fresh === true && /^\d{4}-\d{2}-\d{2}$/.test(String(b.day || ""))) {
      const day = String(b.day), cur = String(pr.user_metadata?.opens_day || "");
      if (day === cur) { patch.opens_n = (Number(pr.user_metadata?.opens_n) || 0) + 1; patch.opens_day = day; }
      else if (day > cur) { patch.opens_n = 1; patch.opens_day = day; }
    }
    if (opened >= prev) patch.hb_at = new Date(now).toISOString();
    if (devPatch) patch.devs = devPatch;
    if (!Object.keys(patch).length) return out({ ok: true });
    const { error } = await sb.auth.admin.updateUserById(pr.id, { user_metadata: patch }); // Supabase merges user_metadata
    if (error) return err("Could not save.", 500);
    return out({ ok: true });
  }

  // ---------- admin only ----------
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: me } = await sb.auth.getUser(jwt);
  if (!me?.user || me.user.email !== await mailOf(ADMIN_USERNAME)) return err("Admins only.", 403);

  if (b.action === "list") {
    const all: any[] = [];
    for (let page = 1; page <= 50; page++) {   // every account, 1000 at a time
      const { data, error } = await sb.auth.admin.listUsers({ page, perPage: 1000 });
      if (error) return err("Could not load accounts.", 500);
      all.push(...data.users);
      if (data.users.length < 1000) break;
    }
    const users = (await Promise.all(all.map(async (u: any) => {
      const rec = u.user_metadata?.rec || "";
      const dec = await unescrow(rec);
      return {
      id: u.id, username: u.user_metadata?.username || "(unknown)", phone: u.user_metadata?.phone || "",
      pending: u.user_metadata?.status === "pending", admin: u.id === me.user!.id,
      created: u.created_at, loginAt: u.user_metadata?.login_at || null, seenAt: u.user_metadata?.seen_at || null, seenMode: u.user_metadata?.seen_mode || "",
      hbAt: u.user_metadata?.hb_at || null, opensDay: u.user_metadata?.opens_day || "", opensN: Number(u.user_metadata?.opens_n) || 0,
      rec, pw: dec.pw || "", pwWhy: dec.pw ? "" : (dec.why || ""),
      devices: Object.entries(tidyDevs(devsOf(u.user_metadata), Date.now())).map(([k, v]: [string, any]) => ({ id: k, n: v.n || "Device", at: v.at, li: v.li || v.at })),
    };
    }))).sort((a: any, c: any) => (c.pending ? 1 : 0) - (a.pending ? 1 : 0) || a.created.localeCompare(c.created));
    return out({ users });
  }

  // admin saves the shared look (Supabase merges user_metadata, so only `look` changes)
  if (b.action === "look_set") {
    dropMemo();
    const { error } = await sb.auth.admin.updateUserById(me.user.id, { user_metadata: { look: cleanLook(b.look) } });
    if (error) return err("Could not save the colors.", 500);
    return out({ ok: true });
  }

  // admin saves the look of the sign-in page for everyone (only `loginui` changes)
  if (b.action === "login_set") {
    dropMemo();
    const { error } = await sb.auth.admin.updateUserById(me.user.id, { user_metadata: { loginui: cleanLogin(b.login) } });
    if (error) return err("Could not save the login page.", 500);
    return out({ ok: true });
  }

  // admin: the sign-in page's background picture
  if (b.action === "login_bg_set") {
    dropMemo();
    const d = String(b.d || "");
    if (!/^data:image\/(jpeg|png|webp);base64,/.test(d) || d.length >= 600000) return err("Use a smaller picture (jpg, png or webp).");
    const v = new Date().toISOString();
    const { error } = await sb.from("login_bg").upsert({ id: "main", d, updated_at: v });
    if (error) return err("Could not save the picture. Run login-bg.sql once in Supabase, SQL Editor.", 500);
    return out({ ok: true, v });
  }
  if (b.action === "login_bg_del") {
    dropMemo();
    const { error } = await sb.from("login_bg").delete().eq("id", "main");
    if (error) return err("Could not remove the picture.", 500);
    return out({ ok: true });
  }

  // admin: the round icon picture of the sign-in page
  if (b.action === "login_logo_set") {
    dropMemo();
    const d = String(b.d || "");
    if (!/^data:image\/(jpeg|png|webp);base64,/.test(d) || d.length >= 300000) return err("Use a smaller picture (jpg, png or webp).");
    const v = new Date().toISOString();
    const { error } = await sb.from("login_bg").upsert({ id: "logo", d, updated_at: v });
    if (error) return err("Could not save the picture. Run login-bg.sql once in Supabase, SQL Editor.", 500);
    return out({ ok: true, v });
  }
  if (b.action === "login_logo_del") {
    dropMemo();
    const { error } = await sb.from("login_bg").delete().eq("id", "logo");
    if (error) return err("Could not remove the picture.", 500);
    return out({ ok: true });
  }

  // admin: exercise picture library (add / replace, rename, delete)
  if (b.action === "plib_put") {
    dropMemo();
    const cat = String(b.cat || "");
    if (!PL_CATS.includes(cat)) return err("Unknown folder.");
    const items = Array.isArray(b.items) ? b.items.slice(0, 12) : [];
    const rows: any[] = [];
    for (const it of items) {
      const iid = String(it?.id || ""), d = String(it?.d || "");
      if (!/^[a-z0-9]{3,24}$/.test(iid)) return err("Bad picture id.");
      if (d.length > 600000 || !PL_IMG.test(d)) return err("A picture is not a valid image, or it is too big.");
      rows.push({ id: iid, cat, name: String(it?.n || "").slice(0, 120), d, updated_at: new Date().toISOString() });
    }
    if (!rows.length) return err("Nothing to save.");
    const { count } = await sb.from("pic_lib").select("id", { count: "exact", head: true }).eq("cat", cat);
    if ((count ?? 0) + rows.length > PL_MAX + 12) return err("This folder is full (" + PL_MAX + " pictures).");
    const { error } = await sb.from("pic_lib").upsert(rows, { onConflict: "id" });
    if (error) return err("Could not save the pictures: " + error.message, 500);
    return out({ ok: true, n: rows.length });
  }
  if (b.action === "plib_ren") {
    dropMemo();
    const { error } = await sb.from("pic_lib").update({ name: String(b.name || "").slice(0, 120), updated_at: new Date().toISOString() }).eq("id", String(b.id || ""));
    if (error) return err("Could not rename.", 500);
    return out({ ok: true });
  }
  if (b.action === "plib_del") {
    dropMemo();
    if (Array.isArray(b.ids) && b.ids.length) {
      const { error } = await sb.from("pic_lib").delete().in("id", b.ids.slice(0, 500).map(String));
      if (error) return err("Could not delete.", 500);
    } else if (PL_CATS.includes(String(b.cat || ""))) {
      const { error } = await sb.from("pic_lib").delete().eq("cat", String(b.cat));
      if (error) return err("Could not delete.", 500);
    } else return err("Nothing to delete.");
    return out({ ok: true });
  }

  const id = String(b.id || "");
  const { data: tu } = await sb.auth.admin.getUserById(id);
  const u = tu?.user; if (!u) return err("Account not found.", 404);
  const meta = u.user_metadata || {};

  // admin opens a client's account: returns a one-time sign-in token (the client's password is untouched)
  if (b.action === "impersonate") {
    if (id === me.user.id) return err("You are already in this account.");
    if (meta.status === "pending") return err("This account is still waiting for approval.");
    const { data: lk, error: le } = await sb.auth.admin.generateLink({ type: "magiclink", email: u.email! });
    const tok = lk?.properties?.hashed_token;
    if (le || !tok) return err("Could not open this account.", 500);
    // remember the admin's device for a while: pings from it are not the client's own visits (never counted)
    const idv = DID.test(String(b.dev || "")) ? String(b.dev) : "";
    if (idv) await sb.auth.admin.updateUserById(id, { user_metadata: { imp: { dev: idv, at: new Date().toISOString() } } });
    return out({ ok: true, token_hash: tok });
  }

  // admin signs devices out of an account WITHOUT deleting it (dev = one device id, empty = every device)
  if (b.action === "kick") {
    if (id === me.user.id) return err("The admin account cannot be signed out from here.");
    const now = Date.now(), iso = new Date(now).toISOString(), dev = String(b.dev || "");
    const patch: any = {};
    if (dev) {
      if (!DID.test(dev)) return err("Unknown device.");
      const kick: any = { ...(meta.kick || {}) };
      kick[dev] = iso;
      const cut = now - 90 * 864e5;
      for (const k of Object.keys(kick)) if (Date.parse(kick[k]) < cut) delete kick[k];
      const devs = devsOf(meta); delete devs[dev];
      patch.kick = kick; patch.devs = devs;
    } else { patch.kall = now; patch.kick = {}; patch.devs = {}; }
    const { error } = await sb.auth.admin.updateUserById(id, { user_metadata: patch });
    if (error) return err("Could not sign out: " + error.message, 500);
    return out({ ok: true });
  }

  // admin copies the video backgrounds (files + settings) of one account into another one.
  // Needed because the storage rules only let each user touch his own folder, so the browser cannot do it.
  // from = source account id (empty = the admin's own account). keys = optional list: exact key ("tab-road") or prefix ending in "-" ("gp-").
  if (b.action === "vbg_copy") {
    const from = /^[0-9a-f-]{36}$/i.test(String(b.from || "")) ? String(b.from) : me.user.id;
    if (from === id) return out({ ok: true, n: 0 });
    const store = sb.storage.from("vbg");
    const safe = (k: string) => k.replace(/[^A-Za-z0-9_-]/g, "_");
    const rd = async (uid: string) => {
      const { data } = await store.download(uid + "/cfg.json");
      if (!data) return {} as Record<string, any>;
      try { return (JSON.parse(await data.text()) || {}) as Record<string, any>; } catch { return {} as Record<string, any>; }
    };
    const pre: string[] | null = Array.isArray(b.keys) ? b.keys.slice(0, 60).map(String) : null;
    const want = (k: string) => !pre || pre.some((p) => (p.endsWith("-") ? k.startsWith(p) : k === p));
    const src = await rd(from), dst = await rd(id), now = Date.now();
    let n = 0, found = 0;
    const bad: string[] = [];
    for (const k of Object.keys(src)) {
      const e = src[k];
      if (!e || e.del || !e.at || !want(k)) continue;
      found++;
      const to = id + "/" + safe(k) + "." + e.at;
      const { error: ce } = await store.copy(from + "/" + safe(k) + "." + e.at, to);
      if (ce && !/exist|duplicate/i.test(String(ce.message || ce))) { console.error("vbg copy", k, ce); bad.push(k + ": " + String(ce.message || ce).slice(0, 80)); continue; }  // source file missing: skip it and report it
      const old = dst[k];
      if (old && old.at && String(old.at) !== String(e.at)) await store.remove([id + "/" + safe(k) + "." + old.at]);
      dst[k] = { ...e, ct: now };   // ct newer than anything on his devices, so every device downloads the new video
      n++;
    }
    if (n) {
      const { error: ue } = await store.upload(id + "/cfg.json", new Blob([JSON.stringify(dst)], { type: "application/json" }), { upsert: true, contentType: "application/json" });
      if (ue) return err("Could not save the video settings: " + ue.message, 500);
    }
    // a short reason the admin can read when nothing (or not everything) was copied
    const note = found === 0
      ? (Object.keys(src).length ? "the source account has no video for this tab" : "the source account has no saved video settings")
      : (bad.length ? "could not copy " + bad.join("; ") : "");
    return out({ ok: true, n, found, note });
  }

  if (b.action === "approve") {
    const { error } = await sb.auth.admin.updateUserById(id, { ban_duration: "none", user_metadata: { ...meta, status: "active" } });
    if (error) return err("Could not approve.", 500);
    await wa(meta.phone, T_APPROVED, meta.username || "");
    return out({ ok: true });
  }

  if (b.action === "update") {
    const patch: any = { user_metadata: { ...meta } };
    const nu = String(b.username ?? "").trim(), np = String(b.password ?? ""), ph = String(b.phone ?? "").trim();
    if (nu && nu !== meta.username) {
      if (id === me.user.id) return err("The admin username cannot be changed.");
      patch.email = await mailOf(nu); patch.user_metadata.username = nu; patch.user_metadata.rec = "";
    }
    if (ph) patch.user_metadata.phone = keepPhone(ph);
    // changing a password bumps pwv: every other device signed in to this account notices and asks for the new password
    let pwv = 0;
    if (np) { if (np.length < 4) return err("Use a password of 4+ characters."); patch.password = pad(np); patch.user_metadata.rec = await escrow(patch.user_metadata.username || meta.username || "", np); pwv = Date.now(); patch.user_metadata.pwv = pwv; }
    const { error } = await sb.auth.admin.updateUserById(id, patch);
    if (error) return err(/already|registered|exists/i.test(error.message) ? "This username is already taken." : "Could not save.", 400);
    return out({ ok: true, pwv });
  }

  if (b.action === "delete") {
    if (id === me.user.id) return err("You cannot delete the admin account.");
    await sb.from("hub").delete().eq("user_id", id);
    const { error } = await sb.auth.admin.deleteUser(id);
    if (error) return err("Could not delete.", 500);
    return out({ ok: true });
  }
  return err("Bad request");
});

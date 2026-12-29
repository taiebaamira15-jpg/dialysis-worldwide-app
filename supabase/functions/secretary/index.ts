// Dialysis Worldwide – "secretary": for every new patient email it prepares everything and asks the owner on Telegram.
//  1. new row in records/emails (Database trigger run_secretary) → read the email (Gemini), link/create the patient,
//     suggest a centre, prepare a draft invoice, write the reply from the Reply library → Telegram message with buttons.
//  2. Telegram button (webhook): ✅ Confirm = send reply + invoice to the patient and send the patient to the centre,
//     or only one of them, choose another centre, or ignore. Replying to the Telegram message with text replaces the draft.
//  3. From the app (owner): link Telegram, send a test, process one email again.
// Secrets: TELEGRAM_BOT_TOKEN (required), GEMINI_API_KEY (optional, better summaries), HOSTINGER_IMAP_PASSWORD (sending).
// Verify JWT must be OFF for this function (Telegram calls it); it checks every caller itself.
import nodemailer from "npm:nodemailer@6";
import { Buffer } from "node:buffer";
import MailComposer from "npm:nodemailer@6/lib/mail-composer/index.js";
import { ImapFlow } from "npm:imapflow@1";
import { createClient } from "npm:@supabase/supabase-js@2";
import { jsPDF } from "npm:jspdf@2.5.2";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_SECRET_KEY"))!;
const sb = createClient(SB_URL, SERVICE, { auth: { persistSession: false } });
const OWNER = "c6049114-f6d2-4b79-9862-5b4171810d3a";
const APP = "https://taiebaamira15-jpg.github.io/dialysis-worldwide-app/";
const env = (k: string, d = "") => Deno.env.get(k) || d;
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,}$/i;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
const nowISO = () => new Date().toISOString();
const later = (p: Promise<unknown>) => { const w = (globalThis as any).EdgeRuntime; p.catch((e) => console.error(e)); if (w?.waitUntil) w.waitUntil(p); };

// ---------- records ----------
async function getDoc(collection: string, id: string) {
  const { data } = await sb.from("records").select("data").eq("collection", collection).eq("id", id).maybeSingle();
  return data?.data || null;
}
async function put(collection: string, id: string, data: unknown) {
  const { error } = await sb.from("records").upsert({ collection, id, data, owner: OWNER, updated_at: nowISO() });
  if (error) throw new Error(`save ${collection}/${id}: ${error.message}`);
}
async function merge(collection: string, id: string, patch: Record<string, unknown>) {
  const cur = (await getDoc(collection, id)) || {};
  const next = { ...cur, ...patch }; await put(collection, id, next); return next;
}
async function list(collection: string) {
  const { data } = await sb.from("records").select("id,data").eq("collection", collection);
  return (data || []).map((r: any) => ({ id: r.id, ...r.data }));
}
const rid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 16);

// ---------- Telegram ----------
const TOKEN = env("TELEGRAM_BOT_TOKEN");
async function tg(method: string, body: Record<string, unknown>) {
  if (!TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is not set in Supabase → Edge Functions → Secrets.");
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description || r.status}`);
  return j.result;
}
async function hookSecret() {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("dw-secretary:" + TOKEN)));
  return [...h].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}

// ---------- callers ----------
function isServer(req: Request) {
  const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!jwt) return false;
  if (jwt === SERVICE) return true;
  try { return JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).role === "service_role"; } catch { return false; }
}
async function isAdmin(req: Request) {
  const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!jwt) return false;
  const { data } = await sb.auth.getUser(jwt);
  const u = data?.user; if (!u) return false;
  if (u.id === OWNER) return true;
  const { data: m } = await sb.from("team_members").select("role,status").eq("user_id", u.id).maybeSingle();
  return m?.status === "active" && m?.role === "admin";
}

// ---------- helpers shared with the app ----------
const SITES: Record<string, { name: string; domain: string; country: string }> = {
  TN: { name: "Dialyse Tunisie", domain: "dialysetunisie.com", country: "Tunisia" },
  TR: { name: "Dialysis Turkey", domain: "dialysisturkey.com", country: "Turkey" },
  MA: { name: "Dialysis Morocco", domain: "", country: "Morocco" },
};
let ST: any = {}; // settings/main of the current run
const siteSet = (k: string) => (ST.sites || {})[k] || {};
const siteName = (k: string) => siteSet(k).name || SITES[k]?.name || k;
const money = (n: unknown, c?: string) => (Number(n) || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " " + (c || "EUR");
const fmtDate = (d?: string) => { if (!d) return "—"; const x = new Date(d.length === 10 ? d + "T12:00:00Z" : d); return isNaN(+x) ? d : x.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }); };
const today = () => new Date().toISOString().slice(0, 10);
const DAYN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const invTotal = (inv: any) => (inv.items || []).reduce((a: number, i: any) => a + (Number(i.qty) || 0) * (Number(i.unit) || 0), 0);
function sessionsFor(p: any) { if (!p.arrival || !p.departure) return 0; const days = (+new Date(p.departure) - +new Date(p.arrival)) / 864e5; if (days <= 0) return 0; return Math.max(1, Math.round(days / 7 * (Number(p.perWeek) || 3))); }
const norm = (s: unknown) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").trim();
function fillTemplate(t: string, site: string) {
  const s = siteSet(site);
  return t.replaceAll("{site}", siteName(site)).replaceAll("{price}", s.price ? money(s.price, s.currency) : "[price per session]")
    .replaceAll("{email}", s.email || "[contact email]").replaceAll("{phone}", s.phone || "[phone / WhatsApp]").replaceAll("{website}", s.domain || SITES[site]?.domain || "");
}
function guessLang(e: any) {
  const stored = String(e.language || "").toLowerCase().slice(0, 2);
  const t = (String(e.subject || "") + " " + String(e.body || "").slice(0, 2000)).replace(/dialyse ?tunisie|dialysetunisie\.com|dialysis ?turkey/gi, " ");
  const ar = (t.match(/[\u0600-\u06FF]/g) || []).length, lat = (t.match(/[a-zA-Z]/g) || []).length;
  if (ar > 20 && ar > lat * 0.3) return "ar";
  const cnt = (rx: RegExp) => (t.match(rx) || []).length;
  const fr = cnt(/\b(bonjour|merci|je|vous|nous|est|pour|avec|les|des|une|séances?|dialyse|madame|monsieur|cordialement|souhaite)\b/gi);
  const en = cnt(/\b(hello|hi|dear|thank|thanks|the|and|is|are|for|with|you|your|we|please|would|sessions?|regards)\b/gi);
  const de = cnt(/\b(hallo|guten|danke|ich|bitte|sehr|geehrte|und|nicht|wir|ihre?)\b/gi);
  const best = ([["fr", fr], ["en", en], ["de", de]] as [string, number][]).sort((a, b) => b[1] - a[1])[0];
  if (best[1] >= 3) return best[0];
  if (["fr", "en", "ar", "de"].includes(stored)) return stored;
  return ar ? "ar" : "en";
}
const TPL_RX = {
  received: /(ci-?joint|pi[eè]ces? jointes?|en pi[eè]ce jointe|veuillez trouver|vous trouverez|attached|attachment|please find|enclosed|مرفق|المرفقة|في المرفق)/i,
  price: /(prix|tarif|co[uû]t|combien|price|cost|how much|fees?\b|rates?\b|سعر|ثمن|تكلفة|أسعار|كم)/i,
  transport: /(transport|taxi|navette|transfert|transfer|pick ?-?up|shuttle|chauffeur|نقل|توصيل)/i,
  news: /(des nouvelles|o[uù] en est|avez-vous eu|toujours en attente|any news|any update|update on my|still waiting|هل من جديد|أي جديد)/i,
};
const TPL_PITCH = /(\bSEO\b|web ?design|website (redesign|development)|intelligent website|AI-driven|growth|backlinks?|ranking|leads? generation|marketing|google (ads|maps)|monthly grocery|d[ée]panneur|our (agency|team) can|guest post|rank (higher|on google))/i;
function tplUses(e: any, p: any) {
  const txt = (e.subject || "") + "\n" + (e.body || "");
  if (p && ["confirmed", "treatment"].includes(p.stage)) return ["confirmed"];
  if (p && p.sentToCentre && !p.centreReply && (TPL_RX.news.test(txt) || p.stage === "quote")) return ["pending"];
  const uses: string[] = [];
  if (TPL_RX.received.test(txt) && (e.kind === "application" || p)) uses.push("received");
  else if (e.kind === "application" || !TPL_RX.price.test(txt)) uses.push("documents");
  if (TPL_RX.price.test(txt) && !uses.includes("received")) uses.push("price");
  if (TPL_RX.transport.test(txt)) uses.push("transport");
  return uses;
}
let REPLIES: any[] = [];
function tplFind(site: string, use: string, lang: string) {
  const L = String(lang || "en").toUpperCase(), l = REPLIES.filter((r) => r.use === use && (r.site || "TN") === site);
  return l.find((r) => String(r.lang).toUpperCase() === L) || l.find((r) => String(r.lang).toUpperCase() === (L === "AR" ? "FR" : "EN")) || l.find((r) => String(r.lang).toUpperCase() === "FR") || l[0];
}
const okName = (n: unknown) => /^[\p{L}\p{M}' .-]{2,50}$/u.test(String(n || "").trim()) && !/[.@]\S/.test(String(n)) && !/(team|équipe|equipe|support|service|info|contact|secr[eé]tariat|noreply|admin|website form)/i.test(String(n));
function tplFill(body: string, e: any, p: any, lang: string) {
  const s = siteSet(e.site), TC = ({ fr: "[à confirmer]", en: "[to confirm]", ar: "[للتأكيد]" } as any)[lang] || "[to confirm]";
  const loc = ({ fr: "fr-FR", en: "en-GB", ar: "ar-TN" } as any)[lang] || "en-GB";
  const fd = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString(loc, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const name = [p?.name, String(e.fromName || "").replace(/\s*\(website form\)\s*$/i, "")].find(okName) || "";
  const c = p?.center ? (ST.centers || []).find((x: any) => x.name === p.center) || {} : {};
  const dates = p?.arrival && p?.departure ? (({ fr: `du ${fd(p.arrival)} au ${fd(p.departure)}`, en: `${fd(p.arrival)} to ${fd(p.departure)}`, ar: `من ${fd(p.arrival)} إلى ${fd(p.departure)}` } as any)[lang] || `${fd(p.arrival)} – ${fd(p.departure)}`) : TC;
  let times = TC;
  if (p && (p.time || (Array.isArray(p.days) && p.days.length))) {
    const DN = ({ fr: ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"], en: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"], ar: ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"] } as any)[lang] || DAYN;
    const ds = (Array.isArray(p.days) ? p.days : []).map((d: any) => DN[Number(d)]).join(lang === "ar" ? " و" : ", ");
    const tm = p.time || c.defaultTime || "";
    times = [ds, tm ? (({ fr: "à ", en: "at ", ar: "على الساعة " } as any)[lang] || "") + tm : "", p.hours ? "(" + p.hours + ")" : ""].filter(Boolean).join(" ") || TC;
  }
  const price = s.price ? money(s.price, s.currency) : TC;
  const map: [RegExp, string][] = [[/\[(Patient Name|اسم المريض)\]/g, name || TC], [/\[(Center Name|اسم المركز)\]/g, p?.center || TC], [/\[(City|المدينة)\]/g, p?.city || c.city || TC], [/\[(Dates|التواريخ)\]/g, dates], [/\[(Times|التوقيت)\]/g, times], [/\[(Price|السعر)\]/g, price]];
  let out = body; map.forEach(([rx, v]) => { out = out.replace(rx, v); });
  if (name) out = out.replace(/^Bonjour,/m, `Bonjour ${name},`).replace(/^Dear Patient,/m, `Dear ${name},`).replace(/^مرحباً،/m, `مرحباً ${name}،`);
  return fillTemplate(out, e.site);
}
function tplDraft(e: any, p: any) {
  if (!REPLIES.some((r) => r.use && (r.site || "TN") === e.site)) return "";
  const lang0 = p?.lang || guessLang(e), L = ["fr", "en", "ar"].includes(lang0) ? lang0 : "en";
  const parts = tplUses(e, p).map((u) => tplFind(e.site, u, L)).filter(Boolean).filter((r, i, a) => a.indexOf(r) === i);
  if (!parts.length) return "";
  const SIG = /^(Cordialement|Bien cordialement|Best regards|Kind regards|مع تحيات|فريق Dialyse|L'équipe|Dialyse Tunisie\.?$|Dialyse Tunisie Team)/;
  const blocks = parts.map((r: any) => { const lines = String(r.body).trim().split("\n"); const si = lines.findIndex((l) => SIG.test(l.trim())); return { head: lines[0], mid: lines.slice(1, si > 0 ? si : lines.length).join("\n").trim(), sig: si > 0 ? lines.slice(si).join("\n") : "" }; });
  const ASK = /(dates de séjour|vos dates|travel dates|destination and travel|destination ainsi que|تواريخ إقامتكم|بتاريخ الوصول والمغادرة)/i;
  const known = p && p.arrival && p.departure && p.city; let asked = false;
  blocks.forEach((b) => { b.mid = b.mid.split(/\n\n+/).filter((par) => { if (!ASK.test(par)) return true; if (known || asked) return false; asked = true; return true; }).join("\n\n"); });
  const last = blocks[blocks.length - 1];
  const text = [blocks[0].head, "", blocks.map((b) => b.mid).join("\n\n"), "", last.sig || blocks.find((b) => b.sig)?.sig || ""].join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return tplFill(text, e, p, L);
}
const INVOICE_LINE: Record<string, (n: number, t: string) => string> = {
  fr: (n, t) => `Vous trouverez ci-joint notre facture proforma pour ${n} séance${n > 1 ? "s" : ""} (total ${t}). Elle sera ajustée si vos dates ou le nombre de séances changent.`,
  en: (n, t) => `Please find attached our proforma invoice for ${n} session${n > 1 ? "s" : ""} (total ${t}). It will be adjusted if your dates or the number of sessions change.`,
  ar: (n, t) => `تجدون في المرفق فاتورة أولية لعدد ${n} جلسات (المجموع ${t}). سيتم تعديلها في حال تغيّر التواريخ أو عدد الجلسات.`,
};
function withInvoiceLine(text: string, lang: string, inv: any) {
  if (!inv) return text;
  const line = (INVOICE_LINE[lang] || INVOICE_LINE.en)(Number(inv.items?.[0]?.qty) || 0, money(invTotal(inv), inv.currency));
  const SIG = /\n\n(Cordialement|Bien cordialement|Best regards|Kind regards|مع تحيات|فريق Dialyse)/;
  return SIG.test(text) ? text.replace(SIG, (m) => `\n\n${line}${m}`) : `${text}\n\n${line}`;
}
const stripInvoiceLine = (text: string) => text.split("\n\n").filter((p) => !/(facture proforma|proforma invoice|فاتورة أولية)/i.test(p)).join("\n\n");

// ---------- Gemini (optional) ----------
const GAPI = "https://generativelanguage.googleapis.com/v1beta";
let gModels: string[] = [];
let gOk = "";            // last model that answered: tried first next time
const gBad = new Set<string>(); // models this key cannot use
async function gemini(prompt: string, opt: { parts?: any[]; budget?: number; smart?: boolean; temperature?: number } = {}) {
  const key = env("GEMINI_API_KEY"); if (!key) return null;
  if (!gModels.length) {
    const r = await fetch(`${GAPI}/models?pageSize=200&key=${key}`, { signal: AbortSignal.timeout(8000) }).catch(() => null); if (!r?.ok) return null;
    const names: string[] = ((await r.json()).models || []).filter((m: any) => (m.supportedGenerationMethods || []).includes("generateContent"))
      .map((m: any) => String(m.name).replace(/^models\//, "")).filter((n: string) => /flash/.test(n) && !/image|tts|audio|live|thinking|exp|preview|embed/.test(n));
    // fast first: flash-lite and 2.x flash answer in a few seconds; the newest models can take 30 s+
    const ver = (n: string) => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [, "0"])[1]!);
    const score = (n: string) => (/lite/.test(n) ? 50 : 0) + (ver(n) >= 2 && ver(n) < 3 ? 30 : 0) + ver(n) - (/-\d{3}$/.test(n) ? 1 : 0);
    gModels = names.sort((a, b) => score(b) - score(a));
    if (env("GEMINI_MODEL")) gModels.unshift(env("GEMINI_MODEL"));
  }
  const t0 = Date.now(), budget = opt.budget || 20000;
  // for chat: a full 2.x flash first (better writing), then the lite ones
  const order = (gOk ? [gOk, ...gModels.filter((n) => n !== gOk)] : gModels).filter((n) => !gBad.has(n));
  for (const m of order.slice(0, 3)) {
    if (Date.now() - t0 > budget - 2000) break;
    const r = await fetch(`${GAPI}/models/${m}:generateContent?key=${key}`, { method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(Math.max(3000, Math.min(12000, budget - (Date.now() - t0)))),
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }, ...(opt.parts || [])] }], generationConfig: { temperature: opt.temperature ?? 0.1, responseMimeType: "application/json" } }) }).catch((e) => { console.log("gemini", m, String(e)); return null; });
    console.log("gemini", m, r?.status, Date.now() - t0, "ms");
    if (r && (r.status === 404 || r.status === 400)) gBad.add(m);
    if (!r?.ok) continue;
    gOk = m;
    const t = (await r.json())?.candidates?.[0]?.content?.parts?.map((x: any) => x.text).join("") || "";
    try { return JSON.parse(t.replace(/^```(json)?|```$/g, "").trim()); } catch { continue; }
  }
  return null;
}
// Claude (optional): when ANTHROPIC_API_KEY is set, the chat uses Claude instead of Gemini (voice notes are still heard by Gemini first).
async function claude(prompt: string, budget = 28000) {
  const key = env("ANTHROPIC_API_KEY"); if (!key) return null;
  const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", signal: AbortSignal.timeout(budget),
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: env("CLAUDE_MODEL", "claude-sonnet-5-5"), max_tokens: 2500, messages: [{ role: "user", content: prompt + "\n\nReply with the JSON object only, no other text." }] }) }).catch((e) => { console.log("claude", String(e)); return null; });
  console.log("claude", r?.status);
  if (!r?.ok) { if (r) console.log("claude error", (await r.text()).slice(0, 300)); return null; }
  const txt = ((await r.json()).content || []).map((c: any) => c.text || "").join("");
  const s = txt.indexOf("{"), e = txt.lastIndexOf("}");
  try { return JSON.parse(txt.slice(s, e + 1)); } catch { return null; }
}
const MONTHS: Record<string, number> = { jan: 1, janv: 1, janvier: 1, january: 1, feb: 2, fev: 2, fevr: 2, fevrier: 2, february: 2, mar: 3, mars: 3, march: 3, apr: 4, avr: 4, avril: 4, april: 4, mai: 5, may: 5, jun: 6, juin: 6, june: 6, jul: 7, juil: 7, juillet: 7, july: 7, aug: 8, aout: 8, august: 8, sep: 9, sept: 9, septembre: 9, september: 9, oct: 10, octobre: 10, october: 10, nov: 11, novembre: 11, november: 11, dec: 12, decembre: 12, december: 12 };
function quickRead(e: any) {
  const raw = String(e.body || "") + "\n" + String(e.subject || "");
  const t = norm(raw.replace(/(\d)(er)\b/gi, "$1"));
  const out: any = {};
  // dates: "du 7 au 21 fevrier 2027", "from 7 to 21 february", "7 fevrier au 21 mars 2027", "7/02/2027 - 21/02/2027"
  const mon = "(" + Object.keys(MONTHS).sort((a, b) => b.length - a.length).join("|") + ")";
  const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const yearFor = (m: number, d: number, y?: string) => { if (y) return Number(y.length === 2 ? "20" + y : y); const now = new Date(); const ty = now.getUTCFullYear(); return new Date(Date.UTC(ty, m - 1, d)) < now ? ty + 1 : ty; };
  let m = t.match(new RegExp(`(\\d{1,2}) ${mon}? ?(?:au|a|to|until|till|-|jusqu au) (\\d{1,2}) ${mon}(?: (\\d{4}))?`));
  if (m) { const m2 = MONTHS[m[4]], m1 = m[2] ? MONTHS[m[2]] : m2; const y2 = yearFor(m2, +m[3], m[5]); const y1 = m1 > m2 ? y2 - 1 : y2; out.arrival = iso(y1, m1, +m[1]); out.departure = iso(y2, m2, +m[3]); }
  else { const n = raw.match(/(\d{1,2})[\/.](\d{1,2})[\/.](\d{2,4})\D{1,12}(\d{1,2})[\/.](\d{1,2})[\/.](\d{2,4})/); if (n) { const y = (s: string) => Number(s.length === 2 ? "20" + s : s); out.arrival = iso(y(n[3]), +n[2], +n[1]); out.departure = iso(y(n[6]), +n[5], +n[4]); } }
  if (out.arrival && !(out.departure > out.arrival)) { delete out.arrival; delete out.departure; }
  // city: any centre city named in the email
  const cities = [...new Set((ST.centers || []).filter((c: any) => (c.site || "TN") === e.site).map((c: any) => String(c.city || "")).filter(Boolean))] as string[];
  const extra = ["Hammamet", "Sousse", "Monastir", "Djerba", "Tunis", "Nabeul", "Mahdia", "Tozeur", "Tabarka", "Zarzis", "Sfax", "Bizerte", "Antalya", "Istanbul", "Alanya", "Bodrum", "Marmaris", "Izmir", "Fethiye", "Side", "Kemer"];
  const all = [...cities, ...extra.filter((x) => !cities.some((c) => norm(c) === norm(x)))].sort((a, b) => b.length - a.length);
  const hit = all.find((c) => { const n2 = norm(c).replace(/^grand /, ""); return n2.length > 2 && new RegExp(`\\b${n2}\\b`).test(t); });
  if (hit) out.city = hit;
  const ph = raw.match(/(\+|00)\s?\d[\d\s().-]{7,18}\d/); if (ph) out.phone = "+" + ph[0].replace(/^(\+|00)/, "").replace(/\D/g, "");
  const pw = t.match(/(\d) (?:fois|seances?|times|sessions?|dialyses?) (?:par|per|a la|a) (?:semaine|week)|(\d) ?x ?(?:par|per|\/) ?(?:semaine|week)/); if (pw) out.perWeek = Number(pw[1] || pw[2]);
  const hr = t.match(/\b([345])(?: ?h| heures?| hours?)\b/); if (hr) out.hours = hr[1] + " h";
  const nameM = raw.match(/[Jj]e m.?appelle ([A-ZÀ-Ý][\p{L}'-]+(?: [A-ZÀ-Ý][\p{L}'-]+){0,2})|[Mm]y name is ([A-Z][\p{L}'-]+(?: [A-Z][\p{L}'-]+){0,2})/u); if (nameM) out.name = nameM[1] || nameM[2];
  if (/fran[cç]ais|france/i.test(raw)) out.nationality = "French"; else if (/belg/i.test(raw)) out.nationality = "Belgian"; else if (/allemand|german|deutsch/i.test(raw)) out.nationality = "German";
  return out;
}
async function readEmail(e: any) {
  const prompt = `You are the secretary of a holiday-dialysis travel service (${siteName(e.site)}). Read this email and answer with JSON only:
{"summary":"1-2 short sentences in English for the owner: who, what they want, anything special (medical details, companion, questions)",
 "name":"patient's full name or \"\"","email":"","phone":"international format or \"\"","nationality":"in English or \"\"","lang":"fr|en|ar|de|it|other",
 "arrival":"YYYY-MM-DD or \"\"","departure":"YYYY-MM-DD or \"\"","perWeek":null,"hours":"3 h|3.5 h|4 h|4.5 h|5 h or \"\"","mode":"HD|HDF or \"\"",
 "city":"city where they stay or \"\"","hotel":"","transfer":"None|Taxi to/from sessions|Airport + sessions|Airport only or \"\"","isPatientRequest":true}
Today is ${today()}. Only what is written; never guess. isPatientRequest=false for offers, suppliers, spam, job applications.
FROM: ${e.fromName || ""} <${e.from || ""}>
SUBJECT: ${e.subject || ""}
${String(e.body || "").slice(0, 8000)}`;
  try { return await gemini(prompt); } catch (err) { console.error("gemini", err); return null; }
}
async function geminiReply(e: any, p: any) {
  const s = siteSet(e.site);
  const r = await gemini(`Write the reply email body (plain text) for ${siteName(e.site)}, a service organising holiday hemodialysis in ${SITES[e.site]?.country}. Same language as the patient. Warm, short. Use only these facts: price per session ${s.price ? money(s.price, s.currency) : "not set"}; contact ${s.email || ""} ${s.phone || ""}. Unknown facts → write [to confirm]. No medical advice. If it is a booking request, ask for: latest dialysis report, recent blood tests, hepatitis B/C and HIV serology, dialysis prescription, vascular access information, and their dates and city. Sign "${s.signature || "The " + siteName(e.site) + " team"}". Answer JSON {"reply":"..."}.
PATIENT EMAIL (from ${e.fromName || e.from}):\n${String(e.body || "").slice(0, 6000)}`).catch(() => null);
  return r?.reply ? String(r.reply) : "";
}

// ---------- centre suggestion ----------
async function partnerCentres() {
  const { data } = await sb.from("centre_users").select("centre,status").neq("status", "removed");
  return [...new Set((data || []).map((x: any) => x.centre))];
}
function suggestCentres(site: string, city: string, partners: string[]) {
  const all = (ST.centers || []).filter((c: any) => (c.site || "TN") === site);
  const nc = norm(city);
  const inCity = nc ? all.filter((c: any) => { const x = norm(c.city); return x && (x === nc || x.includes(nc) || nc.includes(x)); }) : [];
  const rank = (c: any) => (partners.includes(c.name) ? 0 : 1);
  const pool = [...inCity].sort((a, b) => rank(a) - rank(b)).slice(0, 5);
  const out = pool.map((c: any) => ({ name: c.name, city: c.city || "", phone: c.phone || "", partner: partners.includes(c.name), inCity: true }));
  for (const pn of partners) { const c = all.find((x: any) => x.name === pn); if (c && !pool.includes(c)) out.push({ name: c.name, city: c.city || "", phone: c.phone || "", partner: true, inCity: false }); }
  return out.slice(0, 7);
}

// ---------- invoice ----------
function nextNumber(site: string, invoices: any[]) {
  const y = new Date().getFullYear(), pre = `DW-${site}-${y}-`;
  const n = invoices.filter((i) => String(i.number || "").startsWith(pre)).map((i) => parseInt(String(i.number).slice(pre.length)) || 0);
  return pre + String((n.length ? Math.max(...n) : 0) + 1).padStart(4, "0");
}
async function invoicePdf(inv: any, p: any): Promise<{ filename: string; content: Buffer }> {
  const d = new jsPDF({ unit: "mm", format: "a4" });
  const s = siteSet(inv.site), gen = ST.company || {};
  const red: [number, number, number] = [208, 16, 28], ink: [number, number, number] = [40, 44, 48], grey: [number, number, number] = [95, 102, 108];
  const logo: string = ST.logoUrl && String(ST.logoUrl).startsWith("data:image") ? ST.logoUrl : "";
  let y = 16;
  if (logo) {
    try { const pr = d.getImageProperties(logo); const h = 18, w = Math.min(70, h * pr.width / pr.height); d.addImage(logo, logo.includes("image/png") ? "PNG" : "JPEG", 15, 12, w, w * pr.height / pr.width); } catch (e) { console.error("logo", e); }
  } else {
    d.setFillColor(...red); d.circle(21, 25, 6, "F"); d.triangle(15.6, 23.2, 26.4, 23.2, 21, 13, "F");
    d.setTextColor(...ink); d.setFont("helvetica", "bold"); d.setFontSize(16); d.text("DIALYSIS WORLDWIDE", 31, 23);
    d.setFont("helvetica", "normal"); d.setFontSize(9); d.setTextColor(...grey); d.text("International holiday dialysis", 31, 28.5);
  }
  d.setTextColor(...ink); d.setFont("helvetica", "bold"); d.setFontSize(22); d.text(inv.proforma ? "PROFORMA INVOICE" : "INVOICE", 195, 22, { align: "right" });
  d.setFont("helvetica", "normal"); d.setFontSize(10); d.setTextColor(...grey); d.text(inv.number, 195, 28, { align: "right" });
  y = 44; d.setDrawColor(...red); d.setLineWidth(.6); d.line(15, y, 195, y); y += 8;
  d.setFontSize(8); d.setTextColor(...grey); d.text("FROM", 15, y); d.text("BILLED TO", 80, y); d.text("DETAILS", 145, y); y += 5;
  d.setFontSize(10); d.setTextColor(...ink);
  const from = [siteName(inv.site), s.domain || SITES[inv.site]?.domain, s.address, s.email, s.phone, gen.legal].filter(Boolean);
  const to = [p?.name, p?.email, p?.phone, p?.nationality].filter(Boolean);
  const det = [["Issued", fmtDate(inv.issued)], ["Due", fmtDate(inv.due)], ["Currency", inv.currency]];
  d.splitTextToSize(from.join("\n"), 58).forEach((l: string, k: number) => d.text(l, 15, y + k * 5));
  d.splitTextToSize(to.join("\n"), 58).forEach((l: string, k: number) => d.text(l, 80, y + k * 5));
  det.forEach(([a, b], k) => { d.setTextColor(...grey); d.text(a, 145, y + k * 5); d.setTextColor(...ink); d.text(String(b), 195, y + k * 5, { align: "right" }); });
  y += Math.max(from.length, to.length, 3) * 5 + 10;
  d.setFillColor(228, 238, 240); d.rect(15, y - 5, 180, 8, "F"); d.setFontSize(8); d.setTextColor(...grey);
  d.text("DESCRIPTION", 18, y); d.text("QTY", 130, y, { align: "right" }); d.text("UNIT PRICE", 160, y, { align: "right" }); d.text("AMOUNT", 192, y, { align: "right" }); y += 9;
  d.setFontSize(10); d.setTextColor(...ink);
  (inv.items || []).forEach((it: any) => {
    const lines = d.splitTextToSize(it.desc || "", 100); lines.forEach((l: string, k: number) => d.text(l, 18, y + k * 5));
    d.text(String(it.qty), 130, y, { align: "right" }); d.text(money(it.unit, inv.currency), 160, y, { align: "right" }); d.text(money((+it.qty || 0) * (+it.unit || 0), inv.currency), 192, y, { align: "right" });
    y += lines.length * 5 + 3; d.setDrawColor(213, 222, 225); d.setLineWidth(.2); d.line(15, y - 2, 195, y - 2); y += 2;
  });
  y += 4; d.setFont("helvetica", "bold"); d.setFontSize(13); d.text("Total", 140, y); d.text(money(invTotal(inv), inv.currency), 192, y, { align: "right" });
  y += 14; d.setFont("helvetica", "normal"); d.setFontSize(9.5); d.setTextColor(...ink);
  if (inv.note) { d.splitTextToSize(inv.note, 180).forEach((l: string) => { d.text(l, 15, y); y += 5; }); y += 3; }
  const bank = s.bank || gen.bank;
  if (bank) { d.setFontSize(8); d.setTextColor(...grey); d.text("PAYMENT DETAILS", 15, y); y += 5; d.setFontSize(9.5); d.setTextColor(...ink); d.splitTextToSize(bank, 180).forEach((l: string) => { d.text(l, 15, y); y += 5; }); }
  d.setFontSize(8); d.setTextColor(...grey); d.text(`Dialysis Worldwide · ${siteName(inv.site)}${s.domain || SITES[inv.site]?.domain ? " · " + (s.domain || SITES[inv.site].domain) : ""}`, 105, 287, { align: "center" });
  return { filename: `${inv.number} ${p?.name || ""}.pdf`.trim(), content: Buffer.from(d.output("arraybuffer")) };
}

// ---------- sending (same as send-mail) ----------
async function sendMail(o: { to: string; subject: string; text: string; emailId?: string; patientId?: string; invoiceId?: string; attachments?: any[] }) {
  const user = env("HOSTINGER_IMAP_USER", "contact@dialysetunisie.com"), pass = env("HOSTINGER_IMAP_PASSWORD");
  if (!pass) throw new Error("The mailbox password is not set in Supabase.");
  const orig = o.emailId ? await getDoc("emails", o.emailId) : null;
  const messageId = `<${crypto.randomUUID()}@${user.split("@")[1]}>`;
  const mail: Record<string, unknown> = { from: { name: siteSet("TN").name || "Dialyse Tunisie", address: user }, to: o.to, subject: o.subject, text: o.text, attachments: o.attachments || [], messageId, date: new Date() };
  if (orig?.messageId) { mail.inReplyTo = orig.messageId; mail.references = [orig.messageId]; }
  const transporter = nodemailer.createTransport({ host: env("HOSTINGER_SMTP_HOST", "smtp.hostinger.com"), port: 465, secure: true, auth: { user, pass } });
  await transporter.sendMail(mail);
  try {
    const raw: Buffer = await new Promise((res, rej) => new MailComposer(mail).compile().build((e: Error | null, m: Buffer) => e ? rej(e) : res(m)));
    const client = new ImapFlow({ host: env("HOSTINGER_IMAP_HOST", "imap.hostinger.com"), port: 993, secure: true, auth: { user, pass }, logger: false, socketTimeout: 30000 });
    await client.connect();
    try {
      const boxes = await client.list();
      const sent = boxes.find((f: any) => f.specialUse === "\\Sent") || boxes.find((f: any) => /^(inbox[./])?sent( items| messages)?$/i.test(f.path));
      if (sent) await client.append(sent.path, raw, ["\\Seen"]);
      const uid = Number(orig?.uid || (String(o.emailId || "").match(/^h-0*(\d+)$/) || [])[1]);
      if (uid && orig?.source !== "zoho") { const lock = await client.getMailboxLock("INBOX"); try { await client.messageFlagsAdd(String(uid), ["\\Answered"], { uid: true }); } finally { lock.release(); } }
    } finally { await client.logout().catch(() => {}); }
  } catch (e) { console.error("sent copy / flag", e); }
  const now = nowISO(), log = { at: now, to: o.to, subject: o.subject, attachments: (o.attachments || []).map((a: any) => a.filename), by: "telegram" };
  if (orig) await merge("emails", o.emailId!, { answered: true, answeredAt: now, draftReply: o.text, sentReplies: [...(orig.sentReplies || []), log] });
  if (o.patientId) {
    const p = await getDoc("patients", o.patientId);
    if (p) await merge("patients", o.patientId, { notes: `${p.notes ? p.notes + "\n" : ""}${now.slice(0, 10)}: email sent from Telegram "${o.subject.slice(0, 70)}"${log.attachments.length ? " + " + log.attachments.join(", ") : ""}.`, sentEmails: [...(p.sentEmails || []), log] });
  }
  if (o.invoiceId) await merge("invoices", o.invoiceId, { sentAt: now, sentTo: o.to, draft: false });
}

// ---------- 1. a new email arrived ----------
const KIND = { application: "🆕 New application", question: "❓ New question" } as Record<string, string>;
async function loadContext() {
  ST = (await getDoc("settings", "main")) || {};
  REPLIES = await list("replies");
}
async function processEmail(id: string, force = false) {
  await loadContext();
  const chat = ST.telegram?.chatId;
  if (!chat) return { skipped: "Telegram not linked" };
  const e = await getDoc("emails", id);
  if (!e) return { skipped: "no email" };
  if (!force) {
    if (e.secretary?.at) return { skipped: "already done" };
    if (e.kind === "other" || e.answered) return { skipped: e.answered ? "answered" : "other" };
    if (e.receivedAt && Date.now() - Date.parse(e.receivedAt) > 4 * 864e5) return { skipped: "old email" };
  }
  if (TPL_PITCH.test((e.subject || "") + " " + String(e.body || "").slice(0, 1500)) && !e.patientId && !force) return { skipped: "sales pitch" };
  await merge("emails", id, { secretary: { ...(e.secretary || {}), at: nowISO(), status: "working" } }); // claim it (no double messages)
  try { return await prepare(id, e, chat, force); }
  catch (err) {
    await merge("emails", id, { secretary: { at: nowISO(), status: "error", error: String((err as Error).message).slice(0, 300) } }).catch(() => {});
    await tg("sendMessage", { chat_id: chat, text: `⚠️ New email from ${e.fromName || e.from} ("${String(e.subject || "").slice(0, 60)}") – I couldn't prepare it: ${String((err as Error).message).slice(0, 200)}. It's in the app's Inbox.` }).catch(() => {});
    throw err;
  }
}
async function prepare(id: string, e: any, chat: number, force: boolean) {

  console.log("secretary: reading", id);
  const q = quickRead(e), g = (await readEmail(e)) || {};
  const x: any = { ...q, ...Object.fromEntries(Object.entries(g).filter(([, v]) => v !== "" && v !== null && v !== undefined)) };
  console.log("secretary: read done", !!x.summary);
  if (x.isPatientRequest === false && !e.patientId && !force) { await merge("emails", id, { secretary: { at: nowISO(), status: "skipped", summary: x.summary || "" } }); return { skipped: "not a patient request" }; }

  // patient: linked, same email/phone, or new (applications only)
  const patients = await list("patients");
  const from = String(e.from || "").toLowerCase();
  let p: any = e.patientId ? patients.find((q) => q.id === e.patientId) : null;
  if (!p && from && !/formsubmit|noreply|no-reply/.test(from)) p = patients.find((q) => String(q.email || "").toLowerCase() === from);
  const xPhone = String(x.phone || "").replace(/\D/g, "").slice(-9);
  if (!p && xPhone.length >= 8) p = patients.find((q) => String(q.phone || "").replace(/\D/g, "").endsWith(xPhone));
  // same address but clearly another person (agency, insurer, relative writing for several patients) → new patient
  const words = (s: unknown) => new Set(norm(s).split(" ").filter((w) => w.length > 2));
  if (p && !e.patientId && okName(x.name)) { const a = words(x.name), b = words(p.name); if (a.size && b.size && ![...a].some((w) => b.has(w))) p = null; }
  let created = false;
  const fields = ["name", "email", "phone", "nationality", "lang", "arrival", "departure", "perWeek", "hours", "mode", "city", "hotel", "transfer"];
  if (!p && e.kind === "application") {
    p = { id: rid(), name: okName(x.name) ? x.name : (String(e.fromName || "").replace(/\s*\(website form\)\s*$/i, "") || "New patient"), email: EMAIL.test(x.email || "") ? x.email : (EMAIL.test(from) && !/formsubmit/.test(from) ? from : ""),
      site: e.site, stage: "new", perWeek: 3, docs: {}, emailIds: [id], notes: x.summary ? `${today()}: ${x.summary}` : "", source: "secretary", createdAt: nowISO() };
    created = true;
  }
  if (p) {
    const patch: Record<string, unknown> = {};
    for (const k of fields) { const v = (x as any)[k]; if (v !== undefined && v !== null && v !== "" && v !== "other" && (p[k] === undefined || p[k] === null || p[k] === "")) patch[k] = k === "perWeek" ? Number(v) || 3 : v; }
    p = { ...p, ...patch };
    const { id: pid, ...pd } = p; await put("patients", pid, pd);
    if (!e.patientId) await merge("emails", id, { patientId: pid });
  }

  console.log("secretary: patient", p?.id, created);
  // centre suggestion
  const partners = await partnerCentres();
  const options = suggestCentres(e.site, p?.city || x.city || "", partners);
  const centre = options.find((o: any) => o.inCity) || null; // never a centre in another city by default

  // invoice (only when the dates are known)
  let inv: any = null, invId = "";
  if (p && p.arrival && p.departure && e.kind === "application") {
    const s = siteSet(e.site), n = sessionsFor(p) || 1;
    const invoices = await list("invoices");
    const old = invoices.find((i) => i.patientId === p.id && i.draft && i.source === "secretary");
    inv = { number: old?.number || nextNumber(e.site, invoices), patientId: p.id, site: e.site, currency: s.currency || "EUR", issued: today(), due: new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10),
      items: [{ desc: `Hemodialysis session (${p.hours || "4 h"}), ${fmtDate(p.arrival)} – ${fmtDate(p.departure)}`, qty: n, unit: Number(s.price) || 0 }],
      status: "unpaid", draft: true, proforma: true, note: "Proforma invoice – final amount confirmed after the centre's confirmation.", source: "secretary", emailId: id, createdAt: nowISO() };
    invId = old?.id || rid(); await put("invoices", invId, inv);
  }

  // reply
  const lang0 = p?.lang || guessLang(e), L = ["fr", "en", "ar"].includes(lang0) ? lang0 : "en";
  let reply = tplDraft(e, p) || (await geminiReply(e, p)) || "";
  if (reply && inv) reply = withInvoiceLine(reply, L, inv);
  const sec = { at: nowISO(), status: "waiting", summary: x.summary || "", patientId: p?.id || "", created, invoiceId: invId, centre: centre?.name || "", options, lang: L };
  await merge("emails", id, { draftReply: reply, secretary: sec });
  console.log("secretary: telegram");
  const msg = await tg("sendMessage", { chat_id: chat, text: card(e, p, sec, inv, reply), parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: buttons(id, e, sec, inv) });
  await merge("emails", id, { secretary: { ...sec, tgMsg: msg.message_id } });
  return { ok: true, telegram: msg.message_id };
}

function card(e: any, p: any, sec: any, inv: any, reply: string, status = "") {
  const L: string[] = [];
  L.push(`<b>${KIND[e.kind] || "📩 New email"}</b> · ${esc(siteName(e.site))}`);
  const who = p?.name || String(e.fromName || "").replace(/\s*\(website form\)\s*$/i, "") || e.from;
  L.push(`👤 <b>${esc(who)}</b>${p?.nationality ? " · " + esc(p.nationality) : ""}${sec.lang ? " · " + sec.lang.toUpperCase() : ""}${sec.created ? " · <i>new patient</i>" : p ? " · <i>known patient</i>" : ""}`);
  const contact = [p?.email || (EMAIL.test(e.from) && !/formsubmit/.test(e.from) ? e.from : ""), p?.phone].filter(Boolean);
  if (contact.length) L.push(`✉️ ${contact.map(esc).join(" · ")}`);
  if (p?.arrival || p?.city) L.push(`📅 ${p.arrival ? `${fmtDate(p.arrival)} → ${fmtDate(p.departure)}` : "dates not given"}${p.city ? " · 📍 " + esc(p.city) : ""}${p.arrival ? ` · ${p.perWeek || 3}×/week${p.hours ? ", " + esc(p.hours) : ""}` : ""}`);
  L.push(`📝 ${esc(sec.summary || (e.subject || "").slice(0, 160))}`);
  if (sec.centre) { const c = sec.options?.find((o: any) => o.name === sec.centre) || {}; L.push(`🏥 Centre: <b>${esc(sec.centre)}</b>${c.city ? " (" + esc(c.city) + ")" : ""} ${c.partner ? "· partner ✅" : "· not a partner yet" + (c.phone ? " – call " + esc(c.phone) : "")}`); }
  else L.push(`🏥 Centre: no city yet – I'll suggest one when they give it`);
  if (inv) L.push(`🧾 Invoice ${esc(inv.number)}: ${inv.items[0].qty} × ${money(inv.items[0].unit, inv.currency)} = <b>${money(invTotal(inv), inv.currency)}</b> (proforma)`);
  else if (e.kind === "application") L.push(`🧾 Invoice: waiting for their dates`);
  const r = String(reply || "").slice(0, 2300);
  L.push("", `💬 <b>Suggested reply</b>${e.site !== "TN" ? " (copy it into Zoho)" : ""}:`, `<blockquote expandable>${esc(r)}${reply.length > 2300 ? "…" : ""}</blockquote>`);
  if (/\[(to confirm|à confirmer|للتأكيد)\]/i.test(reply)) L.push("⚠️ The reply has [to confirm] parts – reply to this message with the corrected text, or open it in the app.");
  L.push(status || (e.site === "TN" ? "<i>Tap ✅ to send. To change the reply, answer this message with the new text.</i>" : "<i>Dialysis Turkey can't send from here (Zoho free plan).</i>"));
  return L.join("\n").slice(0, 4090);
}
function buttons(id: string, e: any, sec: any, inv: any) {
  if (sec.status !== "waiting") return { inline_keyboard: [[{ text: "✏️ Open the app", url: APP + "#inbox" }]] };
  const partner = sec.options?.find((o: any) => o.name === sec.centre)?.partner;
  const rows: any[] = [];
  if (e.site === "TN") rows.push([{ text: `✅ Confirm: send reply${inv ? " + invoice" : ""}${partner ? " + centre" : ""}`, callback_data: `ok|${id}` }]);
  const r2: any[] = [];
  if (e.site === "TN") r2.push({ text: "✉️ Reply only", callback_data: `rp|${id}` });
  if (partner) r2.push({ text: "🏥 Centre only", callback_data: `ce|${id}` });
  if (r2.length) rows.push(r2);
  if ((sec.options || []).length > 1) rows.push([{ text: "🔁 Other centre", callback_data: `cc|${id}` }]);
  rows.push([{ text: "✏️ Open the app", url: APP + "#inbox" }, { text: "🚫 Ignore", callback_data: `ig|${id}` }]);
  return { inline_keyboard: rows };
}

// ---------- 2. Telegram ----------
async function refreshCard(id: string, chat: number, status = "") {
  const e = await getDoc("emails", id); if (!e?.secretary?.tgMsg) return;
  const p = e.secretary.patientId ? await getDoc("patients", e.secretary.patientId) : null;
  const inv = e.secretary.invoiceId ? await getDoc("invoices", e.secretary.invoiceId) : null;
  await tg("editMessageText", { chat_id: chat, message_id: e.secretary.tgMsg, text: card(e, p, e.secretary, inv, e.draftReply || "", status), parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: buttons(id, e, e.secretary, inv) }).catch((err) => console.error(err));
}
async function sendCentre(pid: string, centre: string) {
  const p = await getDoc("patients", pid);
  if (!p) throw new Error("patient not found");
  if (!p.arrival || !p.departure) throw new Error("the patient has no dates yet");
  await put("patients", pid, { ...p, center: centre, sentToCentre: { centre, at: nowISO(), by: "telegram", files: [] }, centreReply: null, stage: ["lead", "new"].includes(p.stage) ? "docs" : p.stage, updatedAt: nowISO() });
  const r = await fetch(`${SB_URL}/functions/v1/centre-portal`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE}` }, body: JSON.stringify({ action: "send", patientId: pid }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) { await merge("patients", pid, { sentToCentre: null }); throw new Error(j.error || "centre email failed"); }
}
async function act(kind: string, id: string, chat: number, extra = "") {
  await loadContext();
  const e = await getDoc("emails", id); if (!e?.secretary) return "Not found";
  const sec = e.secretary, done: string[] = [];
  if (kind === "ig") {
    if (sec.invoiceId) { const inv = await getDoc("invoices", sec.invoiceId); if (inv?.draft) await sb.from("records").delete().eq("collection", "invoices").eq("id", sec.invoiceId); }
    await merge("emails", id, { secretary: { ...sec, status: "ignored", invoiceId: "" } });
    await refreshCard(id, chat, "🚫 Ignored – nothing was sent."); return "Ignored";
  }
  if (kind === "cc") {
    const rows = (sec.options || []).map((o: any, i: number) => [{ text: `${o.partner ? "✅ " : ""}${o.name}${o.city ? " · " + o.city : ""}`, callback_data: `cs|${id}|${i}` }]);
    await tg("editMessageReplyMarkup", { chat_id: chat, message_id: sec.tgMsg, reply_markup: { inline_keyboard: [...rows, [{ text: "⬅️ Back", callback_data: `bk|${id}` }]] } });
    return "Choose the centre";
  }
  if (kind === "bk") { await refreshCard(id, chat); return "Cancelled"; }
  if (kind === "cs") {
    const o = sec.options?.[Number(extra)]; if (!o) return "Not found";
    await merge("emails", id, { secretary: { ...sec, centre: o.name } }); await refreshCard(id, chat); return o.name;
  }
  if (sec.status !== "waiting") return "Already handled";
  const p = sec.patientId ? await getDoc("patients", sec.patientId) : null;
  const inv = sec.invoiceId ? await getDoc("invoices", sec.invoiceId) : null;
  const partner = sec.options?.find((o: any) => o.name === sec.centre)?.partner;
  const errors: string[] = [];
  if ((kind === "ok" || kind === "rp") && e.site === "TN") {
    let text = String(e.draftReply || "");
    if (/\[(to confirm|à confirmer|للتأكيد)\]/i.test(text)) return "The reply still has [to confirm] parts – answer the message with the corrected text first";
    const to = p?.email && EMAIL.test(p.email) ? p.email : (EMAIL.test(e.from) && !/formsubmit/i.test(e.from) ? e.from : "");
    if (!to) return "No email address for this patient";
    const attachments: any[] = [];
    if (kind === "ok" && inv) attachments.push({ ...(await invoicePdf(inv, p)), contentType: "application/pdf" });
    if (kind === "rp") text = stripInvoiceLine(text);
    try {
      await sendMail({ to, subject: /^re:/i.test(e.subject || "") ? e.subject : "Re: " + (e.subject || siteName(e.site)), text, emailId: id, patientId: p ? sec.patientId : undefined, invoiceId: kind === "ok" && inv ? sec.invoiceId : undefined, attachments });
      done.push(`✉️ Reply sent to ${esc(to)}${attachments.length ? " with invoice " + esc(inv.number) : ""}`);
    } catch (err) { errors.push("Email not sent: " + esc((err as Error).message).slice(0, 200)); }
  }
  if ((kind === "ok" || kind === "ce") && sec.centre && p) {
    if (partner) {
      try { await sendCentre(sec.patientId, sec.centre); done.push(`🏥 Sent to ${esc(sec.centre)} – it's in their window and they got an email`); }
      catch (err) { errors.push(`Centre not sent: ${esc((err as Error).message)}`); }
    } else if (kind === "ce") errors.push(`${esc(sec.centre)} isn't a partner yet – invite it from the Centres page`);
    else { await merge("patients", sec.patientId, { center: sec.centre }); done.push(`🏥 ${esc(sec.centre)} noted on the patient (not a partner yet: contact them directly)`); }
  }
  const ok = done.length && !errors.length;
  const next = (await getDoc("emails", id)) || e;
  await merge("emails", id, { secretary: { ...next.secretary, status: ok ? "done" : "waiting", doneAt: ok ? nowISO() : undefined, log: [...(sec.log || []), ...done, ...errors] } });
  await refreshCard(id, chat, [...done.map((x) => "✅ " + x.replace(/^\S+ /, "")), ...errors.map((x) => "❌ " + x)].join("\n"));
  return errors.length ? "Something failed – see the message" : "Done ✅";
}

async function onUpdate(u: any) {
  ST = (await getDoc("settings", "main")) || {};
  const tgs = ST.telegram || {};
  const m = u.message, cb = u.callback_query;
  const chatId = m?.chat?.id ?? cb?.message?.chat?.id;
  // linking: /start <code> from the app's Settings
  if (m?.text && /^\/start\b/.test(m.text)) {
    const code = m.text.split(/\s+/)[1] || "";
    if (code && tgs.linkCode && code === tgs.linkCode && Date.now() - Date.parse(tgs.linkAt || 0) < 3600e3) {
      await merge("settings", "main", { telegram: { ...tgs, chatId, chatName: [m.from?.first_name, m.from?.last_name].filter(Boolean).join(" "), linkedAt: nowISO(), linkCode: null } });
      await tg("sendMessage", { chat_id: chatId, text: "✅ Connected. I'm your Dialysis Worldwide secretary: for every new patient email I'll send you a summary, the suggested centre, the invoice and the reply. Tap ✅ to send it.\n\nCommands: /pending – clients waiting for you · /help" });
    } else if (!tgs.chatId) await tg("sendMessage", { chat_id: chatId, text: "To connect, open Dialysis Worldwide → Settings → Telegram secretary → Connect." });
    return;
  }
  if (!tgs.chatId || chatId !== tgs.chatId) { if (cb) await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Not allowed" }).catch(() => {}); return; }
  if (cb) {
    const [k, id, extra] = String(cb.data || "").split("|");
    await tg("answerCallbackQuery", { callback_query_id: cb.id, text: k === "ok" || k === "rp" || k === "ce" ? "Working…" : "" }).catch(() => {});
    const res = await act(k, id, chatId, extra).catch((err) => "Error: " + (err as Error).message);
    if (["ok", "rp", "ce"].includes(k) || /\[to confirm\]|No email|Error/.test(res)) await tg("sendMessage", { chat_id: chatId, text: res, reply_to_message_id: cb.message?.message_id }).catch(() => {});
    return;
  }
  if (m?.text && /^\/pending/.test(m.text)) {
    const { data } = await sb.from("records").select("id,data").eq("collection", "emails").eq("data->secretary->>status", "waiting");
    const l = (data || []).sort((a: any, b: any) => String(b.data.receivedAt).localeCompare(String(a.data.receivedAt))).slice(0, 15);
    await tg("sendMessage", { chat_id: chatId, parse_mode: "HTML", text: l.length ? `<b>${l.length} waiting for you</b>\n` + l.map((r: any) => `• ${esc(r.data.fromName || r.data.from)} – ${esc(String(r.data.subject || "").slice(0, 50))} (${fmtDate(r.data.receivedAt)})`).join("\n") : "Nothing waiting 👍" });
    return;
  }
  if (m?.text && /^\/(help|start)/.test(m.text)) { await tg("sendMessage", { chat_id: chatId, text: HELP }); return; }
  if (m && (m.text || m.voice || m.audio)) { await chat(m, chatId); return; }
}

// ---------- chat: talk to the secretary like to a person ----------
const HELP = "Talk to me normally (text or voice note), for example:\n• \"make the reply shorter\" / \"add that the taxi costs 15 € per trip\"\n• \"use Clinique Azur instead\"\n• \"put 9 sessions on the invoice\" / \"price 180 €\"\n• \"she arrives on 10 Feb now\"\n• \"send it\" (I always ask you to tap ✅ before anything is sent)\n• \"who is waiting?\"\nAnswer one of my client cards to talk about that client.\n/pending – clients waiting for you";
async function chatMemory() { const { data } = await sb.from("push_config").select("value").eq("key", "secretary-chat").maybeSingle(); return (data?.value || { turns: [] }) as { focus?: string; turns: { u: string; a: string; at: string }[] }; }
async function saveMemory(v: any) { await sb.from("push_config").upsert({ key: "secretary-chat", value: v }); }
async function voicePart(m: any) {
  const f = m.voice || m.audio; if (!f) return null;
  const info = await tg("getFile", { file_id: f.file_id });
  const r = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${info.file_path}`, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) return null;
  const b = new Uint8Array(await r.arrayBuffer()); if (b.length > 15 * 1024 * 1024) return null;
  return { inline_data: { mime_type: f.mime_type || "audio/ogg", data: Buffer.from(b).toString("base64") } };
}
async function clientContext(id: string) {
  const e = await getDoc("emails", id); if (!e) return null;
  const sec = e.secretary || {};
  const p = sec.patientId || e.patientId ? await getDoc("patients", sec.patientId || e.patientId) : null;
  const inv = sec.invoiceId ? await getDoc("invoices", sec.invoiceId) : null;
  return { id, e, sec, p, inv };
}
async function chat(m: any, chatId: number) {
  await loadContext();
  tg("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
  const mem = await chatMemory();
  // which client? the card answered, else the one we were talking about, else the newest waiting
  let focus = "";
  if (m.reply_to_message) { const { data } = await sb.from("records").select("id").eq("collection", "emails").eq("data->secretary->>tgMsg", String(m.reply_to_message.message_id)).maybeSingle(); focus = data?.id || ""; }
  const { data: wl } = await sb.from("records").select("id,data").eq("collection", "emails").in("data->secretary->>status", ["waiting", "done"]).order("updated_at", { ascending: false }).limit(25);
  const waiting = (wl || []).map((r: any) => ({ id: r.id, name: r.data.fromName || r.data.from, subject: r.data.subject, status: r.data.secretary?.status, received: r.data.receivedAt })).slice(0, 15);
  if (!focus) focus = mem.focus && waiting.some((w) => w.id === mem.focus) ? mem.focus : (waiting.find((w) => w.status === "waiting")?.id || "");
  const ctx = focus ? await clientContext(focus) : null;
  const voice = await voicePart(m).catch(() => null);
  if ((m.voice || m.audio) && !voice) { await tg("sendMessage", { chat_id: chatId, text: "I couldn't hear that voice note – could you type it?" }); return; }
  const centres = (ST.centers || []).filter((c: any) => (c.site || "TN") === (ctx?.e.site || "TN")).map((c: any) => `${c.name} (${c.city || "?"})`).join("; ");
  const partners = await partnerCentres();
  const s = siteSet(ctx?.e.site || "TN");
  const prompt = `You are the personal secretary of the owner of Dialysis Worldwide (Dialyse Tunisie, Dialysis Turkey): a service that books holiday hemodialysis sessions for international patients in partner centres. The owner is chatting with you on Telegram${voice ? " (voice note attached: listen to it)" : ""}. Understand English, French, Tunisian Arabic/Arabic. Answer the owner briefly in the language he used. Today is ${today()}.

You can change things for the CURRENT CLIENT by returning actions. Never send anything yourself: to send, return {"type":"send"} and the owner will tap a confirm button.
Actions (JSON objects in "actions"):
- {"type":"edit_reply","text":"<the FULL new email>"}: rewrite the reply email to the patient following the owner's instruction. Keep the patient's language (${ctx?.sec.lang || "the patient's"}), keep the greeting/signature style, keep facts unchanged unless told, keep the proforma-invoice sentence if there is an invoice (update its numbers if the invoice changes), keep "[à confirmer]/[to confirm]" for unknown facts, no medical advice. If the owner dictates a whole new email, use it as given (fix only typos).
- {"type":"set_centre","name":"<exact name from the centre list>"}
- {"type":"edit_invoice","sessions":<number or null>,"unit":<price per session or null>,"currency":"EUR|TND|...|null","extra":[{"desc":"...","qty":1,"unit":15}]}: extra = additional lines to ADD (taxi, lab tests…); use [] if none.
- {"type":"set_patient","fields":{"arrival":"YYYY-MM-DD","departure":"YYYY-MM-DD","city":"","perWeek":3,"hours":"4 h","phone":"","email":"","name":""}} (only the fields to change)
- {"type":"send","what":"all|reply|centre"}: when the owner says send / confirm / envoie / ابعث. "all" = reply + invoice + centre.
- {"type":"ignore"}: when the owner says to drop / ignore this client.
- {"type":"focus","emailId":"<id from the waiting list>"}: when the owner talks about another client (by name).
If he only asks a question, answer it from the data below with no actions. Do not invent prices, centres or dates. If the request is unclear, ask one short question.

CURRENT CLIENT${ctx ? "" : ": none"}
${ctx ? JSON.stringify({ emailId: ctx.id, site: ctx.e.site, from: ctx.e.fromName || ctx.e.from, subject: ctx.e.subject, received: ctx.e.receivedAt, status: ctx.sec.status, summary: ctx.sec.summary, patient: ctx.p ? { name: ctx.p.name, email: ctx.p.email, phone: ctx.p.phone, nationality: ctx.p.nationality, arrival: ctx.p.arrival, departure: ctx.p.departure, city: ctx.p.city, perWeek: ctx.p.perWeek, hours: ctx.p.hours, stage: ctx.p.stage } : null, centre: ctx.sec.centre, centreIsPartner: partners.includes(ctx.sec.centre), invoice: ctx.inv ? { number: ctx.inv.number, items: ctx.inv.items, currency: ctx.inv.currency, total: invTotal(ctx.inv) } : null, patientEmail: String(ctx.e.body || "").slice(0, 2500), currentReply: ctx.e.draftReply || "" }) : ""}

WAITING / RECENT CLIENTS: ${JSON.stringify(waiting)}
CENTRES (${ctx?.e.site || "TN"}): ${centres.slice(0, 6000)}
PARTNER CENTRES (can receive patients in their window): ${partners.join(", ") || "none"}
PRICE PER SESSION (settings): ${s.price ? money(s.price, s.currency) : "not set"}
RECENT CHAT: ${JSON.stringify(mem.turns.slice(-6))}
OWNER SAYS: ${m.text || m.caption || "(voice note)"}

Answer with JSON only: {"heard":"what the owner said (transcribe the voice note, else repeat)","say":"your short answer to the owner","actions":[...]}`;
  let out: any = null;
  if (env("ANTHROPIC_API_KEY")) {
    let heard = m.text || m.caption || "";
    if (voice) { const h = await gemini('Transcribe this voice note exactly (it may be French, English or Tunisian Arabic). JSON: {"text":"..."}', { parts: [voice], budget: 15000 }).catch(() => null); heard = h?.text || ""; }
    if (heard) { out = await claude(prompt.replace(`OWNER SAYS: ${m.text || m.caption || "(voice note)"}`, `OWNER SAYS: ${heard}`).replace(" (voice note attached: listen to it)", "")).catch(() => null); if (out && !out.heard) out.heard = heard; }
  }
  if (!out) out = await gemini(prompt, { parts: voice ? [voice] : [], budget: 28000, smart: true, temperature: 0.3 }).catch(() => null);
  if (!out) {
    // no AI available: answering a card with text still replaces the draft, like before
    if (ctx && m.text && m.reply_to_message && m.text.length > 60) {
      let text = m.text.trim(); if (ctx.inv && !/(facture proforma|proforma invoice|فاتورة أولية)/i.test(text)) text = withInvoiceLine(text, ctx.sec.lang || "en", ctx.inv);
      await merge("emails", ctx.id, { draftReply: text }); await refreshCard(ctx.id, chatId, "✏️ Reply updated – tap ✅ to send it.");
      await tg("sendMessage", { chat_id: chatId, text: "✏️ I replaced the reply with your text.", reply_to_message_id: m.message_id }); return;
    }
    await tg("sendMessage", { chat_id: chatId, text: "Sorry, my brain (Gemini) didn't answer in time. Try again in a moment, or answer a client card with the full new reply text." }); return;
  }
  const done: string[] = []; let cur = ctx; const buttonsOut: any[] = [];
  for (const a of Array.isArray(out.actions) ? out.actions : []) {
    try {
      if (a.type === "focus" && a.emailId) { cur = await clientContext(String(a.emailId)); if (cur) { focus = cur.id; done.push(`📌 Now on ${cur.p?.name || cur.e.fromName || cur.e.from}`); } continue; }
      if (!cur) continue;
      if (a.type === "edit_reply" && a.text) { await merge("emails", cur.id, { draftReply: String(a.text).trim() }); cur.e.draftReply = String(a.text).trim(); done.push("✏️ Reply updated"); }
      if (a.type === "set_centre" && a.name) {
        const c = (ST.centers || []).find((x: any) => x.name === a.name) || (ST.centers || []).find((x: any) => norm(x.name).includes(norm(a.name)) || norm(a.name).includes(norm(x.name)));
        if (!c) { done.push(`❓ I don't know the centre "${a.name}"`); continue; }
        const opts = [...(cur.sec.options || [])]; if (!opts.some((o: any) => o.name === c.name)) opts.unshift({ name: c.name, city: c.city || "", phone: c.phone || "", partner: partners.includes(c.name), inCity: true });
        cur.sec = { ...cur.sec, centre: c.name, options: opts }; await merge("emails", cur.id, { secretary: cur.sec });
        done.push(`🏥 Centre: ${c.name}${partners.includes(c.name) ? " (partner ✅)" : " (not a partner yet)"}`);
      }
      if (a.type === "set_patient" && a.fields && cur.p) {
        const f: any = {}; for (const [k, v] of Object.entries(a.fields)) if (["arrival", "departure", "city", "perWeek", "hours", "phone", "email", "name", "nationality", "hotel"].includes(k) && v !== "" && v !== null) f[k] = k === "perWeek" ? Number(v) : v;
        if (Object.keys(f).length) { cur.p = { ...cur.p, ...f }; await merge("patients", cur.sec.patientId || cur.e.patientId, f); done.push("👤 Patient updated: " + Object.keys(f).join(", "));
          if (cur.inv?.draft && (f.arrival || f.departure || f.perWeek)) { const n = sessionsFor(cur.p); if (n) { const items = [...cur.inv.items]; items[0] = { ...items[0], qty: n, desc: `Hemodialysis session (${cur.p.hours || "4 h"}), ${fmtDate(cur.p.arrival)} – ${fmtDate(cur.p.departure)}` }; cur.inv = { ...cur.inv, items }; await merge("invoices", cur.sec.invoiceId, { items }); done.push(`🧾 Invoice: ${n} sessions`); } } }
      }
      if (a.type === "edit_invoice") {
        let inv = cur.inv, invId = cur.sec.invoiceId;
        if (!inv && cur.p) { const invoices = await list("invoices"); const ss = siteSet(cur.e.site); inv = { number: nextNumber(cur.e.site, invoices), patientId: cur.p.id || cur.sec.patientId, site: cur.e.site, currency: ss.currency || "EUR", issued: today(), due: new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10), items: [{ desc: `Hemodialysis session (${cur.p.hours || "4 h"})${cur.p.arrival ? `, ${fmtDate(cur.p.arrival)} – ${fmtDate(cur.p.departure)}` : ""}`, qty: sessionsFor(cur.p) || 1, unit: Number(ss.price) || 0 }], status: "unpaid", draft: true, proforma: true, note: "Proforma invoice – final amount confirmed after the centre's confirmation.", source: "secretary", emailId: cur.id, createdAt: nowISO() }; invId = rid(); }
        if (!inv) { done.push("❓ No patient file to invoice yet"); continue; }
        const items = [...(inv.items || [])];
        if (a.sessions) items[0] = { ...items[0], qty: Number(a.sessions) };
        if (a.unit) items[0] = { ...items[0], unit: Number(a.unit) };
        for (const x of Array.isArray(a.extra) ? a.extra : []) if (x?.desc) items.push({ desc: String(x.desc), qty: Number(x.qty) || 1, unit: Number(x.unit) || 0 });
        inv = { ...inv, items, currency: a.currency || inv.currency };
        await put("invoices", invId, inv); cur.inv = inv;
        if (invId !== cur.sec.invoiceId) { cur.sec = { ...cur.sec, invoiceId: invId }; await merge("emails", cur.id, { secretary: cur.sec }); }
        if (!(out.actions || []).some((b: any) => b.type === "edit_reply")) { const txt = withInvoiceLine(stripInvoiceLine(cur.e.draftReply || ""), cur.sec.lang || "en", inv); await merge("emails", cur.id, { draftReply: txt }); cur.e.draftReply = txt; }
        done.push(`🧾 Invoice ${inv.number}: ${money(invTotal(inv), inv.currency)}`);
      }
      if (a.type === "send") {
        const w = a.what === "reply" ? "rp" : a.what === "centre" ? "ce" : "ok";
        const label = w === "rp" ? "send the reply" : w === "ce" ? `send the patient to ${cur.sec.centre}` : `send the reply${cur.inv ? " + invoice" : ""}${partners.includes(cur.sec.centre) ? " + centre" : ""}`;
        buttonsOut.push([{ text: `✅ Yes, ${label}`, callback_data: `${w}|${cur.id}` }], [{ text: "Cancel", callback_data: `bk|${cur.id}` }]);
      }
      if (a.type === "ignore") buttonsOut.push([{ text: "🚫 Yes, ignore this client", callback_data: `ig|${cur.id}` }], [{ text: "Cancel", callback_data: `bk|${cur.id}` }]);
    } catch (err) { done.push("❌ " + String((err as Error).message).slice(0, 120)); }
  }
  if (cur?.sec?.tgMsg && done.some((d) => /^(✏️|🏥|🧾|👤)/.test(d))) await refreshCard(cur.id, chatId, "✏️ Updated from our chat – tap ✅ to send.");
  const changedReply = done.includes("✏️ Reply updated") || done.some((d) => d.startsWith("🧾"));
  let text = `${esc(out.say || "OK")}`;
  if (voice && out.heard) text = `🎤 <i>${esc(String(out.heard).slice(0, 300))}</i>\n\n` + text;
  if (done.length) text += "\n\n" + done.map(esc).join("\n");
  if (changedReply && cur) text += `\n\n<b>New reply:</b>\n<blockquote expandable>${esc(String(cur.e.draftReply || "").slice(0, 2500))}</blockquote>`;
  if (cur && !buttonsOut.length && changedReply && cur.sec.status === "waiting" && cur.e.site === "TN") buttonsOut.push([{ text: "✅ Send now", callback_data: `ok|${cur.id}` }]);
  if (buttonsOut.length && buttonsOut.some((r) => r[0].callback_data.startsWith("ok|") || r[0].callback_data.startsWith("rp|")) && /\[(to confirm|à confirmer|للتأكيد)\]/i.test(cur?.e.draftReply || "")) text += "\n\n⚠️ The reply still has [to confirm] parts – tell me what to put there first.";
  await tg("sendMessage", { chat_id: chatId, text: text.slice(0, 4090), parse_mode: "HTML", reply_to_message_id: m.message_id, ...(buttonsOut.length ? { reply_markup: { inline_keyboard: buttonsOut } } : {}) });
  mem.turns = [...mem.turns, { u: String(out.heard || m.text || "").slice(0, 300), a: String(out.say || "").slice(0, 300) + (done.length ? " [" + done.join("; ").slice(0, 200) + "]" : ""), at: nowISO() }].slice(-8);
  mem.focus = cur?.id || focus; await saveMemory(mem);
}

// ---------- 3. from the app ----------
async function link() {
  const me = await tg("getMe", {});
  await tg("setWebhook", { url: `${SB_URL}/functions/v1/secretary`, secret_token: await hookSecret(), allowed_updates: ["message", "callback_query"], drop_pending_updates: true });
  const st = (await getDoc("settings", "main")) || {};
  const code = rid().slice(0, 12);
  await merge("settings", "main", { telegram: { ...(st.telegram || {}), bot: me.username, linkCode: code, linkAt: nowISO() } });
  return { url: `https://t.me/${me.username}?start=${code}`, bot: me.username };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const hdr = req.headers.get("x-telegram-bot-api-secret-token");
    if (hdr) {
      if (!TOKEN || hdr !== (await hookSecret())) return new Response("forbidden", { status: 403 });
      const u = await req.json().catch(() => ({}));
      later(onUpdate(u));
      return new Response("ok");
    }
    const b = await req.json().catch(() => ({}));
    if (isServer(req)) {
      // database trigger: a row was inserted in records
      if (b.type === "INSERT" && b.record?.collection === "emails") { later(processEmail(b.record.id)); return json({ ok: true, queued: b.record.id }); }
      if (b.action === "process" && b.emailId) return json(await processEmail(String(b.emailId), !!b.force));
      return json({ ok: true, ignored: true });
    }
    if (!(await isAdmin(req))) return json({ error: "Sign in again." }, 401);
    if (b.action === "status") {
      const st = (await getDoc("settings", "main")) || {};
      return json({ token: !!TOKEN, gemini: !!env("GEMINI_API_KEY"), claude: !!env("ANTHROPIC_API_KEY"), linked: !!st.telegram?.chatId, chatName: st.telegram?.chatName || "", bot: st.telegram?.bot || "" });
    }
    if (b.action === "link") return json(await link());
    if (b.action === "test") {
      const st = (await getDoc("settings", "main")) || {}; if (!st.telegram?.chatId) return json({ error: "Connect Telegram first." }, 400);
      await tg("sendMessage", { chat_id: st.telegram.chatId, text: "👋 Test from Dialysis Worldwide: your secretary is connected." });
      return json({ ok: true });
    }
    if (b.action === "process" && b.emailId) return json(await processEmail(String(b.emailId), true));
    if (b.action === "unlink") { const st = (await getDoc("settings", "main")) || {}; await merge("settings", "main", { telegram: { bot: st.telegram?.bot || "" } }); return json({ ok: true }); }
    return json({ error: "Unknown action." }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error)?.message || e).slice(0, 300) }, 500);
  }
});

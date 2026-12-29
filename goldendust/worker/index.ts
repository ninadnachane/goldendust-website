// Cloudflare Worker: serves the static site and the itinerary planner API.
// Public:  GET /api/planner/options, POST /api/planner/quote, GET /media/<id> (lodge photos)
// Admin:   /admin (page) and /api/admin/*
// Staff:   /team (page) and /api/team/*, see worker/team.ts
//
// New leads: an email to LEAD_EMAILS (or ADMIN_EMAILS) through Resend, see notifyLead().
//
// Admin security: password + one-time email code, see worker/auth.ts.
// Login page: /admin/login. Local development only: DEV_ADMIN_BYPASS="1" in .dev.vars.
import { authApi, sessionEmail, logoutEverywhere, type AuthEnv } from "./auth";
import { quote, publicOptions, checkConfig, upgradeConfig, tripCategories, chosenAddons, CATEGORIES, type Config, type QuoteRequest } from "../src/planner/engine";
import { defaultConfig } from "../src/planner/defaults";
import { teamAuthApi, teamSession, teamApi, type TeamEnv, type Loader } from "./team";

interface Env extends AuthEnv, TeamEnv {
  ASSETS: Fetcher;
  LEAD_EMAILS?: string; // who gets the new-lead email (comma-separated); defaults to ADMIN_EMAILS
}
type Ctx = { waitUntil(p: Promise<unknown>): void };
const LANGS = ["en", "nl", "de", "fr", "it", "es"] as const;
const LANG_NAMES: Record<string, string> = { en: "English", nl: "Dutch", de: "German", fr: "French", it: "Italian", es: "Spanish" };

const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra } });

const ADMIN_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function withAdminHeaders(res: Response) {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(ADMIN_HEADERS)) out.headers.set(k, v);
  return out;
}

// ---------- config
function normalise(cfg: Config): Config {
  return upgradeConfig({ ...defaultConfig, ...cfg, settings: { ...defaultConfig.settings, ...(cfg.settings || {}) } });
}

async function loadConfig(env: Env): Promise<{ config: Config; version: number | null; savedAt: string | null; note: string }> {
  try {
    const row = await env.DB.prepare("SELECT id, created_at, note, data FROM config_versions ORDER BY id DESC LIMIT 1").first<{ id: number; created_at: string; note: string; data: string }>();
    if (row) return { config: normalise(JSON.parse(row.data)), version: row.id, savedAt: row.created_at, note: row.note };
  } catch (e) {
    console.log("loadConfig failed, using defaults", String(e));
  }
  return { config: defaultConfig, version: null, savedAt: null, note: "Sample data (nothing saved yet)" };
}

// A saved admin version (staff proposals keep the rates they were priced with).
async function loadVersion(env: Env, id: number | null): Promise<{ config: Config; version: number | null }> {
  if (id == null) return loadConfig(env);
  const row = await env.DB.prepare("SELECT id, data FROM config_versions WHERE id = ?").bind(id).first<{ id: number; data: string }>();
  return row ? { config: normalise(JSON.parse(row.data)), version: row.id } : loadConfig(env);
}
const loader = (env: Env): Loader => ({ live: () => loadConfig(env), version: (id) => loadVersion(env, id) });

// Clamp numbers from the browser: a huge night count made the engine build huge date lists (slow, or a crash).
const int = (v: unknown, max: number) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) ? Math.min(Math.max(n, 0), max) : 0; };
function toRequest(b: any): QuoteRequest {
  return {
    startDate: String(b?.startDate || "").slice(0, 10),
    adults: int(b?.adults, 99),
    childAges: Array.isArray(b?.childAges) ? b.childAges.slice(0, 30).map((a: unknown) => int(a, 99)) : [],
    category: b?.category,
    totalNights: int(b?.totalNights, 60),
    stops: Array.isArray(b?.stops) ? b.stops.slice(0, 20).map((s: any) => ({ areaId: String(s?.areaId || "").slice(0, 60), nights: int(s?.nights, 60), lodgeId: String(s?.lodgeId || "").slice(0, 80) })) : [],
    crater: b?.crater === true,
    addons: Array.isArray(b?.addons) ? b.addons.slice(0, 10).map((x: any) => String(x).slice(0, 40)) : [],
  };
}

export default {
  async fetch(req: Request, env: Env, ctx?: Ctx): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;

    // ---- public
    if (p === "/api/planner/options" && req.method === "GET") {
      const { config } = await loadConfig(env);
      return json(publicOptions(config), 200, { "cache-control": "public, max-age=60" });
    }
    if (p === "/api/planner/quote" && req.method === "POST") {
      const body = await req.json().catch(() => null);
      const { config } = await loadConfig(env);
      const q = quote(config, toRequest(body));
      return json({ ok: q.ok, errors: q.errors, people: q.people, priced: q.priced, perPerson: q.totals.perPerson });
    }
    if (p === "/api/planner/lead" && req.method === "POST") return saveLead(req, env, ctx);
    if (p === "/api/planner/itinerary" && req.method === "GET") {
      const ref = url.searchParams.get("ref") || "", k = url.searchParams.get("k") || "";
      if (!/^GD-\d+$/.test(ref) || !/^[a-f0-9]{32}$/.test(k)) return json({ error: "Not found" }, 404);
      const row = await env.DB.prepare("SELECT id, ref, created_at, name, total, request, token FROM leads WHERE ref = ?").bind(ref).first<any>();
      if (!row || row.token !== k) return json({ error: "Not found" }, 404);
      return itineraryDoc(env, row, false);
    }
    const media = p.match(/^\/media\/([a-f0-9-]{36}\.(?:webp|jpg|png))$/);
    if (media && req.method === "GET") {
      const row = await env.DB.prepare("SELECT content_type, data FROM images WHERE id = ?").bind(media[1]).first<{ content_type: string; data: ArrayBuffer }>();
      if (!row) return new Response("Not found", { status: 404 });
      return new Response(new Uint8Array(row.data as ArrayBuffer), {
        headers: { "content-type": row.content_type, "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" },
      });
    }

    // ---- admin login (public)
    const auth = await authApi(req, env, p);
    if (auth) return auth;
    if (p === "/admin/login" || p === "/admin/login.html") {
      if (await sessionEmail(req, env)) return Response.redirect(new URL("/admin", url).href, 302);
      return withAdminHeaders(await env.ASSETS.fetch(new Request(new URL("/admin/login", url), req)));
    }

    // ---- staff portal
    const teamAuth = await teamAuthApi(req, env, p);
    if (teamAuth) return teamAuth;
    if (p === "/team/login" || p === "/team/login.html") {
      if (await teamSession(req, env)) return Response.redirect(new URL("/team", url).href, 302);
      return withAdminHeaders(await env.ASSETS.fetch(new Request(new URL("/team/login", url), req)));
    }
    if (p === "/team" || p.startsWith("/team.") || p.startsWith("/team/") || p.startsWith("/api/team/")) {
      const who = await teamSession(req, env);
      if (!who) {
        if (p.startsWith("/api/")) return json({ error: "Signed out. Sign in again." }, 401);
        return Response.redirect(new URL("/team/login", url).href, 302);
      }
      if (p.startsWith("/api/team/")) {
        if (req.method !== "GET") {
          const origin = req.headers.get("origin");
          if (!origin || origin !== url.origin) return json({ error: "Bad origin" }, 403);
        }
        const res = await teamApi(req, env, p, who, loader(env));
        res.headers.set("x-content-type-options", "nosniff");
        return res;
      }
      return withAdminHeaders(await env.ASSETS.fetch(new Request(new URL("/team", url), req)));
    }

    // ---- admin (signed in only)
    if (p === "/admin" || p.startsWith("/admin.") || p.startsWith("/admin/") || p.startsWith("/api/admin/")) {
      const email = await sessionEmail(req, env);
      if (!email) {
        if (p.startsWith("/api/")) return json({ error: "Signed out. Sign in again." }, 401);
        return Response.redirect(new URL("/admin/login", url).href, 302);
      }
      if (p.startsWith("/api/admin/")) {
        // block cross-site requests that change data
        if (req.method !== "GET") {
          const origin = req.headers.get("origin");
          if (!origin || origin !== url.origin) return json({ error: "Bad origin" }, 403);
        }
        const res = await adminApi(req, env, p, email);
        res.headers.set("x-content-type-options", "nosniff");
        return res;
      }
      return withAdminHeaders(await env.ASSETS.fetch(new Request(new URL("/admin", url), req)));
    }

    if (p.startsWith("/api/")) return json({ error: "Not found" }, 404);
    return env.ASSETS.fetch(req);
  },
};

// ---------- leads (guests sending their itinerary on WhatsApp)
function tripSummary(cfg: Config, r: QuoteRequest) {
  const cat = tripCategories(cfg.lodges, r.stops).map((c) => CATEGORIES.find((x) => x.id === c)?.name ?? c).join(" + ");
  const stops = r.stops.map((s) => {
    const a = cfg.areas.find((x) => x.id === s.areaId)?.name || s.areaId;
    const l = cfg.lodges.find((x) => x.id === s.lodgeId)?.name || "";
    return `${s.nights}n ${a}${l ? ` (${l})` : ""}`;
  });
  const kids = r.childAges.length ? `, kids ${r.childAges.join("/")}` : "";
  return `${r.startDate} · ${r.totalNights} nights · ${r.adults} adult${r.adults === 1 ? "" : "s"}${kids} · ${cat} · ${stops.join(", ")}${chosenAddons(cfg, r).map((a) => ` · + ${a.name}`).join("")}`;
}

async function saveLead(req: Request, env: Env, ctx?: Ctx) {
  const origin = req.headers.get("origin");
  if (!origin || origin !== new URL(req.url).origin) return json({ error: "Bad origin" }, 403);
  const b = await req.json<any>().catch(() => null);
  if (!b || b.website) return json({ ok: true, ref: "" }); // honeypot: pretend it worked
  const name = String(b.name || "").trim().replace(/\s+/g, " ").slice(0, 100);
  const phone = String(b.phone || "").replace(/[^\d+]/g, "").replace(/^00/, "+");
  const email = String(b.email || "").trim().slice(0, 200);
  if (name.length < 2) return json({ error: "Please add your name." }, 400);
  if (!/^\+\d{8,15}$/.test(phone)) return json({ error: "Please add your WhatsApp number with the country code, e.g. +31 6 1234 5678." }, 400);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "That email doesn't look right." }, 400);
  const ip = req.headers.get("cf-connecting-ip") || "local";
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM leads WHERE ip = ? AND created_at > datetime('now', '-1 hour')").bind(ip).first<{ n: number }>();
  if ((recent?.n || 0) >= 10) return json({ error: "Too many requests. Please message us on WhatsApp directly." }, 429);
  const { config } = await loadConfig(env);
  const r = toRequest(b.trip);
  const q = quote(config, r);
  const source = b.source === "pdf" ? "pdf" : "whatsapp";
  const lang = (LANGS as readonly string[]).includes(b.lang) ? String(b.lang) : "en";
  const token = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("");
  const ins = await env.DB.prepare("INSERT INTO leads (name, phone, email, summary, total, request, ip, token, source, lang) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(name, phone, email || null, tripSummary(config, r), q.ok ? q.totals.total : null, JSON.stringify(r), ip, token, source, lang).run();
  const id = Number(ins.meta.last_row_id);
  const ref = `GD-${1000 + id}`;
  await env.DB.prepare("UPDATE leads SET ref = ? WHERE id = ?").bind(ref, id).run();
  // the email goes out in the background: a mail problem never stops the guest getting their PDF or WhatsApp
  const mail = notifyLead(env, new URL(req.url).origin, { ref, token, name, phone, email, lang, source, summary: tripSummary(config, r), total: q.ok ? q.totals.total : null })
    .catch((e) => console.log("lead email failed", String(e)));
  if (ctx) ctx.waitUntil(mail); else await mail;
  // Retention (privacy policy): enquiries that didn't become a booking go after 2 years; IP addresses after 30 days.
  const prune = (async () => {
    await env.DB.prepare("DELETE FROM leads WHERE created_at < datetime('now', '-2 years') AND status <> 'booked'").run();
    await env.DB.prepare("UPDATE leads SET ip = NULL WHERE ip IS NOT NULL AND created_at < datetime('now', '-30 days')").run();
  })().catch((e) => console.log("lead pruning failed", String(e)));
  if (ctx) ctx.waitUntil(prune); else await prune;
  return json({ ok: true, ref, token });
}

type LeadMail = { ref: string; token: string; name: string; phone: string; email: string; lang: string; source: string; summary: string; total: number | null };

async function notifyLead(env: Env, origin: string, l: LeadMail) {
  const to = (env.LEAD_EMAILS || env.ADMIN_EMAILS || "").split(",").map((e) => e.trim()).filter(Boolean);
  if (!to.length) return;
  const usd = (n: number) => "$" + Math.round(n).toLocaleString("en-US");
  const how = l.source === "pdf" ? "downloaded the PDF" : "went to WhatsApp";
  const pdf = `${origin}${l.lang === "en" ? "" : "/" + l.lang}/itinerary#ref=${l.ref}&k=${l.token}`;
  const subject = `New lead ${l.ref}: ${l.name}${l.total != null ? ` · ${usd(l.total)}` : ""} · ${LANG_NAMES[l.lang] || l.lang} · ${l.source === "pdf" ? "PDF" : "WhatsApp"}`;
  const text = [
    `${l.name} built a trip in the planner and ${how}.`,
    l.source === "pdf" ? "They haven't messaged you, so reach out to them." : "If no WhatsApp message arrives from them, reach out to them.",
    "",
    `Name: ${l.name}`,
    `WhatsApp: ${l.phone}  ->  https://wa.me/${l.phone.replace("+", "")}`,
    `Email: ${l.email || "-"}`,
    `Language: ${LANG_NAMES[l.lang] || l.lang}`,
    `Planner price (group): ${l.total != null ? usd(l.total) : "couldn't be priced"}`,
    `Trip: ${l.summary}`,
    "",
    `Their itinerary PDF: ${pdf}`,
    `All leads: ${origin}/admin`,
  ].join("\n");
  if (env.DEV_EMAIL_LOG === "1") { console.log(`[dev] lead email to ${to.join(", ")}: ${subject}\n${text}`); return; }
  if (!env.RESEND_API_KEY) { console.log("lead email skipped: no RESEND_API_KEY"); return; }
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from: env.MAIL_FROM || "Golden Dust admin <onboarding@resend.dev>", to, subject, text, ...(l.email ? { reply_to: l.email } : {}) }),
  });
  if (!r.ok) console.log("lead email failed", r.status, await r.text());
}

// Itinerary data for the PDF page. Guests need their private link (ref + token); the admin uses the lead id.
async function itineraryDoc(env: Env, row: any, admin: boolean) {
  const { config } = await loadConfig(env);
  const trip = toRequest(JSON.parse(row.request));
  const q = quote(config, trip, "1970-01-01");
  const guest = admin ? { name: row.name, phone: row.phone, email: row.email, ref: row.ref, created_at: row.created_at, total: row.total } : { name: row.name, ref: row.ref };
  return json({ guest, trip, options: publicOptions(config), ok: q.ok, errors: q.errors, priced: q.priced, perPerson: q.totals.perPerson, people: q.people });
}

const IMAGE_TYPES: Record<string, string> = { "image/webp": "webp", "image/jpeg": "jpg", "image/png": "png" };
const MAX_IMAGE = 1_500_000;

async function adminApi(req: Request, env: Env, p: string, email: string): Promise<Response> {
  if (p === "/api/admin/me") return json({ email });
  if (p === "/api/admin/logout-everywhere" && req.method === "POST") return logoutEverywhere(env);
  if (p === "/api/admin/config" && req.method === "GET") {
    const cur = await loadConfig(env);
    return json({ ...cur, email, issues: checkConfig(cur.config) });
  }
  if (p === "/api/admin/config" && req.method === "PUT") {
    const body = await req.json<any>().catch(() => null);
    const cfg = body?.config as Config;
    const issues = cfg ? checkConfig(cfg) : ["No config sent."];
    if (issues.length) return json({ ok: false, issues }, 400);
    const note = `${String(body?.note || "").slice(0, 200)}${body?.note ? " " : ""}(${email})`;
    const r = await env.DB.prepare("INSERT INTO config_versions (note, data) VALUES (?, ?)").bind(note, JSON.stringify(cfg)).run();
    return json({ ok: true, version: r.meta.last_row_id });
  }
  if (p === "/api/admin/versions" && req.method === "GET") {
    const { results } = await env.DB.prepare("SELECT id, created_at, note FROM config_versions ORDER BY id DESC LIMIT 50").all();
    return json({ versions: results });
  }
  const m = p.match(/^\/api\/admin\/versions\/(\d+)$/);
  if (m && req.method === "GET") {
    const row = await env.DB.prepare("SELECT id, created_at, note, data FROM config_versions WHERE id = ?").bind(Number(m[1])).first<{ id: number; created_at: string; note: string; data: string }>();
    if (!row) return json({ error: "Not found" }, 404);
    return json({ version: row.id, savedAt: row.created_at, note: row.note, config: normalise(JSON.parse(row.data)) });
  }
  if (p === "/api/admin/defaults" && req.method === "GET") return json({ config: defaultConfig });
  if (p === "/api/admin/quote" && req.method === "POST") {
    const body = await req.json<any>().catch(() => null);
    const cfg = body?.config ? normalise(body.config) : (await loadConfig(env)).config;
    return json(quote(cfg, toRequest(body?.request)));
  }
  if (p === "/api/admin/leads" && req.method === "GET") {
    const { results } = await env.DB.prepare("SELECT id, ref, created_at, name, phone, email, summary, total, status, notes, source, lang FROM leads ORDER BY id DESC LIMIT 1000").all();
    return json({ leads: results });
  }
  const lm = p.match(/^\/api\/admin\/leads\/(\d+)$/);
  if (lm && req.method === "PATCH") {
    const b = await req.json<any>().catch(() => ({}));
    const status = ["new", "contacted", "booked", "lost"].includes(b?.status) ? b.status : null;
    if (status) await env.DB.prepare("UPDATE leads SET status = ? WHERE id = ?").bind(status, Number(lm[1])).run();
    if (typeof b?.notes === "string") await env.DB.prepare("UPDATE leads SET notes = ? WHERE id = ?").bind(b.notes.slice(0, 2000), Number(lm[1])).run();
    return json({ ok: true });
  }
  const ld = p.match(/^\/api\/admin\/leads\/(\d+)\/doc$/);
  if (ld && req.method === "GET") {
    const row = await env.DB.prepare("SELECT id, ref, created_at, name, phone, email, total, request FROM leads WHERE id = ?").bind(Number(ld[1])).first<any>();
    if (!row) return json({ error: "Not found" }, 404);
    return itineraryDoc(env, row, true);
  }
  if (lm && req.method === "DELETE") {
    await env.DB.prepare("DELETE FROM leads WHERE id = ?").bind(Number(lm[1])).run();
    return json({ ok: true });
  }
  if (p === "/api/admin/images" && req.method === "POST") {
    const type = (req.headers.get("content-type") || "").split(";")[0].trim();
    const ext = IMAGE_TYPES[type];
    if (!ext) return json({ error: "Use a WebP, JPEG or PNG image." }, 415);
    const buf = await req.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > MAX_IMAGE) return json({ error: "Image must be under 1.5 MB." }, 413);
    const id = `${crypto.randomUUID()}.${ext}`;
    await env.DB.prepare("INSERT INTO images (id, content_type, bytes, data) VALUES (?, ?, ?, ?)").bind(id, type, buf.byteLength, buf).run();
    return json({ ok: true, id, url: `/media/${id}` });
  }
  return json({ error: "Not found" }, 404);
}

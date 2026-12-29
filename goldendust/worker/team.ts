// Staff portal (/team): build client proposals from the live planner rates, plus camps, rates and costs the
// planner doesn't know, typed in by staff. Gemini turns a staff instruction into those changes; the planner engine
// works out every price (admin fee and margin from Costs & rules; staff can't change them).
//
// Secrets (Cloudflare → Worker → Settings → Variables and Secrets):
//   STAFF_PASSWORD  - one shared staff password, at least 12 characters. Without it /team stays locked.
//   GEMINI_API_KEY  - Google AI Studio key. Without it everything works except "Ask AI".
// Plain var (wrangler.jsonc): GEMINI_MODEL, e.g. gemini-3.8-flash.
// What Gemini knows about Golden Dust (route rules, seasons, child policies, writing style) is in
// ai/proposal-guide.md: edit it in plain words, the build turns it into worker/aiGuide.gen.ts.
//
// Sign-in: password only (no email code), same lockouts as /admin (5 wrong passwords per IP per 15 minutes).
// Sessions: random token in the __Host-gd_team cookie, 12 hours. A signed-in admin can use /team too.
// "Log out everywhere" in /admin also signs out all staff.
import { type AuthEnv, sessionEmail, sha256, randomHex, now, sameSecret, ipOf, cookie, tooManyFailures, record, jsonRes } from "./auth";
import { type Config } from "../src/planner/engine";
import { cleanDraft, proposalQuote, proposalOptions, plannerFacts, guardPrices, draftProblems, type Draft } from "../src/planner/staff";
import { publicOptions } from "../src/planner/engine";
import { AI_GUIDE, KNOWN_PRICES } from "./aiGuide.gen";

export interface TeamEnv extends AuthEnv {
  STAFF_PASSWORD?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
}
type Loaded = { config: Config; version: number | null };
export type Loader = { live: () => Promise<Loaded>; version: (id: number | null) => Promise<Loaded> };

const COOKIE = "__Host-gd_team";
const STAFF = "staff";
const SESSION_HOURS = 12;
const MIN_PASSWORD = 12;
const AI_PER_HOUR = 60;
const MAX_IMAGE = 1_500_000;
const IMAGE_TYPES: Record<string, string> = { "image/webp": "webp", "image/jpeg": "jpg", "image/png": "png" };
const setCookie = (v: string, age: number) => `${COOKIE}=${v}; Path=/; Max-Age=${age}; HttpOnly; Secure; SameSite=Strict`;

export const staffConfigured = (env: TeamEnv) => !!(env.STAFF_PASSWORD && env.STAFF_PASSWORD.length >= MIN_PASSWORD);

/** "staff", the signed-in admin's email, or null. */
export async function teamSession(req: Request, env: TeamEnv): Promise<string | null> {
  const admin = await sessionEmail(req, env);
  if (admin) return admin;
  const token = cookie(req, COOKIE);
  if (!/^[a-f0-9]{64}$/.test(token) || !staffConfigured(env)) return null;
  const row = await env.DB.prepare("SELECT email, expires_at FROM sessions WHERE token_hash = ?").bind(await sha256("t:" + token)).first<{ email: string; expires_at: number }>();
  return row && row.email === STAFF && row.expires_at > now() ? STAFF : null;
}

/** POST /api/team/login {password} and POST /api/team/logout (public, same-origin only). */
export async function teamAuthApi(req: Request, env: TeamEnv, p: string): Promise<Response | null> {
  if (p !== "/api/team/login" && p !== "/api/team/logout") return null;
  if (req.method !== "POST") return jsonRes({ error: "Method not allowed" }, 405);
  const origin = req.headers.get("origin");
  if (!origin || origin !== new URL(req.url).origin) return jsonRes({ error: "Bad origin" }, 403);
  if (p === "/api/team/logout") {
    const token = cookie(req, COOKIE);
    if (/^[a-f0-9]{64}$/.test(token)) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256("t:" + token)).run();
    return jsonRes({ ok: true }, 200, { "set-cookie": setCookie("", 0) });
  }
  if (!staffConfigured(env)) return jsonRes({ error: "The staff login isn't set up yet." }, 503);
  const ip = ipOf(req);
  if (await tooManyFailures(env, ip)) return jsonRes({ error: "Too many attempts. Try again in 15 minutes." }, 429);
  const b = await req.json<any>().catch(() => ({}));
  if (!(await sameSecret(String(b?.password || "").slice(0, 500), env.STAFF_PASSWORD!))) {
    await record(env, ip, "staff", false);
    await new Promise((r) => setTimeout(r, 400));
    return jsonRes({ error: "That password is wrong." }, 401);
  }
  await record(env, ip, "staff", true);
  const token = randomHex(32);
  const t = now();
  await env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(t).run();
  await env.DB.prepare("INSERT INTO sessions (token_hash, email, created_at, expires_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(await sha256("t:" + token), STAFF, t, t + SESSION_HOURS * 3600, ip, (req.headers.get("user-agent") || "").slice(0, 300)).run();
  return jsonRes({ ok: true }, 200, { "set-cookie": setCookie(token, SESSION_HOURS * 3600) });
}

// What staff see of a price: the client breakdown (as on the PDF), never the costs, admin fee or margin %.
function priceView(cfg: Config, d: Draft) {
  const q = proposalQuote(cfg, d);
  const problems = draftProblems(cfg, d);
  return { ok: q.ok && !problems.length, errors: q.errors, problems, priced: q.priced, perPerson: q.totals.perPerson, people: q.people };
}

const ref = (id: number) => `GDP-${1000 + id}`;

/** Signed-in routes under /api/team/. */
export async function teamApi(req: Request, env: TeamEnv, p: string, who: string, load: Loader): Promise<Response> {
  if (p === "/api/team/me") return jsonRes({ who, ai: !!env.GEMINI_API_KEY });
  if (p === "/api/team/options" && req.method === "GET") {
    const { config, version } = await load.live();
    const o = publicOptions(config);
    return jsonRes({ ...o, version, feeZones: config.feeZones.map((z) => ({ id: z.id, name: z.name })), areasAll: config.areas.filter((a) => a.active).map((a) => ({ id: a.id, name: a.name, side: a.side, feeZoneId: a.feeZoneId })) });
  }
  if (p === "/api/team/quote" && req.method === "POST") {
    const b = await req.json<any>().catch(() => null);
    const { config } = await load.live();
    return jsonRes(priceView(config, cleanDraft(b?.draft)));
  }
  if (p === "/api/team/ai" && req.method === "POST") return askAi(req, env, load);
  if (p === "/api/team/proposals" && req.method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT p.id, p.ref, p.version, p.created_at, p.created_by, p.client, p.lang, p.total FROM proposals p
       WHERE p.id = (SELECT max(id) FROM proposals q WHERE q.ref = p.ref) ORDER BY p.id DESC LIMIT 300`).all();
    return jsonRes({ proposals: results });
  }
  if (p === "/api/team/proposals" && req.method === "POST") {
    const b = await req.json<any>().catch(() => null);
    const d = cleanDraft(b?.draft);
    if (!d.client) return jsonRes({ error: "Add the client's name first." }, 400);
    const { config, version } = await load.live();
    const v = priceView(config, d);
    const by = `${String(b?.by || "").replace(/\s+/g, " ").trim().slice(0, 60) || "staff"}${who === STAFF ? "" : ` (${who})`}`;
    const prevRef = typeof b?.ref === "string" && /^GDP-\d+$/.test(b.ref) ? b.ref : null;
    const prev = prevRef ? await env.DB.prepare("SELECT max(version) AS v FROM proposals WHERE ref = ?").bind(prevRef).first<{ v: number | null }>() : null;
    if (prevRef && !prev?.v) return jsonRes({ error: "That proposal doesn't exist any more." }, 404);
    const ins = await env.DB.prepare("INSERT INTO proposals (ref, version, created_by, client, lang, total, config_version, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(prevRef, prevRef ? prev!.v! + 1 : 1, by, d.client, d.lang, v.ok ? v.priced.total : null, version, JSON.stringify(d)).run();
    const id = Number(ins.meta.last_row_id);
    const r = prevRef ?? ref(id);
    if (!prevRef) await env.DB.prepare("UPDATE proposals SET ref = ? WHERE id = ?").bind(r, id).run();
    return jsonRes({ ok: true, id, ref: r, version: prevRef ? prev!.v! + 1 : 1, priced: v.ok });
  }
  const one = p.match(/^\/api\/team\/proposals\/(\d+)(\/doc)?$/);
  if (one && req.method === "GET") {
    const row = await env.DB.prepare("SELECT id, ref, version, created_at, created_by, client, lang, total, config_version, data FROM proposals WHERE id = ?").bind(Number(one[1])).first<any>();
    if (!row) return jsonRes({ error: "Not found" }, 404);
    const d = cleanDraft(JSON.parse(row.data));
    // priced with the admin rates in force when it was saved
    const { config } = await load.version(row.config_version);
    if (one[2]) {
      const q = proposalQuote(config, d, "1970-01-01");
      return jsonRes({
        guest: { name: d.client, ref: `${row.ref}${row.version > 1 ? ` v${row.version}` : ""}` }, trip: d.trip, options: proposalOptions(config, d),
        ok: q.ok && !draftProblems(config, d).length, errors: q.errors, priced: q.priced, perPerson: q.totals.perPerson, people: q.people,
        custom: { letter: d.letter, notes: d.notes, stopText: d.trip.stops.map((s) => s.text || ""), arrival: d.arrival.areaId ? { areaId: d.arrival.areaId, lodgeId: d.arrival.lodgeId, text: d.arrival.text || "" } : null, lastDay: d.lastDay.title || d.lastDay.text ? d.lastDay : null },
      });
    }
    const { results } = await env.DB.prepare("SELECT id, version, created_at, created_by, total FROM proposals WHERE ref = ? ORDER BY version DESC").bind(row.ref).all();
    return jsonRes({ ...row, data: undefined, draft: d, versions: results, price: priceView(config, d) });
  }
  if (p === "/api/team/images" && req.method === "POST") {
    const type = (req.headers.get("content-type") || "").split(";")[0].trim();
    const ext = IMAGE_TYPES[type];
    if (!ext) return jsonRes({ error: "Use a WebP, JPEG or PNG image." }, 415);
    const buf = await req.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > MAX_IMAGE) return jsonRes({ error: "Image must be under 1.5 MB." }, 413);
    const id = `${crypto.randomUUID()}.${ext}`;
    await env.DB.prepare("INSERT INTO images (id, content_type, bytes, data) VALUES (?, ?, ?, ?)").bind(id, type, buf.byteLength, buf).run();
    return jsonRes({ ok: true, id, url: `/media/${id}` });
  }
  return jsonRes({ error: "Not found" }, 404);
}

// ---------- Gemini
const SYSTEM = `You edit a safari proposal for Golden Dust Safaris, a tour operator in Tanzania. Staff tell you what to change. You return the WHOLE updated proposal as JSON.

The proposal:
- trip.startDate (YYYY-MM-DD) is the arrival day. Night 1 is the arrival night and is added automatically: never put it in stops. By default it is in Arusha (arrival.areaId empty). Only when staff ask for night 1 somewhere else, set arrival {areaId, lodgeId} like a stop.
- trip.stops are the nights after that, in order: {areaId, nights, lodgeId, rate?, text?}. The nights of all stops must add up to trip.totalNights - 1. If staff add or remove nights, change totalNights to match.
- trip.adults, trip.childAges (ages of children), trip.addons (ids from planner.addons), trip.extraLines.
- customAreas: places that are not in planner.areas, e.g. {id:"x-zanzibar", name:"Zanzibar", feeZoneId:"", side:"east", blurb:"..."}. feeZoneId is "" when no park fees apply there, otherwise an id from planner.feeZones. side: "east" (by road: Arusha, Tarangire, Manyara, Karatu, Lake Natron, Lake Eyasi), "nca" (Ngorongoro Conservation Area, incl. Ndutu), "west" (Serengeti), "away" (reached by flight, off the safari route, no safari vehicle there: Zanzibar, Mafia, Ruaha, Nyerere/Selous).
- customLodges: camps or hotels that are not in planner.lodges: {id:"x-...", name, areaId, category:"budget"|"comfort"|"premium"|"highend"|"luxury", insidePark:true|false, rate:{single,double,triple,child}, childBands:[{from,to,pct}], description}.
- letter: the postcard paragraphs from the guide, Joshua (empty = standard text). notes: extra lines for the price page.
- lastDay {title, text}: replaces the standard last day ("back to Arusha"). Fill it when the trip doesn't end in Arusha, e.g. {title:"Fly home from Zanzibar", text:"..."}; otherwise leave it empty.

Rules:
1. Use the ids in planner.areas and planner.lodges whenever the place or camp staff name is there (match names loosely). Only add a customArea or customLodge when it is not there. Custom ids start with "x-" and use lowercase letters, digits and dashes.
2. PRICES: use only figures the staff wrote. Never estimate, never use your own knowledge of prices. If staff give no figure for something that costs money, put 0 and add a line to "checks" asking for it.
3. Rates are US dollars per person per night, full board. double = per person sharing a double room. single = one person alone in a room. triple = per person sharing a room for three. child = per child per night. If staff give a price per room for two, divide by 2. If a listed camp has no rate on the trip dates (see rateDates, MM-DD ranges) and staff give a rate, put it in that stop's "rate".
4. extraLines are costs the planner doesn't know: {group, label, per:"person"|"vehicle"|"booking", price, childPrice, times}. group: "park" for park or conservation fees, "transport" for flights, transfers and vehicles, "accommodation" for room supplements or hotel nights, "meals" for special meals, "extras" for optional activities (balloon, walking safari). price = per adult, childPrice = per child 5-15. times = how many times it applies (e.g. nights), default 1.
5. Write any text (stop.text, blurb, description, letter, notes) in the proposal's language (lang: en, nl, de, fr, it or es), following the writing rules in the Golden Dust guide below.
6. Change only what staff asked for. Keep everything else exactly as it is.
7. Follow the Golden Dust guide below: it is how the owner builds proposals. planner.areas[].dayText and planner.lodges[].about are the planner's own texts; you may use them.

Answer with JSON only: {"proposal": <the whole proposal>, "summary": "<one or two sentences in English: what you changed>", "checks": ["<things staff must confirm or fill in>"]}

# The Golden Dust guide

${AI_GUIDE}`;

async function askAi(req: Request, env: TeamEnv, load: Loader): Promise<Response> {
  if (!env.GEMINI_API_KEY) return jsonRes({ error: "Ask AI isn't set up yet: add the GEMINI_API_KEY secret in Cloudflare." }, 503);
  const b = await req.json<any>().catch(() => null);
  const instruction = String(b?.instruction || "").trim().slice(0, 4000);
  if (instruction.length < 3) return jsonRes({ error: "Write what you want to change." }, 400);
  const t = now();
  const used = await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE at > ?").bind(t - 3600).first<{ n: number }>();
  if ((used?.n || 0) >= AI_PER_HOUR) return jsonRes({ error: `The AI limit is ${AI_PER_HOUR} requests an hour. Try again later.` }, 429);
  const callId = Number((await env.DB.prepare("INSERT INTO ai_calls (at) VALUES (?)").bind(t).run()).meta.last_row_id);
  await env.DB.prepare("DELETE FROM ai_calls WHERE at < ?").bind(t - 365 * 86400).run();

  const prev = cleanDraft(b?.draft);
  const { config } = await load.live();
  const input = { planner: plannerFacts(config), proposal: prev, instruction };
  const model = (env.GEMINI_MODEL || "gemini-3.8-flash").replace(/[^a-z0-9.\-]/gi, "");
  let text = "";
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ role: "user", parts: [{ text: JSON.stringify(input) }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
      }),
    });
    if (!r.ok) {
      const body = await r.text();
      console.log("gemini failed", r.status, body.slice(0, 500));
      // Google's own reason (e.g. no billing on the project, unknown model) so staff can pass it on
      let why = "";
      try { why = String(JSON.parse(body)?.error?.message || ""); } catch {}
      why = why.replace(/AIza[\w-]{20,}/g, "[key]").slice(0, 300);
      const hint = r.status === 429 ? "Out of quota: check billing and credits in Google AI Studio, or try again in a minute."
        : r.status === 404 ? `The model "${model}" wasn't found: check GEMINI_MODEL in wrangler.jsonc.`
        : r.status === 400 || r.status === 403 ? "Check the GEMINI_API_KEY secret in Cloudflare and billing in Google AI Studio."
        : "Try again in a minute.";
      return jsonRes({ error: `Gemini said no (error ${r.status})${why ? `: ${why}` : ""}. ${hint}` }, 502);
    }
    const out = await r.json<any>();
    text = (out?.candidates?.[0]?.content?.parts || []).filter((x: any) => !x?.thought).map((x: any) => x?.text || "").join("");
    const u = out?.usageMetadata || {};
    await env.DB.prepare("UPDATE ai_calls SET model = ?, tokens_in = ?, tokens_out = ? WHERE id = ?")
      .bind(model, Number(u.promptTokenCount) || 0, (Number(u.candidatesTokenCount) || 0) + (Number(u.thoughtsTokenCount) || 0), callId).run();
  } catch (e) {
    console.log("gemini error", String(e));
    return jsonRes({ error: "Couldn't reach Gemini. Try again." }, 502);
  }
  let parsed: any;
  try { parsed = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "")); } catch { return jsonRes({ error: "The AI's answer couldn't be read. Try again or say it differently." }, 502); }
  const next = cleanDraft({ ...prev, ...(parsed?.proposal || {}), client: prev.client, lang: prev.lang });
  const { draft, warnings } = guardPrices(next, prev, instruction, KNOWN_PRICES);
  // ids the AI made up that point nowhere
  const cfg2 = proposalOptions(config, draft);
  for (const s of draft.trip.stops) {
    if (!cfg2.areas.some((a) => a.id === s.areaId) && !draft.customAreas.some((a) => a.id === s.areaId)) warnings.push(`A stop points to an area the planner doesn't know (${s.areaId}). Pick the area again.`);
    else if (!cfg2.lodges.some((l) => l.id === s.lodgeId)) warnings.push(`A stop in ${s.areaId} has no camp the planner knows. Pick the camp again.`);
  }
  const used2 = draft.trip.stops.reduce((a, s) => a + s.nights, 0);
  if (used2 !== draft.trip.totalNights - 1) warnings.push(`The stops add up to ${used2} nights but the trip has ${draft.trip.totalNights - 1} safari nights. Check the nights.`);
  const checks = Array.isArray(parsed?.checks) ? parsed.checks.slice(0, 10).map((x: unknown) => String(x).slice(0, 300)) : [];
  return jsonRes({ draft, summary: String(parsed?.summary || "").slice(0, 600), checks, warnings, price: priceView(config, draft) });
}

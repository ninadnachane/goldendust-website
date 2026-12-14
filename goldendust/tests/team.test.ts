// Staff portal API: password lock, versions that never overwrite, PDF data, and the Gemini step (mocked).
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/index";
import { testEnv, req, daysFromNow } from "./helpers";

const PW = "staff-password-long";
let env: ReturnType<typeof testEnv>;
const realFetch = globalThis.fetch;
beforeEach(() => { env = testEnv({ STAFF_PASSWORD: PW, GEMINI_API_KEY: "test-key" }); });
afterEach(() => { globalThis.fetch = realFetch; });
const call = (r: Request, e = env) => worker.fetch(r, e as any);

async function signIn(e = env) {
  const r = await call(req("/api/team/login", { method: "POST", json: { password: PW } }), e);
  assert.equal(r.status, 200);
  return (r.headers.get("set-cookie") || "").split(";")[0];
}
const draft = () => ({
  client: "Anna Rossi", lang: "it",
  trip: { startDate: daysFromNow(60), adults: 2, childAges: [], totalNights: 4, addons: [], extraLines: [],
    stops: [{ areaId: "central-serengeti", nights: 2, lodgeId: "out-in-africa-serengeti-camp" }, { areaId: "ngorongoro", nights: 1, lodgeId: "embalakai-ngorongoro" }] },
});

test("/team is locked when signed out, and noindex when signed in", async () => {
  const page = await call(req("/team"));
  assert.equal(page.status, 302);
  assert.match(page.headers.get("location") || "", /\/team\/login$/);
  assert.equal((await call(req("/api/team/proposals"))).status, 401);
  const cookie = await signIn();
  const ok = await call(req("/team", { cookie }));
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("x-robots-tag") || "", /noindex/);
});

test("staff login: missing secret locks it, wrong password is refused and rate limited", async () => {
  const e = testEnv({ STAFF_PASSWORD: "short" });
  assert.equal((await call(req("/api/team/login", { method: "POST", json: { password: "short" } }), e)).status, 503);
  for (let i = 0; i < 5; i++) assert.equal((await call(req("/api/team/login", { method: "POST", json: { password: "wrong-wrong-wrong" } }))).status, 401);
  assert.equal((await call(req("/api/team/login", { method: "POST", json: { password: PW } }))).status, 429);
});

test("a staff session does not open the admin", async () => {
  const cookie = await signIn();
  const token = cookie.split("=")[1];
  assert.equal((await call(req("/api/admin/config", { cookie: `__Host-gd_admin=${token}` }))).status, 401);
  assert.equal((await call(req("/api/admin/config", { cookie }))).status, 401);
});

test("staff see the client price, never costs or margin %", async () => {
  const cookie = await signIn();
  const r = await call(req("/api/team/quote", { method: "POST", cookie, json: { draft: draft() } }));
  const d = await r.json() as any;
  assert.equal(d.ok, true, [...d.errors, ...d.problems].join("; "));
  assert.ok(d.priced.total > 0);
  assert.equal(d.totals, undefined);
  assert.equal(d.lines, undefined);
  const o = await (await call(req("/api/team/options", { cookie }))).text();
  assert.equal(o.includes('"double"'), false, "options carry no rates");
});

test("saving adds versions under one ref and the PDF data uses it", async () => {
  const cookie = await signIn();
  const s1 = await (await call(req("/api/team/proposals", { method: "POST", cookie, json: { draft: draft(), by: "Derek" } }))).json() as any;
  assert.equal(s1.version, 1);
  assert.match(s1.ref, /^GDP-\d+$/);
  const d2 = { ...draft(), letter: ["Ciao Anna!", "A presto."] };
  const s2 = await (await call(req("/api/team/proposals", { method: "POST", cookie, json: { draft: d2, ref: s1.ref, by: "Derek" } }))).json() as any;
  assert.equal(s2.ref, s1.ref);
  assert.equal(s2.version, 2);
  const list = await (await call(req("/api/team/proposals", { cookie }))).json() as any;
  assert.equal(list.proposals.length, 1, "one row per ref");
  const old = await (await call(req(`/api/team/proposals/${s1.id}`, { cookie }))).json() as any;
  assert.deepEqual(old.draft.letter, [], "version 1 is unchanged");
  assert.equal(old.versions.length, 2);
  const doc = await (await call(req(`/api/team/proposals/${s2.id}/doc`, { cookie }))).json() as any;
  assert.equal(doc.ok, true);
  assert.equal(doc.guest.ref, `${s1.ref} v2`);
  assert.deepEqual(doc.custom.letter, ["Ciao Anna!", "A presto."]);
});

test("Ask AI: the answer is cleaned, invented prices are removed, and the price is worked out by the engine", async () => {
  const cookie = await signIn();
  let sent: any = null;
  globalThis.fetch = (async (url: string, init: any) => {
    sent = { url, body: JSON.parse(init.body), key: init.headers["x-goog-api-key"] };
    const proposal = { ...draft(), client: "Someone else",
      customLodges: [{ id: "x-lemala", name: "Lemala Ewanjan", areaId: "central-serengeti", category: "luxury", rate: { double: 520, single: 999, triple: 0, child: 0 } }],
      trip: { ...draft().trip, stops: [{ areaId: "central-serengeti", nights: 2, lodgeId: "x-lemala" }, draft().trip.stops[1]],
        extraLines: [{ group: "meals", label: "Christmas dinner", per: "person", price: 60, childPrice: 0, times: 1 }] } };
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ proposal, summary: "Swapped the Serengeti camp.", checks: ["Confirm the single rate."] }) }] } }] }), { status: 200 });
  }) as any;
  const r = await call(req("/api/team/ai", { method: "POST", cookie, json: { draft: draft(), instruction: "Use Lemala Ewanjan in the Serengeti, $520 pp sharing. Add Christmas dinner $60 pp." } }));
  const d = await r.json() as any;
  assert.equal(r.status, 200, d.error);
  assert.match(sent.url, /models\/gemini-3\.8-flash:generateContent$/);
  assert.equal(sent.key, "test-key");
  assert.match(sent.body.systemInstruction.parts[0].text, /Golden Dust guide[\s\S]*Karatu/, "the Golden Dust guide is sent");
  assert.equal(JSON.stringify(sent.body).includes('"double":'), false, "no admin rates are sent to Gemini");
  assert.equal(d.draft.client, "Anna Rossi", "the AI can't change the client");
  assert.equal(d.draft.customLodges[0].rate.double, 520);
  assert.equal(d.draft.customLodges[0].rate.single, 0);
  assert.equal(d.warnings.length, 1);
  assert.equal(d.price.ok, true, [...d.price.errors, ...d.price.problems].join("; "));
});

test("Ask AI is off without a key", async () => {
  const e = testEnv({ STAFF_PASSWORD: PW });
  const cookie = await signIn(e);
  const r = await call(req("/api/team/ai", { method: "POST", cookie, json: { draft: draft(), instruction: "add a night" } }), e);
  assert.equal(r.status, 503);
});

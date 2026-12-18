// Staff proposals (/team): typed-in camps, rates and costs follow the same fee rules as the planner,
// and an AI answer can never put a price into a quote that the staff member didn't give.
import { test } from "node:test";
import assert from "node:assert/strict";
import { quote, type QuoteRequest } from "../src/planner/engine";
import { cleanDraft, proposalQuote, guardPrices, draftProblems, proposalOptions } from "../src/planner/staff";
import { sampleConfig as cfg } from "./fixture";

const TODAY = "2026-10-18";
const base = (): QuoteRequest => ({
  startDate: "2026-11-08", adults: 2, childAges: [8], totalNights: 6,
  stops: [
    { areaId: "tarangire", nights: 1, lodgeId: "tarangire-comfort" },
    { areaId: "central-serengeti", nights: 3, lodgeId: "central-serengeti-comfort" },
    { areaId: "ngorongoro", nights: 1, lodgeId: "ngorongoro-comfort" },
  ],
});
const draft = (over: any = {}) => cleanDraft({ client: "Test Client", lang: "en", trip: { ...base(), addons: [], extraLines: [], ...(over.trip || {}) }, ...over, ...(over.trip ? { trip: { ...base(), addons: [], extraLines: [], ...over.trip } } : {}) });
const r2 = (n: number) => Math.round(n * 100) / 100;

test("a staff proposal with nothing custom costs the same as the planner", () => {
  const a = quote(cfg, base(), TODAY), b = proposalQuote(cfg, draft(), TODAY);
  assert.equal(b.ok, true, b.errors.join("; "));
  assert.equal(b.totals.total, a.totals.total);
});

test("extra lines follow the fee rules of their group", () => {
  const plain = proposalQuote(cfg, draft(), TODAY).totals;
  const m = 1 + plain.marginPct / 100, admin = 1 + cfg.settings.adminPct / 100;
  // accommodation: admin fee + margin; per person: 2 adults × 100 + 1 child × 50 = 250, twice
  const acc = proposalQuote(cfg, draft({ trip: { extraLines: [{ group: "accommodation", label: "Holiday supplement", per: "person", price: 100, childPrice: 50, times: 2 }] } }), TODAY).totals;
  assert.equal(r2(acc.total - plain.total), r2(500 * admin * m));
  // park: margin, no admin fee
  const park = proposalQuote(cfg, draft({ trip: { extraLines: [{ group: "park", label: "Lake Natron fee", per: "booking", price: 200 }] } }), TODAY).totals;
  assert.equal(r2(park.total - plain.total), r2(200 * m));
  // extras: add-on admin fee only
  const ex = proposalQuote(cfg, draft({ trip: { extraLines: [{ group: "extras", label: "Walking safari", per: "vehicle", price: 100 }] } }), TODAY).totals;
  assert.equal(r2(ex.total - plain.total), r2(100 * (1 + (cfg.settings.addonAdminPct ?? 2) / 100)));
});

test("the public planner ignores staff-only fields", () => {
  const q = quote(cfg, { ...base(), extraLines: [{ group: "accommodation", label: "x", per: "booking", price: 999, childPrice: 0 }], stops: base().stops.map((s) => ({ ...s, rate: { single: 1, double: 1, triple: 1, child: 1 } })) }, TODAY);
  assert.equal(q.totals.total, quote(cfg, base(), TODAY).totals.total);
});

test("a rate typed in for a stop replaces the camp's rate for those nights", () => {
  const rate = { single: 300, double: 200, triple: 180, child: 100 };
  const d = draft({ trip: { stops: [base().stops[0], { ...base().stops[1], rate }, base().stops[2]] } });
  const q = proposalQuote(cfg, d, TODAY);
  assert.equal(q.ok, true, q.errors.join("; "));
  const nights = q.lines.filter((l) => /Central Serengeti/.test(l.label) && l.group === "accommodation");
  assert.equal(nights.length, 3);
  for (const l of nights) assert.equal(l.cost, 2 * 200 + 100);
});

test("a camp that isn't in admin is priced from its typed rate, in a place that isn't in admin", () => {
  const d = draft({
    customAreas: [{ id: "x-zanzibar", name: "Zanzibar", feeZoneId: "", side: "east", blurb: "Beach days." }],
    customLodges: [{ id: "x-baraza", name: "Baraza", areaId: "x-zanzibar", category: "luxury", rate: { double: 480, single: 700, triple: 0, child: 240 }, images: [] }],
    trip: { totalNights: 9, stops: [...base().stops, { areaId: "x-zanzibar", nights: 3, lodgeId: "x-baraza" }] },
  });
  const q = proposalQuote(cfg, d, TODAY);
  assert.equal(q.ok, true, q.errors.join("; "));
  const zan = q.lines.filter((l) => /Baraza/.test(l.label));
  assert.equal(zan.length, 3);
  for (const l of zan) assert.equal(l.cost, 2 * 480 + 240);
  assert.equal(q.lines.some((l) => l.group === "park" && /Zanzibar/.test(l.label)), false, "no park fees in Zanzibar");
  assert.ok(proposalOptions(cfg, d).areas.some((a) => a.id === "x-zanzibar"));
  assert.deepEqual(draftProblems(cfg, d), []);
});

test("staff can quote what guests can't: short notice, repeat areas", () => {
  const d = draft({ trip: { startDate: "2026-10-19", totalNights: 4, stops: [{ areaId: "tarangire", nights: 1, lodgeId: "tarangire-comfort" }, { areaId: "central-serengeti", nights: 1, lodgeId: "central-serengeti-comfort" }, { areaId: "tarangire", nights: 1, lodgeId: "tarangire-comfort" }] } });
  assert.equal(proposalQuote(cfg, d, TODAY).ok, true);
});

test("the price guard removes prices the staff member didn't give", () => {
  const prev = draft();
  const next = draft({
    customLodges: [{ id: "x-lemala", name: "Lemala Ewanjan", areaId: "central-serengeti", rate: { double: 520, single: 777, triple: 0, child: 260 } }],
    trip: { extraLines: [{ group: "meals", label: "Christmas dinner", per: "person", price: 60, childPrice: 35 }, { group: "transport", label: "Flight", per: "person", price: 395, childPrice: 395 }] },
  });
  const { draft: d, warnings } = guardPrices(next, prev, "Use Lemala Ewanjan $520 pp sharing, child 260. Christmas dinner $60 per adult, $30 per child. Add a flight.");
  assert.equal(d.customLodges[0].rate.double, 520);
  assert.equal(d.customLodges[0].rate.child, 260);
  assert.equal(d.customLodges[0].rate.single, 0, "invented single rate removed");
  assert.equal(d.trip.extraLines[0].price, 60);
  assert.equal(d.trip.extraLines[0].childPrice, 0, "35 wasn't given");
  assert.equal(d.trip.extraLines[1].price, 0, "flight price wasn't given");
  assert.equal(warnings.length, 4);
  assert.ok(draftProblems(cfg, d).some((p) => /Flight/.test(p)));
});

test("the price guard accepts a room rate split per person and prices already in the proposal", () => {
  const prev = draft({ trip: { extraLines: [{ group: "transport", label: "Flight", per: "person", price: 395, childPrice: 395 }] } });
  const next = draft({ customLodges: [{ name: "Camp", areaId: "tarangire", rate: { double: 450, single: 0, triple: 0, child: 0 } }], trip: { extraLines: prev.trip.extraLines } });
  const { warnings } = guardPrices(next, prev, "Add Camp at $900 per room per night for two");
  assert.deepEqual(warnings, []);
});

test("a fly-in place (Zanzibar) has no vehicle or guide days and no road transit through Ngorongoro", () => {
  const stops = [{ areaId: "tarangire", nights: 1, lodgeId: "tarangire-comfort" }, { areaId: "central-serengeti", nights: 2, lodgeId: "central-serengeti-comfort" }, { areaId: "x-zanzibar", nights: 3, lodgeId: "x-baraza" }];
  const mk = (side: string) => draft({
    customAreas: [{ id: "x-zanzibar", name: "Zanzibar", feeZoneId: "", side }],
    customLodges: [{ id: "x-baraza", name: "Baraza", areaId: "x-zanzibar", rate: { double: 480, single: 0, triple: 0, child: 240 } }],
    trip: { totalNights: 7, stops },
  });
  const fly = proposalQuote(cfg, mk("away"), TODAY), road = proposalQuote(cfg, mk("east"), TODAY);
  assert.equal(fly.ok, true, fly.errors.join("; "));
  const days = (q: typeof fly) => Number(q.lines.find((l) => /^Safari vehicle/.test(l.label))!.label.match(/(\d+) days/)![1]);
  assert.equal(days(fly), 3 + cfg.settings.vehicleDaysExtra, "3 safari nights, not the 3 beach nights");
  assert.equal(days(road), 6 + cfg.settings.vehicleDaysExtra);
  const transit = (q: typeof fly) => q.lines.filter((l) => /transit/.test(l.label) && !/vehicle/.test(l.label)).reduce((a, l) => a + l.cost, 0);
  assert.ok(transit(fly) < transit(road), "flying out of the Serengeti doesn't drive back through the NCA");
});

test("prices from the guide's Known prices section are allowed without being typed", () => {
  const prev = draft();
  const next = draft({ trip: { extraLines: [{ group: "transport", label: "Spanish-speaking guide", per: "booking", price: 50, childPrice: 0, times: 6 }] } });
  assert.equal(guardPrices(next, prev, "they want a Spanish-speaking guide").warnings.length, 1, "not allowed without the known price");
  const { draft: d, warnings } = guardPrices(next, prev, "they want a Spanish-speaking guide", [50]);
  assert.deepEqual(warnings, []);
  assert.equal(d.trip.extraLines[0].price, 50);
});

test("a day visit to a park from outside it charges park entry only, no concession", () => {
  const trip = (dayTrip?: any) => ({ totalNights: 3, childAges: [8], stops: [{ areaId: "karatu", nights: 2, lodgeId: "karatu-comfort", ...(dayTrip ? { dayTrip } : {}) }] });
  const plain = proposalQuote(cfg, draft({ trip: trip() }), TODAY);
  const visit = proposalQuote(cfg, draft({ trip: trip({ feeZoneId: "tarangire", days: 1 }) }), TODAY);
  assert.equal(visit.ok, true, visit.errors.join("; "));
  const z = cfg.feeZones.find((x) => x.id === "tarangire")!;
  assert.equal(r2(visit.totals.park - plain.totals.park), r2(2 * z.adultDay + z.childDay));
  assert.ok(!visit.lines.some((l) => /concession/i.test(l.label) && !/no concession/.test(l.label)));
  // more days than nights there, or no park chosen → a problem to fix
  assert.equal(proposalQuote(cfg, draft({ trip: trip({ feeZoneId: "tarangire", days: 3 }) }), TODAY).ok, false);
  assert.equal(proposalQuote(cfg, draft({ trip: trip({ feeZoneId: "", days: 1 }) }), TODAY).ok, false);
  // the guest planner ignores it
  const pub = quote(cfg, { startDate: "2026-11-08", adults: 2, childAges: [8], totalNights: 3, stops: [{ areaId: "karatu", nights: 2, lodgeId: "karatu-comfort", dayTrip: { feeZoneId: "tarangire", days: 1 } }] }, TODAY);
  assert.equal(pub.totals.park, quote(cfg, { startDate: "2026-11-08", adults: 2, childAges: [8], totalNights: 3, stops: [{ areaId: "karatu", nights: 2, lodgeId: "karatu-comfort" }] }, TODAY).totals.park);
});

test("a day visit into the Ngorongoro area covers the crater day's entry", () => {
  const trip = { totalNights: 3, childAges: [], addons: ["crater"], stops: [{ areaId: "karatu", nights: 2, lodgeId: "karatu-comfort", dayTrip: { feeZoneId: cfg.settings.ncaZoneId, days: 1 } }] };
  const q = proposalQuote(cfg, draft({ trip }), TODAY);
  assert.equal(q.ok, true, q.errors.join("; "));
  assert.equal(q.lines.filter((l) => /Ngorongoro|NCA/i.test(l.label) && /entry/.test(l.label)).length, 1);
});

test("night 1 can be somewhere other than Arusha, priced like a one-night stop", () => {
  const plain = proposalQuote(cfg, draft(), TODAY);
  // empty arrival = the standard Arusha night at the fixed rate
  assert.ok(plain.lines.some((l) => /^Night 1 Arusha/.test(l.label)));
  // Karatu (outside the parks): the camp's own rate for night 1, no park fees, no fixed Arusha line
  const kar = proposalQuote(cfg, draft({ arrival: { areaId: "karatu", lodgeId: "karatu-comfort" } }), TODAY);
  assert.equal(kar.ok, true, kar.errors.join("; "));
  assert.ok(!kar.lines.some((l) => /Arusha/.test(l.label) && l.group === "accommodation"));
  assert.ok(kar.lines.some((l) => /^Night 1 Karatu.*karatu|^Night 1 Karatu/i.test(l.label)));
  assert.equal(kar.totals.park, plain.totals.park);
  // a camp inside a park: entry, concession and vehicle entry for that night
  const tar = proposalQuote(cfg, draft({ arrival: { areaId: "tarangire", lodgeId: "tarangire-comfort" } }), TODAY);
  assert.equal(tar.ok, true, tar.errors.join("; "));
  assert.ok(tar.totals.park > plain.totals.park);
  // no camp chosen → a problem to fix; a typed-in rate replaces the camp's rate
  assert.equal(proposalQuote(cfg, draft({ arrival: { areaId: "karatu", lodgeId: "" } }), TODAY).ok, false);
  const typed = proposalQuote(cfg, draft({ arrival: { areaId: "karatu", lodgeId: "karatu-comfort", rate: { single: 0, double: 100, triple: 0, child: 40 } } }), TODAY);
  assert.equal(typed.lines.find((l) => /^Night 1 /.test(l.label))!.cost, 2 * 100 + 40);
  // the public planner ignores it
  assert.equal(quote(cfg, { ...base(), arrival: { areaId: "karatu", lodgeId: "karatu-comfort" } }, TODAY).totals.total, quote(cfg, base(), TODAY).totals.total);
});

test("a day visit to a park on night 1 works from Arusha and from another place", () => {
  const plain = proposalQuote(cfg, draft(), TODAY);
  const z = cfg.feeZones.find((x) => x.id === "tarangire")!;
  const veh = z.vehicleDay * plain.people.vehicles;
  for (const arrival of [{ areaId: "", lodgeId: "" }, { areaId: "karatu", lodgeId: "karatu-comfort" }]) {
    const noVisit = proposalQuote(cfg, draft({ arrival }), TODAY);
    const visit = proposalQuote(cfg, draft({ arrival: { ...arrival, dayTrip: { feeZoneId: "tarangire", days: 1 } } }), TODAY);
    assert.equal(visit.ok, true, visit.errors.join("; "));
    assert.equal(r2(visit.totals.park - noVisit.totals.park), r2(2 * z.adultDay + z.childDay + veh));
  }
  // Arusha stays the fixed-rate hotel night
  assert.ok(proposalQuote(cfg, draft({ arrival: { areaId: "", lodgeId: "", dayTrip: { feeZoneId: "tarangire", days: 1 } } }), TODAY).lines.some((l) => /^Night 1 Arusha/.test(l.label)));
  // no park chosen → a problem to fix
  assert.equal(proposalQuote(cfg, draft({ arrival: { areaId: "", lodgeId: "", dayTrip: { feeZoneId: "", days: 1 } } }), TODAY).ok, false);
});

// Staff proposals (/team): a trip built from the live planner data plus things the planner can't do on its own:
// camps and areas that aren't in admin (with rates typed in by staff), a rate for a stop whose camp has no rate for
// those dates, and extra cost lines (flights, holiday supplements, a Christmas dinner …).
// All prices are worked out by the planner engine with the admin fee and margin from Costs & rules.
// Gemini only turns a staff instruction into these structured changes; see guardPrices() for the price check.
import { quote, publicOptions, CATEGORIES, type Config, type Category, type Side, type ChildBand, type ExtraLine, type StopRate, type DayTrip, type Group } from "./engine";

export type CustomArea = { id: string; name: string; feeZoneId: string; side: Side; blurb: string };
export type CustomLodge = {
  id: string; name: string; areaId: string; category: Category; insidePark: boolean; feeZoneId?: string;
  childBands?: ChildBand[]; description: string; images: string[]; rate: StopRate;
};
export type DraftStop = { areaId: string; nights: number; lodgeId: string; rate?: StopRate; dayTrip?: DayTrip; text?: string };
// Night 1: empty areaId = the standard Arusha hotel (fixed rate); otherwise a camp in that area, priced like a stop.
export type DraftArrival = { areaId: string; lodgeId: string; rate?: StopRate; dayTrip?: DayTrip; text?: string };
export type Draft = {
  client: string;
  lang: string;
  trip: { startDate: string; adults: number; childAges: number[]; totalNights: number; stops: DraftStop[]; addons: string[]; extraLines: ExtraLine[] };
  arrival: DraftArrival;
  customAreas: CustomArea[];
  customLodges: CustomLodge[];
  letter: string[]; // postcard paragraphs from Joshua; empty = the standard text
  notes: string[]; // extra notes on the price page
  lastDay: { title: string; text: string }; // replaces the "back to Arusha" day (e.g. a trip that ends in Zanzibar); empty = standard
};

export const LANGS = ["en", "nl", "de", "fr", "it", "es"];
const GROUPS: Group[] = ["park", "transport", "accommodation", "meals", "extras"];
const SIDES: Side[] = ["east", "nca", "west", "away"];
const str = (v: unknown, max = 200) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const para = (v: unknown, max = 1500) => String(v ?? "").replace(/[ \t]+/g, " ").trim().slice(0, max);
const num = (v: unknown, max = 100000) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.min(max, Math.round(n * 100) / 100) : 0; };
const int = (v: unknown, min: number, max: number) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min; };
const arr = <T>(v: unknown, max: number, f: (x: any) => T | null): T[] => (Array.isArray(v) ? v.slice(0, max).map(f).filter((x): x is T => x != null) : []);
const rate = (v: any): StopRate => ({ single: num(v?.single), double: num(v?.double), triple: num(v?.triple), child: num(v?.child) });
const hasRate = (v: any) => v && typeof v === "object" && ["single", "double", "triple", "child"].some((k) => Number(v[k]) > 0);
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);

/** Coerces anything (a saved proposal, the editor, Gemini's answer) into a clean Draft. */
export function cleanDraft(raw: any): Draft {
  const t = raw?.trip ?? {};
  const customAreas = arr(raw?.customAreas, 10, (a): CustomArea | null => {
    const name = str(a?.name, 80);
    if (!name) return null;
    return { id: /^x-[a-z0-9-]{1,40}$/.test(a?.id) ? a.id : `x-${slug(name) || "area"}`, name, feeZoneId: str(a?.feeZoneId, 40), side: SIDES.includes(a?.side) ? a.side : "east", blurb: para(a?.blurb, 300) };
  });
  const customLodges = arr(raw?.customLodges, 20, (l): CustomLodge | null => {
    const name = str(l?.name, 100);
    if (!name) return null;
    return {
      id: /^x-[a-z0-9-]{1,40}$/.test(l?.id) ? l.id : `x-${slug(name) || "camp"}`, name, areaId: str(l?.areaId, 60),
      category: CATEGORIES.some((c) => c.id === l?.category) ? l.category : "comfort", insidePark: l?.insidePark === true,
      ...(l?.feeZoneId ? { feeZoneId: str(l.feeZoneId, 40) } : {}),
      childBands: arr(l?.childBands, 6, (b) => (Number.isFinite(+b?.from) && Number.isFinite(+b?.to) ? { from: int(b.from, 0, 17), to: int(b.to, 0, 17), ...(b?.pct != null && b.pct !== "" ? { pct: num(b.pct, 100) } : {}) } : null)),
      description: para(l?.description, 300), images: arr(l?.images, 6, (i) => (/^[a-f0-9-]{36}\.(webp|jpg|png)$/.test(i) ? String(i) : null)), rate: rate(l?.rate),
    };
  });
  return {
    client: str(raw?.client, 100),
    lang: LANGS.includes(raw?.lang) ? raw.lang : "en",
    trip: {
      startDate: /^\d{4}-\d{2}-\d{2}$/.test(t.startDate) ? t.startDate : "",
      adults: int(t.adults, 1, 60),
      childAges: arr(t.childAges, 30, (a) => int(a, 0, 17)),
      totalNights: int(t.totalNights, 1, 60),
      stops: arr(t.stops, 20, (s): DraftStop | null => ({
        areaId: str(s?.areaId, 60), nights: int(s?.nights, 1, 30), lodgeId: str(s?.lodgeId, 60),
        ...(hasRate(s?.rate) ? { rate: rate(s.rate) } : {}),
        ...(s?.dayTrip && typeof s.dayTrip === "object" ? { dayTrip: { feeZoneId: str(s.dayTrip.feeZoneId, 40), days: int(s.dayTrip.days ?? 1, 1, 30) } } : {}),
        ...(para(s?.text, 400) ? { text: para(s.text, 400) } : {}),
      })),
      addons: arr(t.addons, 10, (x) => str(x, 40) || null),
      extraLines: arr(t.extraLines, 20, (x): ExtraLine | null => {
        const label = str(x?.label, 100);
        if (!label) return null;
        return { group: GROUPS.includes(x?.group) ? x.group : "accommodation", label, per: ["person", "vehicle", "booking"].includes(x?.per) ? x.per : "person", price: num(x?.price), childPrice: num(x?.childPrice), times: int(x?.times ?? 1, 1, 60) };
      }),
    },
    arrival: ((a: any): DraftArrival => {
      const areaId = str(a?.areaId, 60);
      const dayTrip = a?.dayTrip && typeof a.dayTrip === "object" ? { dayTrip: { feeZoneId: str(a.dayTrip.feeZoneId, 40), days: 1 } } : {};
      if (!areaId) return { areaId: "", lodgeId: "", ...dayTrip };
      return { areaId, lodgeId: str(a?.lodgeId, 60), ...(hasRate(a?.rate) ? { rate: rate(a.rate) } : {}), ...dayTrip, ...(para(a?.text, 400) ? { text: para(a.text, 400) } : {}) };
    })(raw?.arrival),
    customAreas,
    customLodges,
    letter: arr(raw?.letter, 3, (p) => para(p, 700) || null),
    notes: arr(raw?.notes, 6, (p) => para(p, 300) || null),
    lastDay: { title: str(raw?.lastDay?.title, 100), text: para(raw?.lastDay?.text, 400) },
  };
}

/** The live config plus the proposal's own camps and areas (each custom camp gets its typed rate all year). */
export function proposalConfig(cfg: Config, d: Draft): Config {
  const c: Config = { ...cfg, areas: [...cfg.areas], lodges: [...cfg.lodges] };
  for (const a of d.customAreas) {
    if (c.areas.some((x) => x.id === a.id)) continue;
    c.areas.push({ id: a.id, name: a.name, feeZoneId: c.feeZones.some((z) => z.id === a.feeZoneId) ? a.feeZoneId : "", side: a.side, minNights: 1, active: true, blurb: a.blurb });
  }
  for (const l of d.customLodges) {
    if (c.lodges.some((x) => x.id === l.id)) continue;
    c.lodges.push({
      id: l.id, name: l.name, areaId: l.areaId, category: l.category, active: true, insidePark: l.insidePark,
      ...(l.feeZoneId && c.feeZones.some((z) => z.id === l.feeZoneId) ? { feeZoneId: l.feeZoneId } : {}),
      ...(l.childBands?.length ? { childBands: l.childBands } : {}),
      description: l.description, images: l.images,
      periods: [{ season: "rate entered by staff", from: "01-01", to: "12-31", ...l.rate }],
    });
  }
  return c;
}

export const proposalQuote = (cfg: Config, d: Draft, today?: string) => {
  const c = proposalConfig(cfg, d);
  // a staff-typed stop rate only applies when it has a double rate (the base for children and rooms)
  const stops = d.trip.stops.map((s) => ({ areaId: s.areaId, nights: s.nights, lodgeId: s.lodgeId, ...(s.rate && s.rate.double > 0 ? { rate: s.rate } : {}), ...(s.dayTrip ? { dayTrip: s.dayTrip } : {}) }));
  const a = d.arrival;
  const arrival = a.areaId || a.dayTrip ? { areaId: a.areaId, lodgeId: a.areaId ? a.lodgeId : "", ...(a.areaId && a.rate && a.rate.double > 0 ? { rate: a.rate } : {}), ...(a.dayTrip ? { dayTrip: a.dayTrip } : {}) } : undefined;
  return quote(c, { ...d.trip, stops, ...(arrival ? { arrival } : {}) }, today, { staff: true });
};

/** Options for the PDF page: the public options of the proposal's config, with stop texts and the custom letter. */
export function proposalOptions(cfg: Config, d: Draft) {
  return publicOptions(proposalConfig(cfg, d));
}

/** What Gemini is told about the live planner data: names and ids only, no rates. */
export function plannerFacts(cfg: Config) {
  return {
    feeZones: cfg.feeZones.map((z) => ({ id: z.id, name: z.name })),
    areas: cfg.areas.filter((a) => a.active).map((a) => ({ id: a.id, name: a.name, side: a.side, feeZoneId: a.feeZoneId, minNights: a.minNights, dayText: a.blurb || "" })),
    lodges: cfg.lodges.filter((l) => l.active).map((l) => ({ id: l.id, name: l.name, areaId: l.areaId, category: l.category, insidePark: !!l.insidePark, about: l.description || "", rateDates: (l.periods || []).map((p) => `${p.from}..${p.to}`) })),
    addons: (cfg.addons || []).filter((a) => a.active).map((a) => ({ id: a.id, name: a.name })),
  };
}

// Every price Gemini puts in must come from the staff member: a number in their instruction or already in the
// proposal (also half or a third of one, for per-room rates turned into per-person ones). Anything else is set to 0
// and reported, so the staff member types the real figure. A cheap model can't slip an invented rate into a quote.
// known: Golden Dust's fixed prices from the "Known prices" section of ai/proposal-guide.md.
export function guardPrices(next: Draft, prev: Draft, instruction: string, known: number[] = []): { draft: Draft; warnings: string[] } {
  const allowed = new Set<number>();
  const add = (n: number) => { if (n > 0) for (const v of [n, n / 2, n / 3]) allowed.add(Math.round(v * 100) / 100); };
  known.forEach(add);
  for (const m of instruction.replace(/(\d),(\d{3})\b/g, "$1$2").matchAll(/\d+(?:\.\d+)?/g)) add(Number(m[0]));
  const prevNums = (d: Draft) => [
    ...d.customLodges.flatMap((l) => Object.values(l.rate)),
    ...d.trip.stops.flatMap((s) => (s.rate ? Object.values(s.rate) : [])),
    ...(d.arrival?.rate ? Object.values(d.arrival.rate) : []),
    ...d.trip.extraLines.flatMap((x) => [x.price, x.childPrice]),
  ];
  for (const n of prevNums(prev)) add(n);
  const ok = (n: number) => n === 0 || allowed.has(Math.round(n * 100) / 100);
  const warnings: string[] = [];
  const d: Draft = JSON.parse(JSON.stringify(next));
  const fixRate = (r: StopRate, where: string) => {
    for (const k of ["single", "double", "triple", "child"] as const) if (!ok(r[k])) { warnings.push(`The AI suggested $${r[k]} as the ${k} rate for ${where}, but that figure isn't in your instructions. Enter the real rate.`); r[k] = 0; }
  };
  d.customLodges.forEach((l) => fixRate(l.rate, l.name));
  d.trip.stops.forEach((s) => s.rate && fixRate(s.rate, `the stop in ${s.areaId}`));
  if (d.arrival?.rate) fixRate(d.arrival.rate, "night 1");
  d.trip.extraLines.forEach((x) => {
    if (!ok(x.price)) { warnings.push(`The AI suggested $${x.price} for "${x.label}", but that figure isn't in your instructions. Enter the real price.`); x.price = 0; }
    if (!ok(x.childPrice)) { warnings.push(`The AI suggested a child price of $${x.childPrice} for "${x.label}", but that figure isn't in your instructions. Enter the real price.`); x.childPrice = 0; }
  });
  return { draft: d, warnings };
}

/** Problems a staff member must fix before the price can be trusted (besides the engine's own errors). */
export function draftProblems(cfg: Config, d: Draft): string[] {
  const c = proposalConfig(cfg, d);
  const out: string[] = [];
  for (const l of d.customLodges) {
    if (!c.areas.some((a) => a.id === l.areaId)) out.push(`${l.name}: choose its area.`);
    if (!(l.rate.double > 0)) out.push(`${l.name}: enter the rate per person sharing (double).`);
  }
  for (const x of d.trip.extraLines) if (!(x.price > 0)) out.push(`"${x.label}": enter the price.`);
  if (d.arrival.areaId && d.arrival.rate && !(d.arrival.rate.double > 0)) out.push(`The rate you entered for night 1 (${c.lodges.find((l) => l.id === d.arrival.lodgeId)?.name ?? "the arrival camp"}) needs a double rate per person.`);
  for (const s of d.trip.stops) if (s.rate && !(s.rate.double > 0)) out.push(`The rate you entered for ${c.lodges.find((l) => l.id === s.lodgeId)?.name ?? "a stop"} needs a double rate per person.`);
  return out;
}

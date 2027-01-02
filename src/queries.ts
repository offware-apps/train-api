import { z } from "zod";
import { cityLabel, cityKey } from "./directory";
import type { State } from "./load";
import { lastDepartureDate, type Journey, type Match } from "./search";
import { sncfInterrailFee, INTERRAIL_FEES_CHECKED, INTERRAIL_FEES_URL } from "./operators/interrail-fees";

const place = z.string().trim().min(1).max(200);
const departure = {
  from: place,
  night: z.enum(["only", "exclude"]).optional().describe("Only sleeper arrivals, or no sleeper trains"),
  date: z.iso.date().describe("Local departure date, YYYY-MM-DD"),
  time: z.iso.time({ precision: -1 }).optional().describe("Earliest departure, local HH:MM"),
};

export const inputs = {
  places: z.strictObject({ q: place }),
  journeys: z.strictObject({
    ...departure, to: place,
    results: z.int().min(1).max(10).optional(),
    maxTrains: z.int().min(1).max(6).optional(),
  }),
  reachable: z.strictObject({
    ...departure,
    maxTrains: z.int().min(1).max(4).optional(),
    limit: z.int().min(1).max(100).optional(),
  }),
  coverage: z.strictObject({}),
};

export class QueryError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function summary({ id, name, kind }: Match) {
  return { id, name, kind };
}

function resolve({ network, directory, loadingCities }: State, name: string) {
  // Preserve the exact station or town ID chosen from a places result.
  const own = network.resolve(name);
  if (own?.id === name || (own?.kind === "city" && own.id === name.toLowerCase())) return own;
  if (loadingCities) throw new QueryError(503, "City names are loading. Retry shortly.");
  const city = directory?.get(name);
  const link = city && directory?.served(city);
  const match = link ? network.resolve(link) : own;
  if (city && !link && (!match || (match.id !== name && cityKey(match.name) !== cityKey(name)))) {
    throw new QueryError(422, `No timetable for ${cityLabel(city)}`);
  }
  if (!match) throw new QueryError(404, `unknown place: ${name}`);
  return match;
}

function annotate({ loaded }: State, journeys: Journey[]) {
  const used = new Set(journeys.flatMap((j) => j.legs.map((leg) => leg.operator)));
  const operators = loaded.index.operators.filter((op) => used.has(op?.id)).map((op) => {
    const pass = op.passes.find((p) => p?.id === loaded.pass)!;
    return { id: op.id, bookingUrl: pass.bookingUrl, note: pass.note };
  });
  return {
    timetables: loaded.index.dataAsOf ?? loaded.index.updatedAt,
    pass: loaded.pass,
    unavailable: loaded.unavailable,
    seat: loaded.pass === "interrail" ? "unknown" : "free",
    sources: [...used].map((id) => loaded.sources.get(id) ?? id),
    operators,
  };
}

export function query(state: State, name: keyof typeof inputs, raw: unknown) {
  const { network, loaded } = state;
  const cities = state.directory?.entry ?? loaded.index.cities;
  if (name === "coverage") {
    inputs.coverage.parse(raw);
    return {
      pass: loaded.pass,
      unavailable: loaded.unavailable,
      timetables: loaded.index.dataAsOf ?? loaded.index.updatedAt,
      ...(state.directory && cities ? { directory: {
        entries: cities.count, sources: cities.sources,
      } } : {}),
      operators: loaded.bundles.map((b) => ({
        id: b.operator, source: loaded.sources.get(b.operator),
        firstDate: b.dates[0], lastDate: lastDepartureDate(b), stations: b.stations.length,
      })),
    };
  }
  if (name === "places") {
    const { q } = inputs.places.parse(raw);
    if (state.loadingCities) throw new QueryError(503, "City names are loading. Retry shortly.");
    const places = network.find(q, 10).map((m) => ({
      ...summary(m),
      stations: m.places.flatMap((i) => network.places[i]?.stations ?? []),
    }));
    if (!state.directory) return { places, unavailable: loaded.unavailable };
    const hits = state.directory.search(q, 10);
    const extra = hits.filter(row => !state.directory?.served(row)).map(row => ({
      id: row[0], name: cityLabel(row), kind: "city", stations: [], timetable: false,
    }));
    const exact = state.directory.get(q);
    // A translated name, in full or in part, finds a city its stations do not name.
    for (const row of hits) {
      const link = state.directory.served(row);
      if (!link || places.some(p => p.id === link)) continue;
      const match = network.resolve(link);
      if (!match) continue;
      const place = { ...summary(match), stations: match.places.flatMap(i => network.places[i]?.stations ?? []) };
      if (row === exact) places.unshift(place);
      else places.push(place);
    }
    const first = extra[0]?.id === exact?.[0] && !places.some(p => cityKey(p.name) === cityKey(q) || p.id === q);
    return { places: (first ? [...extra.slice(0, 1), ...places, ...extra.slice(1)] : [...places, ...extra]).slice(0, 10),
      sources: cities?.sources, unavailable: loaded.unavailable };
  }
  function checkDate(date: string) {
    const dates = network.dates();
    if (date >= dates[0]! && date <= dates.at(-1)!) return;
    const end = loaded.bundles.map(lastDepartureDate).sort().at(-1)!;
    if (date < dates[0]! || date > end) {
      throw new QueryError(422, `Date outside timetable coverage (${dates[0]} to ${end})`);
    }
  }
  if (name === "reachable") {
    const args = inputs.reachable.parse(raw);
    checkDate(args.date);
    const from = resolve(state, args.from);
    const reach = network.reachable(from, args.date, { time: args.time, maxTrains: args.maxTrains ?? 3, night: args.night });
    const places = [...reach].map(([i, journey]) => {
      const p = network.places[i]!;
      return { place: { id: p.id, name: p.name, lat: p.lat, lon: p.lon }, journey };
    }).sort((a, b) => a.journey.duration - b.journey.duration).slice(0, args.limit);
    return { from: summary(from), date: args.date, places, total: reach.size, ...annotate(state, places.map((p) => p.journey)) };
  }
  const args = inputs.journeys.parse(raw);
  checkDate(args.date);
  const from = resolve(state, args.from);
  const to = resolve(state, args.to);
  if (from.places.some((i) => to.places.includes(i))) {
    throw new QueryError(400, "Origin and destination overlap. Choose two distinct places.");
  }
  const journeys = network.journeys(from, to, args.date, args);
  const results = journeys.map((j) => ({
    ...j,
    legs: j.legs.map((leg) => {
      if (loaded.pass !== "interrail" || leg.operator !== "sncf") return leg;
      const fee = sncfInterrailFee(leg.category, leg.from, leg.to);
      if (!fee) return leg;
      const reservation = { ...fee, currency: "EUR", class: 2, indicative: true, checked: INTERRAIL_FEES_CHECKED, source: INTERRAIL_FEES_URL };
      return { ...leg, reservation };
    }),
  }));
  return {
    from: summary(from), to: summary(to), date: args.date, journeys: results,
    ...annotate(state, journeys),
  };
}

export function queryError(error: unknown): QueryError {
  if (error instanceof QueryError) return error;
  if (error instanceof z.ZodError) {
    const messages = error.issues.map((i) => [i.path.join("."), i.message].filter(Boolean).join(": "));
    return new QueryError(400, messages.join(", "));
  }
  console.error("[train-api] journey search failed:", error);
  return new QueryError(500, "Journey search failed");
}

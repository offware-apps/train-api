import { createHash } from "node:crypto";
import { encodeBundle, type BundleStation } from "./bundle";
import { encodeCompact } from "./compact";
import { PASSES, PASS_INFO, type PassId, type PassInfo, type Train, type Trip } from "./format";
import { INTERRAIL_BY_OPERATOR } from "./operators/interrail";
import { sncfFeeTable } from "./operators/interrail-fees";

/**
 * The static API: plain JSON files, so it can be hosted for free and never needs a
 * server. Layout (all under /v1/):
 *
 *   index.json                          what is published, how fresh, per pass
 *   <operator>/stations.json            [{ id, name }] — id is the URL slug
 *   <operator>/<pass>/all.json          every bookable train, compact snapshot
 *   <operator>/<pass>/from/<id>.json    the trains leaving one station, compact snapshot
 *   sncf/interrail/fees.json            what a pass holder pays to reserve each SNCF train
 *
 * Search by origin, destination and date = fetch `from/<origin>.json` and filter.
 */

export interface ApiFile {
  /** Path under the API root, e.g. "v1/sncf/interrail/all.json". */
  path: string;
  body: unknown;
}

export interface ApiIndex {
  version: 1;
  updatedAt: string;
  operators: {
    id: string;
    source: string;
    dates: string[];
    stationCount: number;
    passes: (PassInfo & { trainCount: number; sha256?: string })[];
  }[];
}

/** URL-safe station id: accents folded, lowercase, dashes. "PARIS (intramuros)" → "paris-intramuros". */
export function stationId(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function bookableFor(trains: Train[], pass: PassId): Train[] {
  return trains.filter((t) => t.passes[pass]?.bookable);
}

/** Build every API file for one operator's trains. */
export function buildOperatorApi(
  operator: string,
  source: string,
  trains: Train[],
): { files: ApiFile[]; entry: ApiIndex["operators"][number] } {
  const names = [...new Set(trains.flatMap((t) => [t.origin, t.destination]))].sort();
  const ids = new Map<string, string>();
  const used = new Set<string>();
  for (const n of names) {
    // Two names folding to one id would overwrite each other's file: suffix the later one.
    const base = stationId(n) || "station";
    let id = base;
    for (let k = 2; used.has(id); k++) id = `${base}-${k}`;
    used.add(id);
    ids.set(n, id);
  }
  const files: ApiFile[] = [
    { path: `v1/${operator}/stations.json`, body: names.map((n) => ({ id: ids.get(n), name: n })) },
  ];
  const passes: ApiIndex["operators"][number]["passes"] = [];
  for (const pass of PASSES) {
    const ok = bookableFor(trains, pass);
    if (ok.length === 0) continue;
    const own = pass === "interrail" ? INTERRAIL_BY_OPERATOR[operator] : undefined;
    const fees = operator === "sncf" && pass === "interrail" ? `v1/${operator}/${pass}/fees.json` : undefined;
    const body = encodeCompact(ok);
    passes.push({ ...PASS_INFO[pass], ...own, ...(fees ? { fees } : {}), trainCount: ok.length,
      sha256: fingerprint(JSON.stringify(body)) });
    if (fees) files.push({ path: fees, body: sncfFeeTable() });
    files.push({ path: `v1/${operator}/${pass}/all.json`, body });
    const byOrigin = new Map<string, Train[]>();
    for (const t of ok) {
      const list = byOrigin.get(t.origin);
      if (list) list.push(t);
      else byOrigin.set(t.origin, [t]);
    }
    for (const [origin, list] of byOrigin) {
      files.push({ path: `v1/${operator}/${pass}/from/${ids.get(origin)}.json`, body: encodeCompact(list) });
    }
  }
  const dates = [...new Set(trains.map((t) => t.date))].sort();
  return { files, entry: { id: operator, source, dates, stationCount: names.length, passes } };
}

export function buildIndex(updatedAt: string, operators: ApiIndex["operators"]): ApiFile {
  const body: ApiIndex = { version: 1, updatedAt, operators };
  return { path: "v1/index.json", body };
}

/**
 * The v2 files: per operator, one trip bundle per pass (`<operator>/<pass>.json`) and its
 * stations with their coordinates (`<operator>/stations.json`), so a client can show every
 * station before downloading any bundle. Layout (all under /v2/):
 *
 *   index.json                 what is published, how fresh, each bundle's size
 *   <operator>/stations.json   [[name, lat | null, lon | null], …]
 *   <operator>/<pass>.json     the operator's trips for the pass (src/bundle.ts)
 */
export interface ApiIndexV2 {
  cities?: { count: number; sha256: string; sources: string[] };
  version: 2;
  updatedAt: string;
  /** Oldest source timestamp when a local build includes older imports. */
  dataAsOf?: string;
  operators: {
    id: string;
    source: string;
    dates: string[];
    stationCount: number;
    /** Stations with coordinates. */
    locatedCount: number;
    stationsSha256?: string;
    passes: (PassInfo & { tripCount: number; bytes: number; sha256?: string })[];
  }[];
}

function minutesOf(hhmm: string): number {
  return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
}

/** v1 rows as two-stop trips, for a source with no stop lists (SNCF's tgvmax). */
export function tripsFromTrains(trains: Train[]): Trip[] {
  return trains.map((t) => {
    const dep = minutesOf(t.depart);
    let arr = minutesOf(t.arrive);
    if (arr < dep) arr += 1440;
    const trip: Trip = {
      operator: t.operator,
      trainNo: t.trainNo,
      dates: [t.date],
      stops: [
        { station: t.origin, arr: dep, dep },
        { station: t.destination, arr, dep: arr },
      ],
      passes: t.passes,
    };
    if (t.category) trip.category = t.category;
    return trip;
  });
}

export function fingerprint(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Loaders refuse a bundle with a clock going backwards, so such a trip is left out. */
function runsForward({ stops }: Trip): boolean {
  return stops.every((s, i) => s.dep >= s.arr && (!i || s.arr >= stops[i - 1]!.dep));
}

/** Build the v2 files for one operator's trips. */
export function buildOperatorBundles(
  operator: string,
  source: string,
  trips: Trip[],
  coords: Map<string, [number, number]>,
): { files: ApiFile[]; entry: ApiIndexV2["operators"][number] } {
  const usable = trips.filter(runsForward);
  if (usable.length < trips.length) {
    console.error(`[build-api] ${operator}: ${trips.length - usable.length} trips with times going backwards left out`);
  }
  const files: ApiFile[] = [];
  const passes: ApiIndexV2["operators"][number]["passes"] = [];
  const stations = new Map<string, BundleStation>();
  for (const pass of PASSES) {
    const ok = usable.filter((t) => t.passes[pass]?.bookable);
    if (ok.length === 0) continue;
    const body = encodeBundle(operator, pass, ok, coords);
    for (const s of body.stations) stations.set(s[0], s);
    const own = pass === "interrail" ? INTERRAIL_BY_OPERATOR[operator] : undefined;
    const text = JSON.stringify(body);
    passes.push({ ...PASS_INFO[pass], ...own, tripCount: body.trips.length, bytes: Buffer.byteLength(text), sha256: fingerprint(text) });
    files.push({ path: `v2/${operator}/${pass}.json`, body });
  }
  const list = [...stations.values()].sort((a, b) => a[0].localeCompare(b[0]));
  files.push({ path: `v2/${operator}/stations.json`, body: list });
  const dates = [...new Set(usable.flatMap((t) => t.dates))].sort();
  return {
    files,
    entry: { id: operator, source, dates, stationCount: list.length, stationsSha256: fingerprint(JSON.stringify(list)),
      locatedCount: list.filter((s) => s[1] !== null).length, passes },
  };
}

export function buildIndexV2(updatedAt: string, operators: ApiIndexV2["operators"], cities?: ApiIndexV2["cities"]): ApiFile {
  const body: ApiIndexV2 = { version: 2, updatedAt, operators, ...(cities && { cities }) };
  return { path: "v2/index.json", body };
}

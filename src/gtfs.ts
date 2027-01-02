/**
 * Read a GTFS timetable (the open format most European operators publish) into the open
 * train format. Each kept trip becomes one `Train` per pair of stops it calls at, per date
 * it runs, so a row reads like the SNCF feed's: "this train goes from A to B that day".
 *
 * Files are streamed line by line: a national feed's stop_times.txt can run to gigabytes.
 */
import { createReadStream, existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { PassAvailability, PassId, Timetable, Train, Trip } from "./format";

/** One CSV line → fields. Handles quoted fields and doubled quotes; trims padding. */
export function parseCsvLine(line: string, separator = ","): string[] {
  const out: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === separator) {
      out.push(field.trim());
      field = "";
    } else field += c;
  }
  out.push(field.trim());
  return out;
}

/** Only the rows whose `column` passes `keep`, tested before the line is fully parsed. */
export interface RowFilter {
  column: string;
  keep(value: string): boolean;
}

/** The value of field `idx` in a CSV line, cheaply when the line allows it. */
function fieldAt(line: string, idx: number): string {
  if (idx === 0 && line[0] !== '"') {
    const end = line.indexOf(",");
    return (end < 0 ? line : line.slice(0, end)).trim();
  }
  if (idx === 0) {
    const end = line.indexOf('"', 1);
    if (end > 0 && line[end + 1] !== '"') return line.slice(1, end).trim();
  } else if (!line.includes('"')) return (line.split(",")[idx] ?? "").trim();
  return parseCsvLine(line)[idx] ?? "";
}

/**
 * Stream a GTFS table, calling `onRow` with each row keyed by column name. Missing file → no rows.
 * `filter` skips rows before parsing them: on a multi-gigabyte stop_times.txt most rows
 * belong to buses and trams.
 */
export async function readTable(
  dir: string,
  name: string,
  onRow: (row: Record<string, string>) => void,
  filter?: RowFilter,
): Promise<void> {
  const path = join(dir, `${name}.txt`);
  if (!existsSync(path)) return;
  const lines = createInterface({ input: createReadStream(path, "utf-8"), crlfDelay: Infinity });
  let header: string[] | null = null;
  let filterIdx = -1;
  for await (const line of lines) {
    if (!line.trim()) continue;
    if (!header) {
      header = parseCsvLine(line.replace(/^\uFEFF/, ""));
      if (filter) filterIdx = header.indexOf(filter.column);
      continue;
    }
    if (filter && filterIdx >= 0 && !filter.keep(fieldAt(line, filterIdx))) continue;
    const fields = parseCsvLine(line);
    const row: Record<string, string> = {};
    for (let i = 0; i < header.length; i++) row[header[i] as string] = fields[i] ?? "";
    onRow(row);
  }
}

/** What to keep from one operator's feed, and how its trains map to passes. */
export interface GtfsOperator {
  id: string;
  /** Attribution line for the API index: who publishes the data, under which licence. */
  source: string;
  /** Keep this route? `agency` is the route's agency name. Returns the train family kept, or null. */
  route(route: Record<string, string>, agency: string): string | null;
  /** The family a train is published under, where its route's alone doesn't tell a night train. */
  tripFamily?: (family: string, stops: { station: string; arr: number; dep: number }[]) => string | null;
  /**
   * Families whose trains only count between stations the other kept families also serve.
   * A national feed keeps its domestic Intercity this way between the long-distance
   * stations, so the snapshot stays small. Default: none.
   */
  narrow?: (family: string) => boolean;
  passes(family: string): Partial<Record<PassId, PassAvailability>>;
}

/** Stations of one name further apart than this are different places sharing the name. */
export const SAME_NAME_APART_KM = 3;

/** Kilometres between two [lat, lon], close enough at station scale. */
export function km(a: [number, number], b: [number, number]): number {
  const rad = Math.PI / 180;
  const x = (b[1] - a[1]) * rad * Math.cos(((a[0] + b[0]) / 2) * rad);
  const y = (b[0] - a[0]) * rad;
  return 6371 * Math.hypot(x, y);
}

/** "YYYYMMDD" → "YYYY-MM-DD". */
function isoDate(d: string): string {
  return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
}

export function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** Shared strings for the values every row repeats, so millions of rows don't each hold a copy. */
export function interner(): (s: string) => string {
  const seen = new Map<string, string>();
  return (s) => {
    const hit = seen.get(s);
    if (hit !== undefined) return hit;
    seen.set(s, s);
    return s;
  };
}

/** GTFS "25:10:00" → minutes after midnight of the service day (1510), or NaN. */
export function gtfsMinutes(t: string): number {
  const m = /^(\d{1,2}):(\d{2})/.exec(t);
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
}

function hhmm(min: number): string {
  const m = ((min % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/** The dates each service runs within [from, from + days). */
async function serviceDates(dir: string, from: string, days: number): Promise<Map<string, Set<string>>> {
  const window = Array.from({ length: days }, (_, i) => addDays(from, i));
  const inWindow = new Set(window);
  const out = new Map<string, Set<string>>();
  const get = (id: string): Set<string> => {
    let s = out.get(id);
    if (!s) out.set(id, (s = new Set()));
    return s;
  };
  const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  await readTable(dir, "calendar", (r) => {
    const start = isoDate(r.start_date ?? "");
    const end = isoDate(r.end_date ?? "");
    for (const d of window) {
      if (d < start || d > end) continue;
      const day = weekdays[new Date(`${d}T12:00:00Z`).getUTCDay()] as string;
      if (r[day] === "1") get(r.service_id ?? "").add(d);
    }
  });
  await readTable(dir, "calendar_dates", (r) => {
    const d = isoDate(r.date ?? "");
    if (!inWindow.has(d)) return;
    if (r.exception_type === "1") get(r.service_id ?? "").add(d);
    else if (r.exception_type === "2") out.get(r.service_id ?? "")?.delete(d);
  });
  return out;
}

/** One stop of a train: minutes after midnight of its service day, past 1440 the next day. */
export interface Call {
  seq: number;
  station: string;
  arr: number;
  dep: number;
  restrictions?: number;
}

/**
 * One `Train` per pair of the calls (in order), per date the train runs: "this train
 * goes from A to B that day". A departure past 24:00 is dated the next calendar day.
 */
export function pushStopPairs(
  out: Train[],
  str: (s: string) => string,
  operator: string,
  calls: Call[],
  runs: Iterable<string>,
  trainNo: string,
  category: string,
  passes: Partial<Record<PassId, PassAvailability>>,
): void {
  const no = str(trainNo);
  const dates = [...runs];
  for (let i = 0; i < calls.length; i++) {
    for (let j = i + 1; j < calls.length; j++) {
      const a = calls[i] as Call;
      const b = calls[j] as Call;
      if (a.station === b.station || b.arr < a.dep || ((a.restrictions ?? 0) & 1) || ((b.restrictions ?? 0) & 2)) continue;
      const shift = Math.floor(a.dep / 1440);
      const depart = str(hhmm(a.dep));
      const arrive = str(hhmm(b.arr));
      for (const d of dates) {
        out.push({
          operator,
          date: str(shift ? addDays(d, shift) : d),
          origin: a.station,
          destination: b.station,
          depart,
          arrive,
          ...(b.arr - a.dep >= 1440 ? { arrivalDays: Math.floor(b.arr / 1440) - shift } : {}),
          trainNo: no,
          category,
          passes,
        });
      }
    }
  }
}

/** One trip for v2: the calls as they are, the dates it runs sorted. */
export function tripOf(
  operator: string,
  calls: Call[],
  runs: Iterable<string>,
  trainNo: string,
  category: string,
  passes: Partial<Record<PassId, PassAvailability>>,
): Trip {
  return {
    operator,
    trainNo,
    category,
    dates: [...runs].sort(),
    stops: calls.map(({ seq: _seq, ...stop }) => stop),
    passes,
  };
}

/** Read one operator's GTFS directory into trains running in [from, from + days). */
export async function readGtfs(dir: string, op: GtfsOperator, from: string, days = 31): Promise<Train[]> {
  return (await readGtfsTimetable(dir, op, from, days)).trains;
}

/**
 * Read one operator's GTFS directory into rows (v1), trips (v2) and station coordinates,
 * for trains running in [from, from + days). The train number is the trip's short name,
 * or the route's when the feed gives none (some feeds only name the line, others put the
 * train number there). v1 cuts the `narrow` families to the long-distance stations to
 * keep its stop pairs few; v2 keeps every stop, since a trip costs one entry per stop.
 * `opts.v1: false` skips the rows.
 */
export async function readGtfsTimetable(
  dir: string,
  op: GtfsOperator,
  from: string,
  days = 31,
  opts: { v1?: boolean } = {},
): Promise<Timetable> {
  const agencies = new Map<string, string>();
  await readTable(dir, "agency", (r) => agencies.set(r.agency_id ?? "", r.agency_name ?? ""));
  const onlyAgency = agencies.size === 1 ? [...agencies.values()][0] ?? "" : "";

  const routes = new Map<string, { family: string; shortName: string }>();
  await readTable(dir, "routes", (r) => {
    const family = op.route(r, agencies.get(r.agency_id ?? "") ?? onlyAgency);
    if (family) routes.set(r.route_id ?? "", { family, shortName: r.route_short_name ?? "" });
  });

  // Only trips that run in the window: a whole-year feed lists every timetable variant.
  // A v2 stop clock can reach day six. Keep only the part of an earlier run
  // that can still be boarded inside the publication window.
  const dates = await serviceDates(dir, addDays(from, -6), days + 6);
  const trips = new Map<string, { runs: Set<string>; family: string; trainNo: string }>();
  await readTable(dir, "trips", (r) => {
    const route = routes.get(r.route_id ?? "");
    const runs = dates.get(r.service_id ?? "");
    if (route && runs?.size) {
      trips.set(r.trip_id ?? "", { runs, family: route.family, trainNo: r.trip_short_name || route.shortName });
    }
  });

  // Platforms roll up to their station (parent_station), named after the station.
  const names = new Map<string, string>();
  const parents = new Map<string, string>();
  const at = new Map<string, [number, number]>();
  await readTable(dir, "stops", (r) => {
    const id = r.stop_id ?? "";
    names.set(id, r.stop_name ?? "");
    if (r.parent_station) parents.set(id, r.parent_station);
    const lat = Number(r.stop_lat);
    const lon = Number(r.stop_lon);
    if (r.stop_lat && r.stop_lon && Number.isFinite(lat) && Number.isFinite(lon) && (lat || lon)) at.set(id, [lat, lon]);
  });
  const coords = new Map<string, [number, number]>();

  // Calls hold the station's id first; it becomes the station's name below.
  const calls = new Map<string, Call[]>();
  // Where each station is: its own position, else its first platform's.
  const spots = new Map<string, [number, number] | undefined>();
  await readTable(
    dir,
    "stop_times",
    (r) => {
      const trip = r.trip_id ?? "";
      const arr = gtfsMinutes(r.arrival_time || r.departure_time || "");
      const dep = gtfsMinutes(r.departure_time || r.arrival_time || "");
      if (Number.isNaN(arr) || Number.isNaN(dep)) return;
      const stop = r.stop_id ?? "";
      const id = parents.get(stop) ?? stop;
      if (!spots.get(id)) spots.set(id, at.get(id) ?? at.get(stop));
      const list = calls.get(trip) ?? [];
      const restrictions = (r.pickup_type === "1" ? 1 : 0) | (r.drop_off_type === "1" ? 2 : 0);
      list.push({ seq: Number(r.stop_sequence), station: id, arr, dep, ...(restrictions ? { restrictions } : {}) });
      calls.set(trip, list);
    },
    { column: "trip_id", keep: (id) => trips.has(id) },
  );

  // An earlier run that no longer boards inside the window publishes nothing, so it must
  // not name or widen anything either.
  const used = new Map<string, [number, number] | undefined>();
  for (const [tripId, list] of calls) {
    list.sort((a, b) => a.seq - b.seq);
    const runs = trips.get(tripId)!.runs;
    const last = list.at(-2)?.dep ?? 0;
    if (![...runs].some((d) => d >= from || last >= 1440 * Math.round((Date.parse(from) - Date.parse(d)) / 86_400_000))) {
      trips.delete(tripId);
      calls.delete(tripId);
      continue;
    }
    for (const c of list) used.set(c.station, spots.get(c.station));
  }

  // One name can stand for stations in different towns ("Gare SNCF"): each place after
  // the first takes a number, "Gare SNCF (2)", so trips don't jump between towns.
  const byName = new Map<string, { at: [number, number]; label: string }[]>();
  const label = new Map<string, string>();
  for (const [id, p] of used) {
    const name = names.get(id) ?? "";
    if (!name) {
      label.set(id, "");
      continue;
    }
    const places = byName.get(name) ?? [];
    byName.set(name, places);
    const near = p ? places.find((q) => km(p, q.at) <= SAME_NAME_APART_KM) : places[0];
    if (near) {
      label.set(id, near.label);
      continue;
    }
    const own = places.length === 0 ? name : `${name} (${places.length + 1})`;
    label.set(id, own);
    if (p) {
      places.push({ at: p, label: own });
      coords.set(own, p);
    }
  }
  for (const list of calls.values()) for (const c of list) c.station = label.get(c.station) ?? "";
  const sameName = new Map<string, [number, number][]>();
  for (const [name, places] of byName) if (places.length > 1) sameName.set(name, places.map((q) => q.at));

  const wide = new Set<string>();
  if (op.narrow) {
    for (const [tripId, trip] of trips) {
      if (op.narrow(trip.family)) continue;
      for (const c of calls.get(tripId) ?? []) wide.add(c.station);
    }
  }
  const str = interner();
  const out: Train[] = [];
  const whole: Trip[] = [];
  for (const [tripId, trip] of trips) {
    const list = calls.get(tripId);
    if (!list) continue;
    const passes = op.passes(trip.family);
    // Merge a split stop only when the earliest exit and latest boarding stay valid.
    const all: Call[] = [];
    for (const c of list) {
      const before = all.at(-1);
      if (!c.station) continue;
      if (!before || before.station !== c.station) {
        all.push(c);
        continue;
      }
      const earlier = before.restrictions ?? 0;
      const later = c.restrictions ?? 0;
      const arr = earlier & ~later & 2 ? c.arr : before.arr;
      const dep = later & ~earlier & 1 ? before.dep : Math.max(before.dep, c.dep);
      if (arr > dep) all.push(c);
      else {
        before.arr = arr;
        before.dep = dep;
        const both = earlier & later;
        if (both) before.restrictions = both;
        else delete before.restrictions;
      }
    }
    const family = op.tripFamily ? op.tripFamily(trip.family, all) : trip.family;
    if (family === null) continue;
    const emit = (stops: Call[], runs: string[]) => {
      if (stops.length < 2 || !runs.length) return;
      whole.push(tripOf(op.id, stops, runs, str(trip.trainNo), str(family), passes));
      if (opts.v1 === false) return;
      const keep = op.narrow?.(trip.family) ? stops.filter((c) => wide.has(c.station)) : stops;
      pushStopPairs(out, str, op.id, keep, runs, trip.trainNo, family, passes);
    };
    emit(all, [...trip.runs].filter((d) => d >= from));
    const last = all.at(-2)?.dep ?? 0;
    for (let daysBack = 1; daysBack <= 6 && daysBack * 1440 <= last; daysBack++) {
      if (!trip.runs.has(addDays(from, -daysBack))) continue;
      const shift = daysBack * 1440;
      const remaining = all.filter((c) => c.dep >= shift).map((c) =>
        ({ ...c, arr: Math.max(0, c.arr - shift), dep: c.dep - shift }));
      emit(remaining, [from]);
    }
  }
  return { trains: out, trips: whole, coords, sameName };
}

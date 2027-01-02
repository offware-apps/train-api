import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildIndexV2, buildOperatorBundles, tripsFromTrains } from "../src/api";
import { decodeBundle, encodeBundle, isBundle, validRuns, type Bundle } from "../src/bundle";
import type { Train, Trip } from "../src/format";
import { readGtfsTimetable } from "../src/gtfs";
import { readNetworkRailTimetable } from "../src/operators/gb";
import { RENFE } from "../src/operators/renfe";

const DIR = fileURLToPath(new URL("./fixtures/gtfs-mini", import.meta.url));
const GB = fileURLToPath(new URL("./fixtures/gb-schedule.json", import.meta.url));
const RENFE_ANY = { ...RENFE, route: () => "RE" };
const INTERRAIL = { interrail: { bookable: true, seat: "unknown" as const } };

const trip = (over: Partial<Trip> = {}): Trip => ({
  operator: "renfe",
  trainNo: "03063",
  category: "AVE",
  dates: ["2026-10-05"],
  stops: [
    { station: "Madrid", arr: 420, dep: 420 },
    { station: "Zaragoza", arr: 500, dep: 502 },
    { station: "Barcelona", arr: 570, dep: 570 },
  ],
  passes: INTERRAIL,
  ...over,
});

describe("trip bundles", () => {
  it("rejects backwards times and masks that miss the published service dates", () => {
    const b = encodeBundle("renfe", "interrail", [trip()]);
    expect(validRuns(b)).toBe(true);
    b.trips[0]![4][3] = 490;
    expect(validRuns(b)).toBe(false);
    b.trips[0]![4][3] = 502;
    for (const mask of ["0", "8"]) {
      b.trips[0]![2] = mask;
      expect(validRuns(b)).toBe(false);
    }
  });

  it("stores a run repeated on several dates once, and decodes it back", () => {
    const coords = new Map<string, [number, number]>([["Madrid", [40.406789123, -3.6912345]]]);
    const b = encodeBundle("renfe", "interrail", [trip(), trip({ dates: ["2026-10-07"] }), trip({ trainNo: "03071", dates: ["2026-10-06"] })], coords);
    expect(isBundle(JSON.parse(JSON.stringify(b)))).toBe(true);
    expect(b.dates).toEqual(["2026-10-05", "2026-10-06", "2026-10-07"]);
    expect(b.stations).toEqual([
      ["Madrid", 40.40679, -3.69123],
      ["Zaragoza", null, null],
      ["Barcelona", null, null],
    ]);
    expect(b.trips).toEqual([
      ["03063", 0, "5", [0, 1, 2], [420, 420, 500, 502, 570, 570]],
      ["03071", 0, "2", [0, 1, 2], [420, 420, 500, 502, 570, 570]],
    ]);
    expect(decodeBundle(b)).toEqual([
      { trainNo: "03063", category: "AVE", dates: ["2026-10-05", "2026-10-07"], stops: trip().stops },
      { trainNo: "03071", category: "AVE", dates: ["2026-10-06"], stops: trip().stops },
    ]);
  });

  it("skips malformed trips when decoding", () => {
    const b = encodeBundle("renfe", "interrail", [trip()]);
    const bad: Bundle = { ...b, trips: [...b.trips, ["x", -1, "1", [0, 9], [0, 0, 1, 1]], ["y", -1, "1", [0, 1], [0]]] };
    expect(decodeBundle(bad)).toHaveLength(1);
  });

  it("reads each GTFS trip whole, with the stations' coordinates", async () => {
    const { trips, coords } = await readGtfsTimetable(DIR, RENFE, "2026-10-05", 7);
    expect(trips.map((t) => t.trainNo).sort()).toEqual(["03063", "03171"]);
    const night = trips.find((t) => t.trainNo === "03171");
    // Stop times count from the service day, past midnight included.
    expect(night).toMatchObject({ dates: ["2026-10-10"], category: "AVE" });
    expect(night?.stops.map((s) => [s.station.slice(0, 8), s.arr, s.dep])).toEqual([
      ["Madrid-P", 1410, 1410],
      ["Zaragoza", 1480, 1485],
      ["Barcelon", 1550, 1550],
    ]);
    // A platform's station takes the station's own coordinates.
    expect(coords.get("Zaragoza-Delicias")).toEqual([41.65, -0.91]);
    expect(coords.get("Barcelona-Sants")).toEqual([41.38, 2.14]);
  });

  it("tells apart stations of one name in different towns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gtfs-"));
    const files: Record<string, string> = {
      agency: "agency_id,agency_name\nA,Rail",
      routes: "route_id,agency_id,route_short_name,route_type\nR,A,RE,2",
      trips: "route_id,service_id,trip_id,trip_short_name\nR,S,T1,1\nR,S,T2,2",
      calendar_dates: "service_id,date,exception_type\nS,20261005,1",
      // Two "Hauptbahnhof" 300 km apart, and one station's two platforms 200 m apart.
      stops: [
        "stop_id,stop_name,stop_lat,stop_lon,parent_station",
        "H1,Hauptbahnhof,52.52,13.37,",
        "H2,Hauptbahnhof,50.11,8.66,",
        "P1,Halle,51.48,11.98,",
        "P2,Halle,51.4818,11.98,",
      ].join("\n"),
      stop_times: [
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
        "T1,08:00:00,08:00:00,H1,1",
        "T1,09:00:00,09:00:00,P1,2",
        "T2,10:00:00,10:00:00,P2,1",
        "T2,12:00:00,12:00:00,H2,2",
      ].join("\n"),
    };
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, `${name}.txt`), body);
    const { trips, coords, sameName } = await readGtfsTimetable(dir, RENFE_ANY, "2026-10-05", 1, { v1: false });
    expect([...(sameName ?? new Map()).entries()]).toEqual([["Hauptbahnhof", [[52.52, 13.37], [50.11, 8.66]]]]);
    // Halle's two platforms stay one station; the second Hauptbahnhof is its own.
    expect(trips.map((t) => t.stops.map((x) => x.station))).toEqual([
      ["Hauptbahnhof", "Halle"],
      ["Halle", "Hauptbahnhof (2)"],
    ]);
    expect(coords.get("Hauptbahnhof (2)")).toEqual([50.11, 8.66]);
  });

  it("keeps every stop of a narrowed family, which v1 cuts", async () => {
    const op = { ...RENFE, narrow: (f: string) => f === "AVE" };
    const { trains, trips } = await readGtfsTimetable(DIR, op, "2026-10-05", 7);
    // No other family serves these stations, so v1 keeps none of the pairs.
    expect(trains).toEqual([]);
    expect(trips.find((t) => t.trainNo === "03063")?.stops).toHaveLength(3);
  });

  it("reads Network Rail schedules as trips too", async () => {
    const { trains, trips, coords } = await readNetworkRailTimetable(GB, "2026-10-05");
    expect(trips.length).toBeGreaterThan(0);
    expect(trains.length).toBeGreaterThan(trips.length);
    expect(coords.size).toBe(0);
  });

  it("turns rows from a source without stop lists into two-stop trips", () => {
    const row: Train = {
      operator: "sncf",
      date: "2026-10-12",
      origin: "PARIS (intramuros)",
      destination: "NICE VILLE",
      depart: "22:00",
      arrive: "07:30",
      trainNo: "5773",
      category: "SUD EST",
      passes: INTERRAIL,
    };
    expect(tripsFromTrains([row])).toEqual([
      {
        operator: "sncf",
        trainNo: "5773",
        category: "SUD EST",
        dates: ["2026-10-12"],
        stops: [
          { station: "PARIS (intramuros)", arr: 1320, dep: 1320 },
          { station: "NICE VILLE", arr: 1890, dep: 1890 },
        ],
        passes: INTERRAIL,
      },
    ]);
  });

  it("publishes one bundle per pass, the stations and an index", () => {
    const coords = new Map<string, [number, number]>([["Madrid", [40.4, -3.69]]]);
    const max = { "max-jeune": { bookable: true, seat: "free" as const } };
    const { files, entry } = buildOperatorBundles("renfe", "src", [trip({ category: "Exprés" }), trip({ trainNo: "1", passes: max })], coords);
    expect(files.map((f) => f.path)).toEqual(["v2/renfe/max-jeune.json", "v2/renfe/interrail.json", "v2/renfe/stations.json"]);
    expect(files[2]?.body).toEqual([
      ["Barcelona", null, null],
      ["Madrid", 40.4, -3.69],
      ["Zaragoza", null, null],
    ]);
    expect(entry).toMatchObject({ id: "renfe", source: "src", dates: ["2026-10-05"], stationCount: 3, locatedCount: 1 });
    const interrail = entry.passes.find((p) => p.id === "interrail");
    expect(interrail).toMatchObject({ tripCount: 1, bookingUrl: "https://www.renfe.com/es/en" });
    expect(interrail?.bytes).toBe(Buffer.byteLength(JSON.stringify(files[1]?.body)));
    expect(buildIndexV2("now", [entry])).toEqual({ path: "v2/index.json", body: { version: 2, updatedAt: "now", operators: [entry] } });
  });
});

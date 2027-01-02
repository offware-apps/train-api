import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { encodeBundle, decodeBundle, validRuns } from "../src/bundle";
import { readGtfsTimetable } from "../src/gtfs";
import { RENFE } from "../src/operators/renfe";
import { Network } from "../src/search";

const date = "2026-10-05";
const mini = "tests/fixtures/gtfs-mini";
const trip = (trainNo: string, origin: string, dest: string, dep: number, arr: number, category = "IC") => ({
  trainNo, category, dates: [date],
  stops: [{ station: origin, arr: dep, dep }, { station: dest, arr, dep: arr }],
});

describe("boarding rules and route selection", () => {
  it("includes Dublin Heuston when searching Dublin on an imported timetable", () => {
    const net = new Network([{ v: 2, operator: "ie", dates: [date], families: [], stations: [
      ["Dublin Pearse", null, null], ["Dublin Heuston", null, null], ["Cork (Kent)", null, null],
    ], trips: [["A", -1, "1", [1, 2], [420, 420, 540, 540]]] }]);
    expect(net.resolve("dublin")?.places).toHaveLength(2);
    expect(net.journeys(net.resolve("dublin")!, net.resolve("cork")!, date)[0]?.duration).toBe(120);
  });

  it("applies night filters before cutting the results or the list of destinations", () => {
    const runs = Array.from({length: 20}, (_, i) => trip(String(i), "Alpha", "Bravo", 300 + i * 30, 340 + i * 30));
    const sleeper = trip("Night", "Alpha", "Bravo", 1320, 1810, "NJ");
    const net = new Network([encodeBundle("de", "interrail", [...runs, sleeper])]);
    const a = net.resolve("alpha")!, b = net.resolve("bravo")!;
    expect(net.journeys(a, b, date, { night: "only", results: 1 })[0]?.arrival).toBe("2026-10-06T06:10");
    expect(net.reachable(a, date, { night: "only" }).get(b.places[0]!)?.legs[0]?.trainNo).toBe("Night");
    expect(net.journeys(a, b, date, { night: "exclude", time: "20:00" })).toEqual([]);
  });
  it("excludes a sleeper on either side of a connection in search and explore", () => {
    for (const nightFirst of [true, false]) {
      const net = new Network([encodeBundle("de", "interrail", [
        trip("1", "Alpha", "Hub", 1080, 1170, nightFirst ? "NJ" : "IC"),
        trip("2", "Hub", "Bravo", 1230, 1320, nightFirst ? "IC" : "NJ"),
      ])]);
      const a = net.resolve("alpha")!, b = net.resolve("bravo")!;
      expect(net.journeys(a, b, date)).toHaveLength(1);
      expect(net.reachable(a, date).has(b.places[0]!)).toBe(true);
      expect(net.journeys(a, b, date, { night: "exclude" })).toEqual([]);
      expect(net.reachable(a, date, { night: "exclude" }).has(b.places[0]!)).toBe(false);
    }
  });
  it.each([1, 2, 3])("respects stop restrictions %i and still carries passengers through", async (restriction) => {
    const dir = mkdtempSync(join(tmpdir(), "gtfs-"));
    cpSync(mini, dir, { recursive: true });
    const path = join(dir, "stop_times.txt");
    const changed = readFileSync(path, "utf8").trim().split(/\r?\n/).map((line, i) => line + (
      i === 0 ? ",pickup_type,drop_off_type" : line.startsWith("T1,") && line.includes(",P1,")
        ? `,${restriction & 1},${restriction >> 1}` : ",0,0"));
    writeFileSync(path, changed.join("\n"));
    const data = await readGtfsTimetable(dir, RENFE, date, 1);
    const b = encodeBundle("renfe", "interrail", data.trips);
    expect(validRuns(b)).toBe(true);
    const net = new Network([b]);
    const madrid = net.resolve("madrid")!, zgz = net.resolve("zaragoza")!, bcn = net.resolve("barcelona")!;
    expect(net.journeys(madrid, bcn, date)[0]?.legs[0]?.trainNo).toBe("03063");
    for (const [from, to, allowed] of [[madrid, zgz, !(restriction & 2)], [zgz, bcn, !(restriction & 1)]] as const) {
      expect(net.journeys(from, to, date).length > 0).toBe(allowed);
      expect(net.reachable(from, date).has(to.places[0]!)).toBe(allowed);
    }
    expect(data.trains.filter(t => t.trainNo === "03063")).toHaveLength(restriction === 3 ? 1 : 2);
    expect(encodeBundle("renfe", "interrail", decodeBundle(b))).toEqual(b);
  });
  it("retains after-midnight calls at the opening boundary without advertising yesterday", async () => {
    const first = "2026-10-11";
    const { trains, trips } = await readGtfsTimetable(mini, RENFE, first, 1);
    const b = encodeBundle("renfe", "interrail", trips);
    expect(b.dates).toEqual([first]);
    expect(trains.map(t => t.depart)).toEqual(["00:45"]);
    const n = new Network([b]);
    expect(n.journeys(n.resolve("zaragoza")!, n.resolve("barcelona")!, first)[0]?.departure).toBe(first + "T00:45");
  });
  it("keeps the last useful feeder and the next distinct arrival", () => {
    const feeders = Array.from({ length: 400 }, (_, i) => trip(String(i), "Alpha", "Hub", 60 + i * 3, 70 + i * 3));
    const net = new Network([encodeBundle("de", "interrail", [
      ...feeders, trip("B", "Hub", "Bravo", 1300, 1400),
      trip("late", "Alpha", "Hub", 1305, 1315), trip("C", "Hub", "Bravo", 1360, 1430),
    ])]);
    const result = net.journeys(net.resolve("alpha")!, net.resolve("bravo")!, date);
    expect(result.map(j => j.departure)).toEqual([date + "T20:57", date + "T21:45"]);
  });

  it("picks the last feeder that makes the same connection even with results=1", () => {
    const runs = Array.from({length: 8}, (_, i) => trip(String(i), "Alpha", "Hub", 425 + i * 5, 440 + i * 5));
    const net = new Network([encodeBundle("de", "interrail", [...runs, trip("B", "Hub", "Bravo", 510, 595)])]);
    for (const results of [1, 5]) {
      expect(net.journeys(net.resolve("alpha")!, net.resolve("bravo")!, date, { results })[0]?.departure).toBe(date + "T07:40");
    }
  });
});

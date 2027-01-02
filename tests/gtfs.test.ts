import { describe, it, expect } from "vitest";
import { fileURLToPath } from "node:url";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gtfsMinutes, parseCsvLine, readGtfs, readGtfsTimetable } from "../src/gtfs";
import { buildOperatorBundles } from "../src/api";
import { encodeBundle } from "../src/bundle";
import { Network } from "../src/search";
import { RENFE } from "../src/operators/renfe";
import { NL } from "../src/operators/nl";
import { CH } from "../src/operators/ch";
import { DE } from "../src/operators/de";
import { FI } from "../src/operators/fi";
import { IE } from "../src/operators/ie";
import { IT } from "../src/operators/it";
import { NO } from "../src/operators/no";

const DIR = fileURLToPath(new URL("./fixtures/gtfs-mini", import.meta.url));
const QUOTED = fileURLToPath(new URL("./fixtures/gtfs-quoted", import.meta.url));

describe("GTFS reading", () => {
  it("distinguishes Nattog from day trains with the same line code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nattog-"));
    cpSync(DIR, dir, { recursive: true });
    for (const [file, from, to] of [
      ["agency", "RENFE OPERADORA", "Vy"], ["routes", "AVE    ", "F6"], ["stop_times", "25:50:00", "29:50:00"],
    ] as const) {
      const path = join(dir, file + ".txt");
      writeFileSync(path, readFileSync(path, "utf8").replaceAll(from, to));
    }
    const { trips } = await readGtfsTimetable(dir, NO, "2026-10-05", 7);
    expect(trips.find(t => t.trainNo === "03063")?.category).toBe("F");
    expect(trips.find(t => t.trainNo === "03171")?.category).toBe("Nattog");
  });

  it.each([
    ["1,0", "0,1", "08:40", "08:20"],
    ["0,1", "1,0", "08:20", "08:40"],
    ["0,0", "1,0", "08:20", "08:20"],
    ["0,1", "0,0", "08:40", "08:40"],
  ] as const)("uses the permitted times when a split stop has restrictions %s then %s", async (first, second, depart, arrive) => {
    const dir = mkdtempSync(join(tmpdir(), "split-"));
    cpSync(DIR, dir, { recursive: true });
    const path = join(dir, "stop_times.txt");
    writeFileSync(path, readFileSync(path, "utf8").trimEnd().split(/\r?\n/).map((line, i) => {
      if (!i) return line + ",pickup_type,drop_off_type";
      if (line.startsWith("T1,") && line.includes(",P1,")) {
        return `T1,8:20:00,8:20:00,P1,02,${first}\nT1,8:40:00,8:40:00,ZGZ,02,${second}`;
      }
      return line + ",0,0";
    }).join("\n"));
    const date = "2026-10-05";
    const { trains, trips, coords } = await readGtfsTimetable(dir, RENFE, date, 1);
    expect(trains.filter(t => t.trainNo === "03063" && t.origin === "Zaragoza-Delicias").map(t => t.depart)).toEqual([depart]);
    expect(trains.filter(t => t.trainNo === "03063" && t.destination === "Zaragoza-Delicias").map(t => t.arrive)).toEqual([arrive]);
    const net = new Network([encodeBundle("renfe", "interrail", trips, coords)]);
    const hub = net.resolve("Zaragoza-Delicias")!;
    expect(net.journeys(net.resolve("Madrid")!, hub, date)[0]?.arrival).toBe(date + "T" + arrive);
    expect(net.journeys(hub, net.resolve("Barcelona")!, date)[0]?.departure).toBe(date + "T" + depart);
  });

  it("excludes trips ending before the window from station names and regional stop pairs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "expired-"));
    cpSync(DIR, dir, { recursive: true });
    const add = (file: string, rows: string) => appendFileSync(join(dir, file + ".txt"), "\n" + rows + "\n");
    add("stops", "N1,,Villanueva,40.0,-3.0,,\nN2,,Villanueva,42.0,1.0,,");
    add("calendar", "S8,1,1,1,1,1,1,1,20261005,20261011\nS9,1,1,1,1,1,1,1,20260901,20261004");
    add("trips", "R1,S8,LD,,03500");
    add("stop_times", "LD,15:00:00,15:00:00,60000,1\nLD,17:00:00,17:01:00,N2,2\nLD,18:00:00,18:00:00,71801,3");
    const read = () => readGtfsTimetable(dir, RENFE, "2026-10-05", 7);
    const before = await read();
    add("trips", "R1,S9,OLD,,03999");
    add("stop_times", "OLD,7:00:00,7:00:00,60000,1\nOLD,8:00:00,8:00:00,N1,2\nOLD,9:00:00,9:00:00,71801,3");
    const after = await read();
    expect(after.trips).toEqual(before.trips);
    expect(after.trains).toEqual(before.trains);
  });

  it("leaves the other trains intact when one trip has a backwards clock", async () => {
    const { trips } = await readGtfsTimetable(DIR, RENFE, "2026-10-05", 7);
    const first = trips[0]!;
    const broken = { ...first, stops: first.stops.map((s, i) => i === 1 ? { ...s, arr: 0 } : s) };
    const build = (runs: typeof trips) => buildOperatorBundles("renfe", "fixture", runs, new Map());
    expect(build([broken, ...trips])).toEqual(build(trips));
  });

  it("parses quoted, padded CSV and times past midnight", () => {
    expect(parseCsvLine('a, "b, c" ,"d ""e"""')).toEqual(["a", "b, c", 'd "e"']);
    expect(gtfsMinutes("8:30:00")).toBe(510);
    expect(gtfsMinutes("25:50:00")).toBe(1550);
    expect(gtfsMinutes("")).toBeNaN();
  });

  it("turns each kept trip into one train per stop pair per running date", async () => {
    const trains = await readGtfs(DIR, RENFE, "2026-10-05", 7);
    const t1 = trains.filter((t) => t.trainNo === "03063");
    // Mon–Fri minus Wednesday's removal = 4 dates, 3 stop pairs each.
    expect(new Set(t1.map((t) => t.date))).toEqual(new Set(["2026-10-05", "2026-10-06", "2026-10-08", "2026-10-09"]));
    expect(t1).toHaveLength(12);
    const leg = t1.find((t) => t.date === "2026-10-05" && t.destination === "Barcelona-Sants" && t.origin.startsWith("Madrid"));
    expect(leg).toMatchObject({
      operator: "renfe",
      origin: "Madrid-Puerta de Atocha-Almudena Grandes",
      depart: "07:00",
      arrive: "09:30",
      category: "AVE",
      passes: { interrail: { bookable: true, seat: "unknown" } },
    });
    // A platform reads as its station.
    expect(t1.some((t) => t.origin === "Zaragoza-Delicias")).toBe(true);
  });

  it("skips the routes an operator leaves out (Avlo, buses)", async () => {
    const trains = await readGtfs(DIR, RENFE, "2026-10-05", 7);
    expect(trains.some((t) => t.trainNo === "06101")).toBe(false);
  });

  it("dates a stop pair by its departure, past midnight included", async () => {
    const t3 = (await readGtfs(DIR, RENFE, "2026-10-05", 7)).filter((t) => t.trainNo === "03171");
    expect(t3.map((t) => [t.date, t.origin.slice(0, 6), t.depart, t.arrive]).sort()).toEqual([
      ["2026-10-10", "Madrid", "23:30", "00:40"],
      ["2026-10-10", "Madrid", "23:30", "01:50"],
      ["2026-10-11", "Zarago", "00:45", "01:50"],
    ]);
  });

  it("keeps only the window asked for", async () => {
    expect(await readGtfs(DIR, RENFE, "2026-11-01", 7)).toEqual([]);
  });

  it("keeps Renfe's regional trains between long-distance stations only", () => {
    for (const f of ["MD", "REGIONAL", "REG.EXP."]) expect(RENFE.narrow?.(f)).toBe(true);
    for (const f of ["AVE", "AVE INT", "ALVIA", "EUROMED", "Intercity", "AVANT"]) expect(RENFE.narrow?.(f)).toBe(false);
  });
});

describe("Dutch operator", () => {
  const route = (short: string, type = "2"): Record<string, string> => ({ route_short_name: short, route_type: type });

  it("keeps long-distance and Intercity trains, by family", () => {
    expect(NL.route(route("Eurostar"), "NS International")).toBe("Eurostar");
    expect(NL.route(route("ICE"), "NS International")).toBe("ICE");
    expect(NL.route(route("Eurocity Direct"), "NS International")).toBe("Eurocity Direct");
    expect(NL.route(route("Intercity direct"), "NS")).toBe("Intercity direct");
    expect(NL.route(route("Intercity IC23"), "Blauwnet Keolis")).toBe("Intercity");
    expect(NL.route(route("Sprinter"), "NS")).toBeNull();
    expect(NL.route(route("Intercity", "3"), "Bus")).toBeNull();
    expect(NL.narrow?.("Intercity")).toBe(true);
    expect(NL.narrow?.("Eurostar")).toBe(false);
  });
});

describe("Quoted feeds (the Swiss shape)", () => {
  it("reads quoted CSV with a byte-order mark, and names the train after its line when the trip has no number", async () => {
    const trains = await readGtfs(QUOTED, CH, "2026-10-05", 2);
    expect(trains).toEqual([
      expect.objectContaining({ date: "2026-10-05", origin: "Basel SBB", destination: "Zürich HB", depart: "09:03", trainNo: "IC5", category: "IC" }),
      expect.objectContaining({ date: "2026-10-06", origin: "Basel SBB", destination: "Zürich HB", depart: "09:03", trainNo: "IC5", category: "IC" }),
    ]);
  });
});

describe("Operator rules", () => {
  const route = (r: Record<string, string>) => r;

  it("Germany keeps long-distance families, not charter trains", () => {
    expect(DE.route(route({ route_type: "2", route_short_name: "ICE 1" }), "DB Fernverkehr AG")).toBe("ICE");
    expect(DE.route(route({ route_type: "2", route_short_name: "EC" }), "SBB")).toBe("EC");
    expect(DE.route(route({ route_type: "2", route_short_name: "D" }), "BahnTouristikExpress")).toBeNull();
    for (const name of ["FLX", "FLX 10", "FLX10"]) expect(DE.route(route({ route_type: "2", route_short_name: name }), "FlixTrain")).toBeNull();
  });

  it("Italy keeps long-distance trains, regional ones only between their stations, and drops suburban lines", () => {
    expect(IT.route(route({ route_type: "2", route_short_name: "FR" }), "TRENITALIA")).toBe("FR");
    expect(IT.route(route({ route_type: "2", route_short_name: "RV" }), "TRENITALIA")).toBe("RV");
    expect(IT.narrow?.("RV")).toBe(true);
    expect(IT.narrow?.("FR")).toBe(false);
    expect(IT.route(route({ route_type: "2", route_short_name: "SFM" }), "TRENITALIA")).toBeNull();
  });

  it("Switzerland reads the family from route_desc and drops the S-Bahn", () => {
    expect(CH.route(route({ route_type: "102", route_short_name: "IC5", route_desc: "IC" }), "SBB")).toBe("IC");
    expect(CH.route(route({ route_type: "103", route_short_name: "IR35", route_desc: "IR" }), "SOB")).toBe("IR");
    expect(CH.narrow?.("IR")).toBe(true);
    expect(CH.route(route({ route_type: "109", route_short_name: "S11", route_desc: "S" }), "SBB")).toBeNull();
    expect(CH.route(route({ route_type: "117", route_short_name: "EXT", route_desc: "EXT" }), "SBB")).toBeNull();
  });

  it("Norway keeps Vy, Go-Ahead and SJ trains, not Flytoget or local trains", () => {
    expect(NO.route(route({ route_type: "100", route_short_name: "F6" }), "SJ Nord")).toBe("F");
    expect(NO.route(route({ route_type: "100", route_short_name: "RE10" }), "Vy Tåg")).toBe("RE");
    expect(NO.route(route({ route_type: "105", route_short_name: "" }), "SJ")).toBe("SJ");
    expect(NO.route(route({ route_type: "100", route_short_name: "L1" }), "Vy Tåg")).toBeNull();
    expect(NO.route(route({ route_type: "101", route_short_name: "FLY1" }), "Flytoget")).toBeNull();
    expect(NO.route(route({ route_type: "700", route_short_name: "F1" }), "Vy Buss")).toBeNull();
  });

  it("Finland keeps VR's long-distance trains, not Helsinki commuter or museum trains", () => {
    expect(FI.route(route({ route_type: "102", route_short_name: "IC 22" }), "VR")).toBe("IC");
    expect(FI.route(route({ route_type: "102", route_short_name: "S 45" }), "VR")).toBe("S");
    expect(FI.route(route({ route_type: "109", route_short_name: "R 1" }), "VR")).toBeNull();
    expect(FI.route(route({ route_type: "102", route_short_name: "MUS 1" }), "Keitele-Museo Oy")).toBeNull();
  });

  it("Ireland drops the DART and narrows commuter lines", () => {
    expect(IE.route(route({ route_type: "2", route_id: "BRAY-HOWTH-I", route_short_name: "DART" }), "Irish Rail")).toBeNull();
    expect(IE.route(route({ route_type: "2", route_id: "DUB-CORK-O", route_short_name: "InterCity" }), "Irish Rail")).toBe("InterCity");
    expect(IE.route(route({ route_type: "2", route_id: "DUB-BFT-O", route_short_name: "rail" }), "Irish Rail")).toBe("Enterprise");
    expect(IE.route(route({ route_type: "2", route_id: "DUB-MAYNOOTH-O", route_short_name: "rail" }), "Irish Rail")).toBe("Commuter");
    expect(IE.narrow?.("Commuter")).toBe(true);
  });
});

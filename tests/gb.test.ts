import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GB_GTFS, readNetworkRail, readNetworkRailTimetable } from "../src/operators/gb";
import { swissTimetableUrl } from "../src/operators/ch";
import { encodeBundle } from "../src/bundle";
import { Network } from "../src/search";
import { SE, swedishArchiveUrl } from "../src/operators/se";

const FEED = fileURLToPath(new URL("./fixtures/gb-schedule.json", import.meta.url));

describe("Network Rail schedule (Great Britain)", () => {
  it.each([
    ["STPX", "ST. PANCRAS"], ["STPXBOX", "ST PANCRAS INTERNATIONAL LL"], ["STPANCI", "ST PANCRAS INTL"],
  ])("connects %s to the London timetable after importing the schedule", async (code, description) => {
    const path = join(mkdtempSync(join(tmpdir(), "gb-")), "schedule");
    writeFileSync(path, readFileSync(FEED, "utf8").replaceAll("KNGX", code).replace("LONDON KINGS CROSS", description));
    const date = "2026-10-05";
    const { trips } = await readNetworkRailTimetable(path, date, 1);
    const net = new Network([
      encodeBundle("gb", "interrail", trips),
      encodeBundle("nl", "interrail", [{
        trainNo: "E", category: "Eurostar", dates: [date], stops: [
          { station: "London St Pancras", arr: 480, dep: 480 },
          { station: "Rotterdam", arr: 720, dep: 720 },
        ],
      }]),
    ]);
    const first = net.placeIndex("gb", description);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(net.places[first]?.city).toBe(net.places[net.placeIndex("nl", "London St Pancras")]?.city);
  });

  it("retains the first day's calls on a train from the previous evening", async () => {
    const trains = await readNetworkRail(FEED, "2026-10-06", 1);
    expect(trains).toContainEqual(expect.objectContaining({
      date: "2026-10-06", origin: "DONCASTER", destination: "YORK", depart: "00:41",
    }));
    expect(trains.every(t => t.date >= "2026-10-06")).toBe(true);
  });

  it("retains the sleeper category on a mixed operator", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "gb-")), "schedule");
    writeFileSync(path, readFileSync(FEED, "utf8")
      .replaceAll('"atoc_code":"GR"', '"atoc_code":"GW"')
      .replaceAll('"CIF_train_category":"XX"', '"CIF_train_category":"XZ"'));
    const trains = await readNetworkRail(path, "2026-10-05", 5);
    expect(trains.some(t => /sleeper/i.test(t.category ?? ""))).toBe(true);
  });

  it("applies overlays and cancellations over the permanent schedule, date by date", async () => {
    const trains = await readNetworkRail(FEED, "2026-10-05", 5);
    const kgxYork = trains.filter((t) => t.origin === "LONDON KINGS CROSS" && t.destination === "YORK");
    expect(kgxYork.map((t) => [t.date, t.depart, t.arrive])).toEqual([
      ["2026-10-05", "23:30", "01:30"],
      ["2026-10-06", "23:30", "01:30"],
      // Wednesday's overlay; Thursday is cancelled; Friday's overlay is a stopping train, left out.
      ["2026-10-07", "23:45", "02:00"],
    ]);
    expect(kgxYork[0]).toMatchObject({ operator: "gb", trainNo: "1S07", category: "LNER", passes: { interrail: { bookable: true, seat: "unknown" } } });
  });

  it("keeps public calls only, and dates a departure after midnight the next day", async () => {
    const trains = await readNetworkRail(FEED, "2026-10-05", 1);
    expect(trains.some((t) => t.origin === "HEATHROW JN" || t.destination === "HEATHROW JN")).toBe(false);
    expect(trains.find((t) => t.origin === "DONCASTER")).toMatchObject({ date: "2026-10-06", depart: "00:41", destination: "YORK" });
    expect(trains.find((t) => t.origin === "PETERBOROUGH" && t.destination === "DONCASTER")).toMatchObject({ date: "2026-10-05", depart: "23:52", arrive: "00:40" });
  });

  it("leaves out stopping trains and operators that don't take Interrail", async () => {
    const trains = await readNetworkRail(FEED, "2026-10-05", 5);
    expect(trains.some((t) => t.trainNo === "2D01" || t.trainNo === "1X01")).toBe(false);
  });

  it("reads nothing when the extract is missing", async () => {
    expect(await readNetworkRail("/nonexistent/gb.json.gz", "2026-10-05")).toEqual([]);
  });
});

const stop = (station: string, arr: number) => ({ station, arr, dep: arr });

describe("GB Transit", () => {
  it("uses the agency code and excludes replacement buses and ineligible trains", () => {
    const route = (agency_id: string, route_type = "2") => GB_GTFS.route({ agency_id, route_type }, "");
    expect(route("=GR")).toBe("LNER");
    expect(route("CS")).toBe("Caledonian Sleeper");
    expect(route("=LD")).toBe("Lumo");
    expect(route("=GR", "714")).toBeNull();
    expect(route("HX")).toBeNull();
    expect(route("unknown")).toBeNull();
  });

  it("recognises the Night Riviera and skips the GWR placeholder", () => {
    const night = [stop("London Paddington", 1425), stop("Penzance", 1920)];
    expect(GB_GTFS.tripFamily?.("GWR", night)).toBe("Night Riviera Sleeper");
    expect(GB_GTFS.tripFamily?.("GWR", [stop("GWR ORIGIN", 1321), stop("GWR DESTINATION", 1439)])).toBeNull();
  });
});

it("switches the Swiss timetable on the second Sunday of December", () => {
  expect(swissTimetableUrl(new Date("2026-12-12"))).toContain("timetable-2026-");
  expect(swissTimetableUrl(new Date("2026-12-13"))).toContain("timetable-2027-");
  expect(swissTimetableUrl(new Date("2027-01-01"))).toContain("timetable-2027-");
});

describe("Swedish operator", () => {
  it("selects the newest matching Sverige 2 archive even when the page is unsorted", () => {
    const archive = (date: string) => `https://files.mobilitydatabase.org/mdb-2661/mdb-2661-${date}/mdb-2661-${date}.zip`;
    const latest = archive("202701010031");
    const mismatch = archive("202701020031").replace("202701020031.zip", "202701030031.zip");
    expect(swedishArchiveUrl([mismatch, latest, archive("202612310030")].join("\n"))).toEqual(latest);
    expect(() => swedishArchiveUrl(latest.replaceAll("2661", "2662"))).toThrow("Sverige 2");
  });

  it("recognises overnight SJ trains without promoting late evening services", () => {
    const train = (end: number) => SE.tripFamily?.("Fjärrtåg", [stop("Stockholm", 1396), stop("Kiruna", end)]);
    expect(train(1860)).toBe("Nattåg");
    expect(train(1500)).toBe("Fjärrtåg");
  });

  it("keeps long-distance and regional trains, not commuter trains or non-Interrail operators", () => {
    expect(SE.route({ route_type: "101" }, "SJ")).toBe("Snabbtåg");
    expect(SE.route({ route_type: "106" }, "Västtrafik")).toBe("Regionaltåg");
    expect(SE.narrow?.("Regionaltåg")).toBe(true);
    expect(SE.route({ route_type: "109" }, "SL")).toBeNull();
    expect(SE.route({ route_type: "102" }, "Snälltåget")).toBe("Fjärrtåg");
    expect(SE.route({ route_type: "101" }, "Arlanda Express")).toBe("Snabbtåg");
    expect(SE.route({ route_type: "101" }, "VR Snabbtåg")).toBeNull();
    expect(SE.route({ route_type: "106" }, "Storstockholms Lokaltrafik")).toBeNull();
    expect(SE.route({ route_type: "700" }, "SJ")).toBeNull();
  });
});

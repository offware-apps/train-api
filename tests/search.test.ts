import { describe, it, expect, vi } from "vitest";
import { encodeBundle, type TripRun } from "../src/bundle";
import { lastDepartureDate, Network, normalize, type SearchBundle } from "../src/search";

const DATES = ["2026-10-12", "2026-10-13"];

it("keeps King's Cross apart from St Pancras and the Irish Newbridge apart from the Welsh one", () => {
  const empty = { v: 2 as const, dates: [], families: [], trips: [] };
  const net = new Network([
    { ...empty, operator: "gb", stations: [
      ["London Kings Cross", 51.53088, -0.12293],
      ["London St Pancras International", 51.53239, -0.12719],
      ["Newbridge", 51.66582, -3.14289],
    ] },
    { ...empty, operator: "nl", stations: [["London St. Pancras Int.", 51.53054, -0.12515]] },
    { ...empty, operator: "ie", stations: [["Newbridge", null, null]] },
  ]);
  const eurostar = net.placeIndex("nl", "London St. Pancras Int.");
  expect(eurostar).toBe(net.placeIndex("gb", "London St Pancras International"));
  expect(eurostar).not.toBe(net.placeIndex("gb", "London Kings Cross"));
  expect(net.placeIndex("ie", "Newbridge")).not.toBe(net.placeIndex("gb", "Newbridge"));
});
const M = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

function run(trainNo: string, stops: [string, string][], dates = DATES): TripRun {
  return {
    trainNo,
    category: "X",
    dates,
    stops: stops.map(([station, t]) => {
      const [arr = t, dep = t] = t.split("/");
      return { station, arr: M(arr), dep: M(dep) };
    }),
  };
}

function bundle(operator: string, runs: TripRun[], coords: Record<string, [number, number]> = {}): SearchBundle {
  return encodeBundle(operator, "interrail", runs, new Map(Object.entries(coords))) as SearchBundle;
}

it("leaves time after a transfer for London-bound Eurostar check-in only", () => {
  const nl = bundle("nl", [
    run("Early", [["Amiens", "07:00"], ["Lille Europe", "08:07"]]),
    run("Late", [["Amiens", "08:15"], ["Lille Europe", "09:18"]]),
    run("Local", [["Lille Europe", "09:30"], ["Arras", "09:50"]]),
    { ...run("9115", [["Lille Europe", "09:36"], ["London St Pancras", "10:57"]]), category: "Eurostar" },
    { ...run("9322", [["Lille Europe", "09:37"], ["Brussels", "10:12"]]), category: "Eurostar" },
  ]);
  const net = new Network([nl]);
  const origin = net.resolve("Amiens")!;
  const london = net.resolve("London St Pancras")!;
  const day = DATES[0]!;
  expect(net.journeys(origin, london, day)[0]?.legs[0]?.trainNo).toBe("Early");
  expect(net.journeys(origin, net.resolve("Brussels")!, day)[0]?.legs[0]?.trainNo).toBe("Late");
  const reach = net.reachable(origin, day);
  expect(reach.get(net.placeIndex("nl", "London St Pancras"))?.legs[0]?.trainNo).toBe("Early");
  expect(reach.get(net.placeIndex("nl", "Arras"))?.legs[0]?.trainNo).toBe("Late");
});

const RENFE = bundle(
  "renfe",
  [
    run("03063", [["Madrid-Puerta de Atocha", "07:00"], ["Zaragoza-Delicias", "08:20/08:22"], ["Barcelona-Sants", "09:30"]]),
    run("03071", [["Madrid-Puerta de Atocha", "07:45"], ["Barcelona-Sants", "10:10"]]),
    // A night train of the 12th that reaches Barcelona after midnight.
    run("00900", [["Madrid-Puerta de Atocha", "23:30"], ["Zaragoza-Delicias", "24:40/24:45"], ["Barcelona-Sants", "25:50"]], ["2026-10-12"]),
  ],
  {
    "Madrid-Puerta de Atocha": [40.4066, -3.6892],
    "Zaragoza-Delicias": [41.6582, -0.9112],
    "Barcelona-Sants": [41.3792, 2.1404],
  },
);
// SNCF's tgvmax has names only.
const SNCF = bundle("sncf", [
  // Too tight after the 09:30 arrival: changing between two operators takes 15 minutes.
  run("9702", [["BARCELONA SANTS", "09:40"], ["PARIS (intramuros)", "16:00"]]),
  run("9714", [["BARCELONA SANTS", "10:45"], ["PARIS (intramuros)", "17:20"]]),
]);
const NL = bundle(
  "nl",
  [
    // Crossing Paris from an unplaced station takes an hour: 18:00 is too early after 17:20.
    run("9343", [["Paris Nord", "18:00"], ["Amsterdam Centraal", "21:20"]]),
    run("9351", [["Paris Nord", "19:30"], ["Amsterdam Centraal", "22:50"]]),
  ],
  { "Paris Nord": [48.8809, 2.3553], "Amsterdam Centraal": [52.3791, 4.9003] },
);
const DE = bundle("de", [run("ICE 9", [["Paris Est", "08:55"], ["Frankfurt (Main) Hbf", "12:45"]])], {
  "Paris Est": [48.8768, 2.3592],
  "Frankfurt (Main) Hbf": [50.107, 8.6632],
});

describe("station matching", () => {
  it("finds both Avignon terminals when only the international feed has coordinates", () => {
    const net = new Network([
      bundle("sncf", [run("1", [["Paris", "08:00"], ["AVIGNON CENTRE", "11:00"]])]),
      bundle("de", [run("2", [["Mannheim Hbf", "08:00"], ["Avignon TGV", "14:00"]])],
        { "Mannheim Hbf": [49.48, 8.47], "Avignon TGV": [43.92, 4.79] }),
    ]);
    const city = net.resolve("Avignon")!;
    expect(city.places).toHaveLength(2);
    for (const from of ["Paris", "Mannheim Hbf"]) {
      expect(net.journeys(net.resolve(from)!, city, DATES[0]!)).toHaveLength(1);
    }
  });

  const net = new Network([RENFE, SNCF, NL, DE]);

  it("folds spellings of one station and drops generic words", () => {
    expect(normalize("BARCELONA SANTS")).toBe(normalize("Barcelona-Sants"));
    expect(normalize("Zürich HB")).toBe("zurich");
    expect(normalize("Frankfurt (Main) Hbf")).toBe("frankfurt main");
  });

  it("makes one place of a station two operators name differently", () => {
    const sants = net.places.filter((p) => p.stations.some((s) => normalize(s.name) === "barcelona sants"));
    expect(sants).toHaveLength(1);
    expect(sants[0]?.stations.map((s) => s.operator).sort()).toEqual(["renfe", "sncf"]);
    // Named and placed after the operator that publishes a position.
    expect(sants[0]).toMatchObject({ name: "Barcelona-Sants", lat: 41.3792 });
  });

  it("names a place after its busiest station, and counts the trips calling there", () => {
    const b = bundle(
      "renfe",
      [
        run("C1", [["Madrid-Atocha Cercanías", "07:00"], ["Getafe", "07:20"]]),
        run("AVE1", [["Madrid-Puerta de Atocha", "08:00"], ["Sevilla", "10:30"]]),
        run("AVE2", [["Madrid-Puerta de Atocha", "09:00"], ["Sevilla", "11:30"]]),
      ],
      // Two platforms' worth apart: one station.
      { "Madrid-Atocha Cercanías": [40.4065, -3.6895], "Madrid-Puerta de Atocha": [40.4066, -3.6892], Getafe: [40.3, -3.7], Sevilla: [37.39, -5.97] },
    );
    const atocha = new Network([b]).places.find((p) => p.stations.length === 2);
    expect(atocha).toMatchObject({ name: "Madrid-Puerta de Atocha", lat: 40.4066, calls: 3 });
  });

  it("prefers a name its stations share over a busier one without the town", () => {
    const tram = bundle(
      "de",
      [1, 2, 3, 4].map((i) => run(`T${i}`, [["Hauptbahnhof (U, Tram)", "07:00"], ["Pasing", "07:10"]])).concat([
        run("RB1", [["München Hbf", "08:00"], ["Garmisch-Partenkirchen", "09:22"]]),
      ]),
      { "Hauptbahnhof (U, Tram)": [48.1402, 11.5601], "München Hbf": [48.1403, 11.5600], Pasing: [48.15, 11.46], "Garmisch-Partenkirchen": [47.49, 11.1] },
    );
    const obb = bundle("at", [run("RJ1", [["München Hauptbahnhof", "10:00"], ["Salzburg Hbf", "11:30"]])], {
      "München Hauptbahnhof": [48.1401, 11.5602],
      "Salzburg Hbf": [47.81, 13.05],
    });
    const net = new Network([tram, obb]);
    expect(net.places.find((p) => p.stations.length === 3)?.name).toBe("München Hbf");
  });

  it("keeps the name most of a place's stations use", () => {
    const at = (op: string, name: string, n: number): SearchBundle =>
      bundle(op, Array.from({ length: n }, (_, i) => run(`${op}${i}`, [[name, "07:00"], ["Elsewhere " + op, "08:00"]])), {
        [name]: [47.3779, 8.5403],
        ["Elsewhere " + op]: [46 + n / 10, 7],
      });
    // The quay's stop is busiest, but three operators call the place "Zürich HB".
    const net = new Network([at("ch", "Zürich HB", 2), at("de", "Zürich HB", 1), at("at", "Zürich HB", 1), at("x", "Zürich, Bahnhofquai", 9)]);
    expect(net.places.find((p) => p.stations.length === 4)?.name).toBe("Zürich HB");
  });

  it("does not walk between Quero Vas in Italy and an unlocated Quero in Spain", () => {
    const net = new Network([
      bundle("it", [run("1", [["Padova", "08:00"], ["Quero Vas", "09:00"]])], { "Quero Vas": [45.9, 11.9] }),
      bundle("renfe", [
        run("2", [["Quero", "11:00"], ["Madrid-Chamartín", "12:00"]]),
        run("3", [["Barcelona-Sants", "09:00"], ["Madrid-Puerta de Atocha", "12:00"]]),
      ]),
    ]);
    const madrid = net.resolve("madrid")!;
    expect(madrid.places).toHaveLength(2);
    expect(net.journeys(net.resolve("padova")!, madrid, DATES[0]!)).toEqual([]);
    expect(net.journeys(net.resolve("barcelona")!, madrid, DATES[0]!)).toHaveLength(1);
  });

  it("groups a town's stations, placed or not, and finds the town first", () => {
    const paris = net.resolve("paris");
    expect(paris?.kind).toBe("city");
    expect(paris?.places.map((i) => net.places[i]?.name).sort()).toEqual(["PARIS (intramuros)", "Paris Est", "Paris Nord"]);
    expect(net.find("paris")[0]?.id).toBe("paris");
    expect(net.resolve("Amsterdam Centraal")?.kind).toBe("station");
  });

  it.each([
    [["Borgo a Mozzano", 43.98, 10.55], ["Borgo a Buggiano", 43.88, 10.73], false],
    [["Castel Bolognese", 44.32, 11.8], ["Castel San Pietro", 44.4, 11.59], false],
    [["Porto S.Giorgio Fermo", 43.18, 13.80], ["Porto S.Elpidio", 43.26, 13.76], false],
    [["Torre del Greco", 40.79, 14.36], ["Torre Annunziata Centrale", 40.75, 14.45], false],
    [["Torre Annunziata Citta'", 40.76, 14.44], ["Torre Annunziata Centrale", 40.75, 14.45], true],
  ] as const)("distinguishes towns with shared prefixes near %s and %s", (a, b, same) => {
    const net = new Network([bundle("it", [run("1", [[a[0], "08:00"], [b[0], "08:20"]])], {
      [a[0]]: [a[1], a[2]], [b[0]]: [b[1], b[2]],
    })]);
    expect(new Set(net.places.map(p => p.city)).size).toBe(same ? 1 : 2);
  });

  it("keeps Porto's Portuguese stations in the same town", () => {
    const net = new Network([bundle("pt", [run("1", [["Porto Campanhã", "08:00"], ["Porto São Bento", "08:05"]])], {
      "Porto Campanhã": [41.1487, -8.5855], "Porto São Bento": [41.1456, -8.6103],
    })]);
    expect(net.places.map(p => p.city)).toEqual(["porto", "porto"]);
  });

  it("keeps Bad Homburg and Bad Vilbel two towns", () => {
    const net = new Network([bundle("de", [run("1", [["Bad Homburg", "08:00"], ["Bad Vilbel", "08:20"]])], {
      "Bad Homburg": [50.2203, 8.6214], "Bad Vilbel": [50.1883, 8.7394],
    })]);
    expect(net.places.map((p) => p.city)).toEqual(["bad-homburg", "bad-vilbel"]);
  });
});

describe("journey search", () => {
  const net = new Network([RENFE, SNCF, NL, DE]);
  const go = (from: string, to: string, date = "2026-10-12", time?: string) =>
    net.journeys(net.resolve(from) as never, net.resolve(to) as never, date, { time });

  it("finds Madrid to Amsterdam across three operators and across Paris", () => {
    const first = go("madrid", "amsterdam")[0];
    expect(first?.changes).toBe(2);
    expect(first?.legs.map((l) => [l.operator, l.trainNo, l.from, l.to])).toEqual([
      // The later of two trains that make the same connection.
      ["renfe", "03071", "Madrid-Puerta de Atocha", "Barcelona-Sants"],
      ["sncf", "9714", "BARCELONA SANTS", "PARIS (intramuros)"],
      ["nl", "9351", "Paris Nord", "Amsterdam Centraal"],
    ]);
    expect(first).toMatchObject({ departure: "2026-10-12T07:45", arrival: "2026-10-12T22:50", duration: 905 });
  });

  it("stays on one train through its stops", () => {
    const j = go("Madrid-Puerta de Atocha", "Barcelona-Sants")[0];
    expect(j?.legs).toEqual([
      {
        operator: "renfe",
        trainNo: "03063",
        category: "X",
        from: "Madrid-Puerta de Atocha",
        to: "Barcelona-Sants",
        departure: "2026-10-12T07:00",
        arrival: "2026-10-12T09:30",
        stops: 2,
      },
    ]);
  });

  it("offers each later departure that arrives later too, and nothing before the time asked", () => {
    const list = go("Madrid-Puerta de Atocha", "Barcelona-Sants", "2026-10-12", "07:01");
    expect(list.map((j) => j.legs[0]?.trainNo)).toEqual(["03071", "00900"]);
  });

  it("allows a change after midnight at a station also reachable on foot from the origin", () => {
    const local = new Network([bundle("nl", [
      run("first", [["Amsterdam Zuid", "23:55"], ["Amsterdam Centraal", "24:10"]]),
      run("next", [["Amsterdam Centraal", "25:15"], ["Rotterdam", "26:15"]]),
    ], {
      "Amsterdam Zuid": [52.339, 4.873], "Amsterdam Centraal": [52.379, 4.900], Rotterdam: [51.925, 4.469],
    })]);
    const from = [local.placeIndex("nl", "Amsterdam Zuid")!];
    const to = local.placeIndex("nl", "Rotterdam")!;
    const journeys = local.journeys(from, [to], DATES[0]!);
    expect(journeys.map(j => j.legs.map(l => l.trainNo))).toEqual([["first", "next"]]);
    expect(journeys[0]).toEqual(local.reachable(from, DATES[0]!).get(to));
    expect(local.journeys(from, [to], DATES[0]!, { maxTrains: 1 })).toEqual([]);
  });

  it("does not return to the origin to catch tomorrow's first train", () => {
    const local = new Network([bundle("nl", [
      run("out", [["Amsterdam Zuid", "23:55"], ["Amsterdam Centraal", "24:10"]]),
      run("next", [["Amsterdam Zuid", "25:15"], ["Rotterdam", "26:15"]]),
    ], {
      "Amsterdam Zuid": [52.339, 4.873], "Amsterdam Centraal": [52.379, 4.900], Rotterdam: [51.925, 4.469],
    })]);
    const from = [local.placeIndex("nl", "Amsterdam Zuid")];
    const to = local.placeIndex("nl", "Rotterdam");
    expect(local.journeys(from, [to], DATES[0]!)).toEqual([]);
    expect(local.reachable(from, DATES[0]!).has(to)).toBe(false);
  });

  it("keeps a direct train and the last of many feeders into a faster connection", () => {
    const feeders = Array.from({ length: 60 }, (_, i) => {
      const minute = String(i).padStart(2, "0");
      return run("f" + i, [["Alpha", "07:" + minute], ["Hub", "08:" + minute]]);
    });
    const local = new Network([bundle("de", [
      ...feeders, run("direct", [["Alpha", "09:30"], ["Bravo", "15:00"]]),
      run("fast", [["Hub", "10:00"], ["Bravo", "11:00"]]),
    ])]);
    const scan = vi.spyOn(local as unknown as { scan: () => unknown }, "scan");
    const list = local.journeys(local.resolve("Alpha")!, local.resolve("Bravo")!, DATES[0]!);
    expect(list.map(j => j.legs.map(l => l.trainNo))).toEqual([["f59", "fast"], ["direct"]]);
    expect(scan.mock.calls.length).toBeLessThan(30);
  });

  it("offers a slower direct train that still calls somewhere after the faster change arrives", () => {
    const net = new Network([bundle("de", [
      run("direct", [["Alpha", "08:00"], ["Town", "13:20/13:30"], ["Bravo", "14:00"]]),
      run("first", [["Alpha", "08:30"], ["Hub", "09:30"]]),
      run("second", [["Hub", "10:00"], ["Bravo", "12:00"]]),
    ])]);
    const list = net.journeys(net.resolve("alpha")!, net.resolve("bravo")!, DATES[0]!);
    expect(list.map((j) => j.legs.map((l) => l.trainNo).join("+"))).toEqual(["direct", "first+second"]);
  });

  it("catches the previous day's night train after midnight", () => {
    const j = go("Zaragoza-Delicias", "Barcelona-Sants", "2026-10-13")[0];
    expect(j).toMatchObject({ departure: "2026-10-13T00:45", arrival: "2026-10-13T01:50" });
  });

  it("returns nothing between places with no train", () => {
    expect(go("frankfurt", "madrid")).toEqual([]);
  });

  it("uses each operator's own clock", () => {
    const fi = bundle("fi", [run("IC 1", [["Helsinki", "10:00"], ["Tampere", "11:30"]])], {
      Helsinki: [60.1719, 24.9414],
      Tampere: [61.4986, 23.7737],
    });
    const j = new Network([fi]).journeys([0], [1], "2026-10-12", { time: "09:30" })[0];
    expect(j).toMatchObject({ departure: "2026-10-12T10:00", arrival: "2026-10-12T11:30", duration: 90 });
  });

  it("links Glasgow terminals without offering an impossible change from Brighton to London", () => {
    const net = new Network([bundle("gb", [
      run("1", [["Lewes", "08:00"], ["London Road (Brighton)", "08:15"]]),
      run("2", [["London Euston", "10:00"], ["Glasgow Central", "14:00"]]),
      run("3", [["Glasgow Queen Street", "15:30"], ["Perth", "16:55"]]),
      run("4", [["London Kings Cross", "12:00"], ["York", "14:00"]]),
    ])]);
    expect(net.resolve("glasgow")?.places).toHaveLength(2);
    expect(net.resolve("london")?.places).toHaveLength(2);
    expect(net.journeys(net.resolve("lewes")!, net.resolve("perth")!, DATES[0]!)).toEqual([]);
    expect(net.journeys(net.resolve("london")!, net.resolve("perth")!, DATES[0]!)[0]?.changes).toBe(1);
  });

  it("counts the final transfer to an exact station without moving the train's arrival", () => {
    const net = new Network([bundle("renfe", [
      run("1", [["Segovia", "09:00"], ["Madrid-Chamartín", "09:30"]]),
      run("2", [["Madrid-Atocha", "11:00"], ["Toledo", "11:30"]]),
    ])]);
    const start = net.resolve("segovia")!;
    const target = [net.placeIndex("renfe", "Madrid-Atocha")];
    const trip = net.journeys(start, target, DATES[0]!)[0];
    expect(trip).toMatchObject({ duration: 90, arrival: DATES[0] + "T10:30" });
    expect(trip?.legs[0]?.arrival).toBe(DATES[0] + "T09:30");
    expect(net.journeys(start, net.resolve("madrid")!, DATES[0]!)[0]?.duration).toBe(30);
  });

  it("does not let tomorrow's express remove tonight's sleeper", () => {
    const night = run("NJ", [["Alpha", "22:00"], ["Bravo", "32:00"]], [DATES[0]!]);
    const express = run("ICE", [["Alpha", "05:00"], ["Bravo", "06:00"]], [DATES[1]!]);
    const net = new Network([bundle("de", [{ ...night, category: "NJ" }, express])]);
    const go = (day: string) => net.journeys(net.resolve("alpha")!, net.resolve("bravo")!, day);
    expect(go(DATES[0]!)[0]?.legs[0]?.trainNo).toBe("NJ");
    expect(go(DATES[1]!)[0]?.legs[0]?.trainNo).toBe("ICE");
  });

  it("can board the last train two dates after the first", () => {
    const net = new Network([bundle("de", [
      run("1", [["Alpha", "20:00"], ["Bravo", "23:00"]], [DATES[0]!]),
      run("2", [["Bravo", "12:00"], ["Charlie", "23:30"]], [DATES[1]!]),
      run("3", [["Charlie", "06:00"], ["Echo", "09:00"]], ["2026-10-14"]),
    ])]);
    expect(net.journeys(net.resolve("alpha")!, net.resolve("echo")!, DATES[0]!)[0]?.arrival).toBe("2026-10-14T09:00");
  });

  it.each([
    ["it", "ICN", true], ["ch", "ICN", false], ["de", "ES", true], ["de", "UEX", true],
    ["no", "F", true], ["no", "F", false],
  ] as const)("applies both night filters to %s %s (overnight %s)", (operator, category, night) => {
    const train = run("1", [["Alpha", night ? "22:00" : "10:00"], ["Bravo", night ? "31:30" : "13:30"]]);
    const net = new Network([bundle(operator, [{ ...train, category }])]);
    const go = (filter: "only" | "exclude") =>
      net.journeys(net.resolve("alpha")!, net.resolve("bravo")!, DATES[0]!, { night: filter });
    expect(go("only")).toHaveLength(night ? 1 : 0);
    expect(go("exclude")).toHaveLength(night ? 0 : 1);
  });

  it("excludes numbered FlixTrain lines in older published German bundles", () => {
    const line = run("1", [["Alpha", "08:00"], ["Bravo", "09:00"]]);
    const net = new Network([bundle("de", [{ ...line, category: "FLX10" }])]);
    const start = net.resolve("alpha")!;
    expect(net.journeys(start, net.resolve("bravo")!, DATES[0]!)).toEqual([]);
    expect(net.reachable(start, DATES[0]!).size).toBe(0);
  });

  it.each(["ST PANCRAS INTERNATIONAL", "St. Pancras", "St Pancras Intl", "St Pancras International (Low Level)"])("connects %s to its Dutch timetable name", (station) => {
    const net = new Network([
      bundle("gb", [run("G", [["Leicester", "08:00"], [station, "10:00"]])]),
      bundle("nl", [run("E", [["London St Pancras", "12:30"], ["Rotterdam", "16:00"]])]),
    ]);
    expect(net.journeys(net.resolve("leicester")!, net.resolve("rotterdam")!, DATES[0]!)[0]?.changes).toBe(1);
  });

  it("does not offer a London transfer at St Pancras Road", () => {
    const net = new Network([
      bundle("gb", [run("G", [["Leicester", "08:00"], ["St Pancras Road", "10:00"]])]),
      bundle("nl", [run("E", [["London St Pancras", "12:30"], ["Rotterdam", "16:00"]])]),
    ]);
    expect(net.journeys(net.resolve("leicester")!, net.resolve("rotterdam")!, DATES[0]!)).toEqual([]);
  });

  it("respects London's clock and changes terminals even with no coordinates", () => {
    const net = new Network([
      bundle("gb", [run("G", [["York", "08:00"], ["London Euston", "10:00"]])]),
      bundle("nl", [run("E", [["London St Pancras", "12:30"], ["Rotterdam", "16:00"]])]),
    ]);
    const trip = net.journeys(net.resolve("york")!, net.resolve("rotterdam")!, DATES[0]!)[0]!;
    expect(trip.legs[1]?.departure).toBe("2026-10-12T11:30");
    expect(net.journeys(net.resolve("london")!, net.resolve("rotterdam")!, DATES[0]!, { time: "11:31" })).toEqual([]);
  });

  it("keeps an imported Lugo distinct from a namesake across the continent", () => {
    const net = new Network([
      bundle("it", [run("I", [["Ravenna", "08:00"], ["Lugo", "09:00"]])], { Lugo: [44.4, 11.9] }),
      bundle("renfe", [run("R", [["Lugo", "09:30"], ["Madrid", "12:00"]])]),
    ]);
    expect(net.placeIndex("it", "Lugo")).not.toBe(net.placeIndex("renfe", "Lugo"));
    expect(net.journeys(net.resolve("ravenna")!, net.resolve("madrid")!, DATES[0]!)).toEqual([]);
  });

  it("boards a multi-day service on the final morning even after the service calendar ends", () => {
    const b = bundle("renfe", [run("night", [["Alpha", "23:00"], ["Bravo", "48:15"], ["Charlie", "49:15"]], ["2026-10-10"])]);
    const net = new Network([b]);
    const date = lastDepartureDate(b);
    expect(date).toBe("2026-10-12");
    const from = net.resolve("bravo")!;
    const to = net.resolve("charlie")!;
    const trip = net.journeys(from, to, date)[0];
    expect(trip).toMatchObject({ departure: date + "T00:15", duration: 60 });
    expect(net.reachable(from, date).get(to.places[0]!)).toEqual(trip);
  });

  it("counts the initial walk for a specific station, with the train's actual time on the leg", () => {
    const net = new Network([bundle("renfe", [
      run("direct", [["Madrid-Atocha", "07:00"], ["Toledo", "07:40"]]),
      run("fast", [["Madrid-Chamartín", "08:00"], ["Toledo", "08:10"]]),
      run("only", [["Madrid-Chamartín", "08:00"], ["Segovia", "08:20"]]),
    ], { "Madrid-Atocha": [40.4066, -3.6892], "Madrid-Chamartín": [40.4722, -3.6825] })]);
    const from = net.resolve("madrid-atocha")!;
    const date = DATES[0]!;
    const toledo = net.placeIndex("renfe", "Toledo");
    expect(net.reachable(from, date).get(toledo)?.duration).toBe(40);
    expect(net.reachable(net.resolve("madrid")!, date).get(toledo)?.duration).toBe(10);
    const trip = net.journeys(from, net.resolve("segovia")!, date)[0];
    expect(trip).toMatchObject({ departure: date + "T07:00", duration: 80, legs: [{ departure: date + "T08:00" }] });
    expect(net.reachable(from, date, { maxMinutes: 79 }).has(net.placeIndex("renfe", "Segovia"))).toBe(false);
  });

  it("reaches a train across town by rail when walking would miss it", () => {
    const net = new Network([bundle("renfe", [
      run("1", [["Madrid-Atocha", "07:00"], ["Madrid-Chamartín", "07:05"]]),
      run("2", [["Madrid-Chamartín", "07:20"], ["Bravo", "08:00"]]),
    ])]);
    const reach = net.reachable(net.resolve("madrid-atocha")!, DATES[0]!, { time: "07:00" });
    expect(reach.get(net.placeIndex("renfe", "Bravo"))?.changes).toBe(1);
  });

  it("gives a train that crosses the Channel each end's local time", () => {
    const nl = bundle("nl", [run("9125", [["Rotterdam", "08:40"], ["London", "11:57"]]), run("9132", [["London", "14:04"], ["Rotterdam", "17:12"]])], {
      Rotterdam: [51.9249, 4.4692],
      London: [51.5305, -0.1252],
    });
    const net = new Network([nl]);
    const go = (from: string, to: string, time: string) => net.journeys(net.resolve(from)!, net.resolve(to)!, "2026-10-12", { time })[0];
    expect(go("rotterdam", "london", "08:40")).toMatchObject({ departure: "2026-10-12T08:40", arrival: "2026-10-12T10:57", duration: 197 });
    expect(go("london", "rotterdam", "13:04")).toMatchObject({ departure: "2026-10-12T13:04", arrival: "2026-10-12T17:12", duration: 188 });
    expect(go("london", "rotterdam", "13:05")).toBeUndefined();
  });

  it("lists every place reachable from a town, each with its fastest journey", () => {
    const madrid = net.resolve("madrid");
    const reach = net.reachable(madrid as never, "2026-10-12");
    const byName = new Map([...reach].map(([p, j]) => [net.places[p]?.name, j]));
    expect([...byName.keys()].sort()).toEqual([
      "Amsterdam Centraal",
      "Barcelona-Sants",
      "PARIS (intramuros)",
      "Zaragoza-Delicias",
    ]);
    // Paris Nord is only walked to: no train arrives there.
    // The night train takes 2h20, 03071 2h25, 03063 2h30.
    expect(byName.get("Barcelona-Sants")?.legs.map((l) => l.trainNo)).toEqual(["00900"]);
    expect(byName.get("Amsterdam Centraal")).toMatchObject({ changes: 2, arrival: "2026-10-12T22:50" });
  });

  it("finds the shortest journey when a slower train leaves earlier in the same hour", () => {
    const shortest = (runs: TripRun[]) => {
      const hour = new Network([bundle("renfe", runs)]);
      const reach = hour.reachable([hour.placeIndex("renfe", "Alpha")], "2026-10-12");
      return reach.get(hour.placeIndex("renfe", "Bravo"))?.legs.map((l) => l.trainNo);
    };
    expect(shortest([
      run("SLOW", [["Alpha", "07:05"], ["Bravo", "09:55"]]),
      run("FAST", [["Alpha", "07:50"], ["Bravo", "10:00"]]),
    ])).toEqual(["FAST"]);
    expect(shortest([
      run("F1", [["Alpha", "07:05"], ["Hub", "08:00"]]),
      run("F2", [["Alpha", "07:45"], ["Hub", "08:40"]]),
      run("X", [["Hub", "09:00"], ["Bravo", "10:00"]]),
    ])).toEqual(["F2", "X"]);
  });

  it("finds a station's place by the operator's own name", () => {
    const p = net.placeIndex("sncf", "BARCELONA SANTS");
    expect(net.places[p]?.name).toBe("Barcelona-Sants");
    expect(net.placeIndex("renfe", "Barcelona-Sants")).toBe(p);
    expect(net.placeIndex("sncf", "Nowhere")).toBe(-1);
  });
});

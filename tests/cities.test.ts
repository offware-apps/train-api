import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildCities } from "../src/cities";
import { CityDirectory, validCities } from "../src/directory";
import { Network } from "../src/search";
import { query } from "../src/queries";
import type { State } from "../src/load";

const rows = buildCities(
  "100\tWarsaw\tWarsaw\t\t52.23\t21.01\tP\tPPLC\tPL\t\t\t\t\t\t1700000",
  [
    "id;name;country;latitude;longitude;is_city;info:en",
    "1;Warszawa;PL;52.23;21.01;t;Warsaw",
    "2;München;DE;48.14;11.56;t;Munich",
    "3;Rabat;MA;34.02;-6.84;t;",
  ].join("\n"),
);

describe("city directory", () => {
  it("links Copenhagen to the Swedish timetable's central station ahead of the airport", () => {
    const cities = buildCities("", "id;name;country;latitude;longitude;is_city;info:en;info:sv\n" +
      "17515;København;DK;55.673;12.565;t;Copenhagen;Köpenhamn");
    const directory = new CityDirectory(cities);
    directory.connect("airport", "Copenhagen Airport", 55.63, 12.645, "SE");
    directory.connect("city", "Köpenhamn H", 55.673, 12.564, "SE");
    expect(directory.served(directory.get("Copenhagen")!)).toBe("city");
    expect(directory.served(directory.get("København")!)).toBe("city");
  });

  it("builds the timetable even if the optional city archive was cut short", () => {
    const cwd = mkdtempSync(join(tmpdir(), "cities-"));
    mkdirSync(join(cwd, "data/raw"), { recursive: true });
    writeFileSync(join(cwd, "data/raw/cities500.zip"), Buffer.from("PK\x03\x04"));
    const run = spawnSync(process.execPath, [
      "--import", createRequire(import.meta.url).resolve("tsx"), resolve("scripts/build-api.ts"),
      "--gtfs", "renfe=" + resolve("tests/fixtures/gtfs-mini"), "--from", "2026-10-05",
    ], { cwd, encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    const index = JSON.parse(readFileSync(join(cwd, "public/v2/index.json"), "utf8"));
    expect(index.operators).toMatchObject([{ id: "renfe" }]);
    expect(index.cities).toBeUndefined();
  }, 30_000);

  it("finds a served city by a translated prefix even when the station is named locally", () => {
    const network = new Network([{ v: 2, operator: "it", dates: ["2027-01-02"], stations: [
      ["Firenze", 43.78, 11.25], ["Roma", 41.9, 12.5],
    ], families: ["IC"], trips: [["1", 0, "1", [0, 1], [300, 300, 420, 420]]] }]);
    const directory = new CityDirectory([["gn-3176959", "Florence", "IT", 43.78, 11.25, "Firenze"]]);
    directory.connect("firenze", "Firenze", 43.78, 11.25);
    const state = { network, directory, loaded: {
      bundles: [], pass: "interrail", unavailable: [], sources: new Map(),
      index: { version: 2, updatedAt: "2027-01-02T00:00:00Z", operators: [] },
    } } satisfies State;
    expect(query(state, "places", { q: "Floren" })).toMatchObject({ places: [{ id: "firenze" }] });
  });

  it("keeps European names and aliases, preferring a named local station to a near miss", () => {
    expect(validCities(rows)).toBe(true);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("Warszawa");
    const d = new CityDirectory(rows);
    expect(d.get("Warsaw")?.[0]).toBe("gn-100");
    expect(d.get("Munich")).toEqual(d.get("München (DE)"));
    expect(d.search("mun", 1)).toHaveLength(1);
    d.connect("other", "München", 55, 8);
    expect(d.served(d.get("Munich")!)).toBeUndefined();
    d.connect("munich", "München Hbf", 48.14, 11.55);
    expect(d.served(d.get("munchen")!)).toBe("munich");
  });

  it("joins an English name to its local station, including labelled stops without positions", () => {
    const cities = buildCities(
      "10\tRome\tRome\t\t41.89\t12.49\tP\tPPLC\tIT\t\t\t\t\t\t2000000",
      "id;name;country;latitude;longitude;is_city;info:en\n1;Roma;IT;41.89;12.49;t;Rome\n2;Dublin;IE;53.33;-6.24;t;",
    );
    const d = new CityDirectory(cities);
    d.connect("roma", "Roma Termini", 41.89, 12.5);
    d.connect("dublin-heuston", "Dublin Heuston", null, null);
    expect(d.served(d.get("Rome")!)).toBe("roma");
    expect(d.served(d.get("Dublin")!)).toBe("dublin-heuston");
  });

  it.each([
    ["MARSEILLE ST CHARLES", "Marseille", true], ["MONTPELLIER SAINT ROCH", "Montpellier", true],
    ["Galway (Ceannt)", "Galway", true], ["Limerick (Colbert)", "Limerick", true],
    ["Limerick Junction", "Limerick", false], ["SEVILLA-SANTA JUSTA", "Sevilla", true],
    ["Besançon Viotte", "Besançon", true], ["Vigo-Guixar", "Vigo", true],
    ["ANGERS SAINT LAUD", "Angers", true], ["LIMOGES BENEDICTINS", "Limoges", true],
    ["MONTAUBAN VILLE BOURBON", "Montauban", true], ["MASSY TGV", "Massy", true],
    ["BOURG SAINT MAURICE", "Bourg", false], ["VILLENEUVE ST GEORGES", "Villeneuve", false],
  ] as const)("recognises station qualifiers in %s without coordinates", (station, city, linked) => {
    const d = new CityDirectory([["gn-1", city, "FR", 45, 3]]);
    d.connect("here", station, null, null, "FR");
    expect(d.served(d.get(city)!)).toBe(linked ? "here" : undefined);
  });

  it("uses the station position or country to distinguish cities sharing a name", () => {
    const d = new CityDirectory([
      ["gn-1", "Brest", "BY", 52.1, 23.68],
      ["gn-2", "Brest", "FR", 48.39, -4.49],
      ["gn-3", "The Hague", "NL", 52.08, 4.3, "Den Haag"],
    ]);
    d.connect("brest-fr", "Brest", 48.4, -4.5);
    expect(d.served(d.get("Brest (BY)")!)).toBeUndefined();
    expect(d.served(d.get("Brest (FR)")!)).toBe("brest-fr");
    d.connect("brest-by", "Brest", null, null, "BY");
    expect(d.served(d.get("Brest (BY)")!)).toBe("brest-by");
    d.connect("hs", "Den Haag HS", 52.07, 4.32);
    d.connect("main", "Den Haag Centraal", 52.08, 4.32);
    expect(d.served(d.get("The Hague")!)).toBe("main");
  });

  it("limits foreign matches for unlocated Irish and Spanish services", () => {
    const d = new CityDirectory([
      ["gn-1", "Belfast", "GB", 54.6, -5.93], ["gn-2", "Liverpool", "GB", 53.4, -2.99],
      ["gn-3", "Porto", "PT", 41.15, -8.61], ["gn-4", "Perpignan", "FR", 42.7, 2.89],
      ["gn-5", "Lille", "FR", 50.63, 3.06],
    ]);
    for (const name of ["Belfast", "Liverpool"]) d.connect(name, name, null, null, "IE");
    for (const name of ["Porto", "Perpignan", "Lille"]) d.connect(name, name, null, null, "ES");
    for (const name of ["Belfast", "Porto", "Perpignan"]) expect(d.served(d.get(name)!)).toBe(name);
    for (const name of ["Liverpool", "Lille"]) expect(d.served(d.get(name)!)).toBeUndefined();
  });

  it.each([
    ["Zaragoza", "Zaragoza Delicias", "Zaragoza-Portillo"],
    ["Valladolid", "Valladolid-Campo Grande", "Valladolid Universidad"],
    ["Bilbao", "Bilbao la Concordia", "Bilbao-Intermod. Abando Indalecio Prieto"],
  ])("includes both Renfe stops in %s when coordinates are missing", (city, first, second) => {
    const network = new Network([{
      v: 2, operator: "renfe", dates: ["2027-01-06"], stations: [[first, null, null], [second, null, null]],
      families: [], trips: [],
    }]);
    const directory = new CityDirectory([["gn-1", city, "ES", 41.6, -0.9]]);
    for (const p of network.places) directory.connect(p.city, p.name, p.lat, p.lon, "ES", p.id !== p.city);
    const id = directory.served(directory.get(city)!);
    expect(id).toBe(city.toLowerCase());
    expect(network.resolve(id!)?.places).toHaveLength(2);
  });

  it("keeps both Avignon stations and distinguishes a translated name from an exact station ID", () => {
    const date = "2027-01-02";
    const network = new Network([
      { v: 2, operator: "sncf", dates: [date], stations: [
        ["Paris", null, null], ["AVIGNON CENTRE", null, null], ["AVIGNON TGV", null, null],
      ], families: ["TGV"], trips: [
        ["1", 0, "1", [0, 1], [420, 420, 600, 600]], ["2", 0, "1", [0, 2], [500, 500, 670, 670]],
      ] },
      { v: 2, operator: "de", dates: [date], stations: [
        ["Bonn Hbf", 50.73, 7.09], ["Köln Hbf", 50.94, 6.96],
      ], families: ["IC"], trips: [["3", 0, "1", [0, 1], [420, 420, 450, 450]]] },
      { v: 2, operator: "it", dates: [date], stations: [
        ["Brescia", 45.53, 10.21], ["Cologne", 45.58, 9.94],
        ["PORTO S.ELPIDIO", 43.25639, 13.76075], ["PORTO S.GIORGIO FERMO", 43.17925, 13.7975],
      ], families: ["R"], trips: [["4", 0, "1", [0, 1], [550, 550, 590, 590]]] },
      { v: 2, operator: "renfe", dates: [date], stations: [
        ["Vigo-Guixar", null, null], ["Porto Campanha - O Porto Campaña", null, null],
      ], families: ["IC"], trips: [["5", 0, "1", [0, 1], [550, 550, 650, 650]]] },
    ]);
    const directory = new CityDirectory([
      ["gn-1", "Avignon", "FR", 43.95, 4.81], ["gn-2", "Köln", "DE", 50.93, 6.95, "Cologne"],
      ["gn-3", "Cologne", "IT", 45.58, 9.94], ["gn-4", "Porto", "PT", 41.15, -8.61],
      ["gn-5", "Porto", "ES", 42.17, -6.9], ["gn-6", "Porto", "IT", 40.84, 14.26],
    ]);
    for (const p of network.places) directory.connect(p.city, p.name, p.lat, p.lon,
      p.stations[0]?.operator === "renfe" ? "ES" : undefined, p.id !== p.city);
    const state: State = { network, directory, loaded: {
      bundles: [], pass: "interrail", unavailable: [], sources: new Map(),
      index: { version: 2, updatedAt: "2027-01-02T00:00:00Z", operators: [] },
    } };
    const go = (from: string, to: string) => query(state, "journeys", { from, to, date });
    expect.soft(go("Paris", "Avignon")).toMatchObject({ journeys: [expect.anything(), expect.anything()] });
    expect.soft(go("Bonn", "Cologne")).toMatchObject({ to: { id: "koln" }, journeys: [expect.anything()] });
    expect.soft(go("Brescia", "Cologne (IT)")).toMatchObject({ journeys: [expect.anything()] });
    expect.soft(go("Vigo", "Porto")).toMatchObject({ journeys: [expect.anything()] });
  });

  it("keeps a town's unqualified ID independent of letter case and respects the country", () => {
    const date = "2027-01-02";
    const network = new Network([{ v: 2, operator: "it", dates: [date], stations: [
      ["Lugo", 44.42, 11.91], ["Ravenna", 44.42, 12.20],
    ], families: ["IC"], trips: [["1", 0, "1", [1, 0], [420, 420, 450, 450]]] }, {
      v: 2, operator: "renfe", dates: [date], stations: [
        ["Lugo", 43.01, -7.56], ["Madrid", 40.4, -3.69],
      ], families: ["IC"], trips: [["2", 0, "1", [1, 0], [420, 420, 650, 650]]],
    }]);
    const directory = new CityDirectory([
      ["gn-1", "Lugo", "ES", 43.01, -7.56], ["gn-2", "Lugo", "IT", 44.42, 11.91],
    ]);
    for (const p of network.places) directory.connect(p.city, p.name, p.lat, p.lon);
    const state: State = { network, directory, loaded: {
      bundles: [], pass: "interrail", unavailable: [], sources: new Map(),
      index: { version: 2, updatedAt: "2027-01-02T00:00:00Z", operators: [] },
    } };
    for (const to of ["lugo-1", "Lugo (IT)", "gn-2"]) {
      expect(query(state, "journeys", { from: "Ravenna", to, date })).toMatchObject({ journeys: [expect.anything()] });
    }
    for (const to of ["lugo", "Lugo", "LUGO", "lugo-2", "Lugo (ES)", "gn-1"]) {
      expect(query(state, "journeys", { from: "Madrid", to, date })).toMatchObject({ journeys: [expect.anything()] });
    }
  });

  it("keeps an exact station choice and recognises French station suffixes without coordinates", () => {
    const date = "2027-01-02";
    const network = new Network([{ v: 2, operator: "sncf", dates: [date], stations: [
      ["Paris Nord", 48.88, 2.36], ["Paris Est", 48.87, 2.36], ["Bordeaux St Jean", null, null], ["Nice Ville", null, null],
      ["MARSEILLE ST CHARLES", null, null],
    ], families: ["TGV"], trips: [
      ["1", 0, "1", [0, 1], [420, 420, 440, 440]],
      ["2", 0, "1", [1, 2], [500, 500, 650, 650]],
      ["3", 0, "1", [1, 3], [540, 540, 950, 950]],
      ["4", 0, "1", [1, 4], [540, 540, 760, 760]],
    ] }]);
    const directory = new CityDirectory([
      ["gn-1", "Paris Nord", "FR", 48.88, 2.36], ["gn-2", "Paris Est", "FR", 48.87, 2.36],
      ["gn-3", "Bordeaux", "FR", 44.84, -0.58], ["gn-4", "Nice", "FR", 43.71, 7.26],
      ["gn-5", "Marseille", "FR", 43.3, 5.4],
    ]);
    for (const p of network.places) directory.connect(p.city, p.name, p.lat, p.lon);
    const state = { network, directory, loaded: {
      bundles: [], pass: "interrail", unavailable: [], sources: new Map(),
      index: { version: 2, updatedAt: "2027-01-02T00:00:00Z", operators: [] },
    } } satisfies State;
    expect(query(state, "journeys", { from: "paris-nord", to: "paris-est", date })).toMatchObject({
      from: { id: "paris-nord" }, to: { id: "paris-est" }, journeys: [{ legs: [{ trainNo: "1" }] }],
    });
    for (const to of ["Bordeaux", "Nice", "Marseille"]) {
      expect(query(state, "journeys", { from: "paris", to, date })).toMatchObject({ journeys: [expect.anything()] });
    }
  });

  it("keeps a city with no timetable out of routing even when a station shares its prefix", () => {
    const network = new Network([{ v: 2, operator: "de", dates: ["2027-01-02"], stations: [
      ["Warsaw Road", 51, 1], ["Munich", 48.14, 11.55],
    ], families: ["ICE"], trips: [["10", 0, "1", [0, 1], [300, 300, 400, 400]]] }]);
    const state = { network, directory: new CityDirectory(rows), loaded: {
      bundles: [], pass: "interrail", unavailable: [], sources: new Map(),
      index: { version: 2, updatedAt: "2027-01-02T00:00:00Z", operators: [] },
    } } satisfies State;
    expect(query(state, "places", { q: "Warsaw" })).toMatchObject({
      places: expect.arrayContaining([expect.objectContaining({ timetable: false, id: "gn-100" })]),
    });
    for (const from of ["Warsaw", "gn-100"]) {
      expect(() => query(state, "journeys", { from, to: "Munich", date: "2027-01-02" })).toThrow(/No timetable/);
    }
  });
});

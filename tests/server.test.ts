import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildIndexV2, buildOperatorBundles, fingerprint } from "../src/api";
import type { Trip } from "../src/format";
import { loadBundles, Timetables } from "../src/load";
import { Network } from "../src/search";
import { handle, type State } from "../src/server";
import { query } from "../src/queries";

const INTERRAIL = { interrail: { bookable: true, seat: "unknown" as const } };
const trip = (operator: string, trainNo: string, stops: [string, number][]): Trip => ({
  operator,
  trainNo,
  category: "X",
  dates: ["2026-10-12"],
  stops: stops.map(([station, t]) => ({ station, arr: t, dep: t })),
  passes: INTERRAIL,
});

/** A v2 folder as build-api writes it: index, then each operator's files. */
function writeApi(): string {
  const dir = join(mkdtempSync(join(tmpdir(), "train-api-v2-")), "v2");
  const renfe = buildOperatorBundles(
    "renfe",
    "Renfe (CC BY 4.0)",
    [trip("renfe", "03071", [["Madrid-Puerta de Atocha", 465], ["Barcelona-Sants", 610]])],
    new Map([
      ["Madrid-Puerta de Atocha", [40.4066, -3.6892]],
      ["Barcelona-Sants", [41.3792, 2.1404]],
    ]),
  );
  const paris = trip("sncf", "9714", [["BARCELONA SANTS", 645], ["PARIS (intramuros)", 1040]]);
  const lyon = trip("sncf", "6620", [["LYON", 645], ["PARIS (intramuros)", 765]]);
  lyon.passes = { "max-jeune": { bookable: true, seat: "free" } };
  const sncf = buildOperatorBundles("sncf", "SNCF (Licence Ouverte)", [paris, lyon], new Map());
  for (const f of [...renfe.files, ...sncf.files, buildIndexV2("2026-10-11T12:00:00Z", [renfe.entry, sncf.entry])]) {
    const p = join(dir, f.path.replace(/^v2\//, ""));
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, JSON.stringify(f.body));
  }
  return dir;
}

describe("loading bundles", () => {
  it("retains existing IDs and reconnects the last verified directory as missing operators recover", async () => {
    const dir = writeApi();
    const italy = buildOperatorBundles("it", "IT", [trip("it", "I1", [["Ravenna", 480], ["Lugo", 510]])],
      new Map([["Ravenna", [44.42, 12.2]], ["Lugo", [44.42, 11.91]]]));
    const spain = buildOperatorBundles("renfe", "ES", [trip("renfe", "R1", [["Madrid", 480], ["Lugo", 800]])],
      new Map([["Madrid", [40.4, -3.69]], ["Lugo", [43.01, -7.56]]]));
    const rows = JSON.stringify([["gn-1", "Lugo", "ES", 43.01, -7.56], ["gn-2", "Lugo", "IT", 44.42, 11.91]]);
    const cities = { count: 2, sources: ["Lugo"], sha256: fingerprint(rows) };
    const index = buildIndexV2("2026-10-11T12:00:00Z", [italy.entry, spain.entry], cities);
    for (const file of [...italy.files, ...spain.files, index]) {
      const path = join(dir, file.path.replace(/^v2\//, ""));
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, JSON.stringify(file.body));
    }
    writeFileSync(join(dir, "cities.json"), rows);
    const file = join(dir, "renfe", "interrail.json");
    const good = readFileSync(file, "utf8");
    writeFileSync(file, "null");
    const tables = new Timetables(dir, "interrail");
    const before = await tables.refresh();
    const id = before.network.resolve("Lugo")!.id;
    expect(before.directory?.served(before.directory.get("gn-1")!)).toBeUndefined();
    writeFileSync(file, good);
    const next = buildIndexV2("2026-10-12T12:00:00Z", [italy.entry, spain.entry], { ...cities, sha256: fingerprint("new") });
    writeFileSync(join(dir, "index.json"), JSON.stringify(next.body));
    const after = await tables.refresh();
    const go = (from: string, to: string) => query(after, "journeys", { from, to, date: "2026-10-12" });
    expect(go("Ravenna", id)).toMatchObject({ to: { id }, journeys: [{ legs: [{ trainNo: "I1" }] }] });
    expect(go("Madrid", "Lugo (ES)")).toMatchObject({ journeys: [{ legs: [{ trainNo: "R1" }] }] });
    expect(before.directory?.served(before.directory.get("gn-1")!)).toBeUndefined();
  });

  it("serves stations while the optional city directory is still downloading", async () => {
    const dir = writeApi();
    const rows = JSON.stringify([["gn-1", "Florence", "IT", 43.77, 11.25, "Firenze"]]);
    const metadata = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
    metadata.cities = { count: 1, bytes: Buffer.byteLength(rows), sha256: fingerprint(rows) };
    let finish!: (value: Response) => void;
    let started!: () => void;
    const fetching = new Promise<void>(resolve => { started = resolve; });
    const delayed = new Promise<Response>(resolve => { finish = resolve; });
    vi.stubGlobal("fetch", async (url: URL) => {
      const path = url.pathname.slice(1);
      if (path === "cities.json") { started(); return delayed; }
      return new Response(path === "index.json" ? JSON.stringify(metadata) : readFileSync(join(dir, path), "utf8"));
    });
    const tables = new Timetables("https://example.test/", "interrail");
    const refreshing = tables.refresh();
    const firstLookup = tables.readyWithin(200);
    try {
      await fetching;
      expect(tables.current?.network.resolve("Madrid")).toBeTruthy();
      expect(query(tables.current!, "coverage", {})).toMatchObject({ pass: "interrail" });
      expect(() => query(tables.current!, "places", { q: "Firenze" })).toThrow(/loading/);
      expect(() => query(tables.current!, "journeys", { from: "Firenze", to: "paris", date: "2026-10-12" })).toThrow(/loading/);
      expect(await firstLookup).toBe("loading");
      expect(await tables.readyWithin(20, false)).toBe(tables.current);
      expect(await tables.readyWithin(20)).toBe("loading");
      const lookup = tables.readyWithin(1000);
      finish(new Response(rows));
      const state = await lookup;
      expect(state && state !== "loading" && state.directory?.get("Firenze")?.[0]).toBe("gn-1");
    } finally {
      finish(new Response(rows));
      vi.unstubAllGlobals();
    }
    expect((await refreshing).directory?.get("Firenze")?.[0]).toBe("gn-1");
  });

  it("loads a published city directory and resolves its alternate names", async () => {
    const dir = writeApi();
    const rows = JSON.stringify([["gn-3176959", "Florence", "IT", 43.77, 11.25, "Firenze"]]);
    const index = join(dir, "index.json");
    writeFileSync(index, JSON.stringify({
      ...JSON.parse(readFileSync(index, "utf8")),
      cities: { count: 1, bytes: Buffer.byteLength(rows), sha256: fingerprint(rows) },
    }));
    const tables = new Timetables(dir, "interrail");
    const partial = await tables.refresh();
    expect(partial.directory).toBeUndefined();
    const bundle = join(dir, "renfe", "interrail.json");
    const original = readFileSync(bundle, "utf8");
    writeFileSync(bundle, "null");
    writeFileSync(join(dir, "cities.json"), rows);
    expect((await tables.refresh()).directory?.get("Firenze")?.[0]).toBe("gn-3176959");
    expect(tables.current?.network).toBe(partial.network);
    writeFileSync(bundle, original);
    const metadata = JSON.parse(readFileSync(index, "utf8"));
    writeFileSync(join(dir, "cities.json"), "[]");
    writeFileSync(index, JSON.stringify({ ...metadata, updatedAt: "2026-10-12T12:00:00Z" }));
    const refreshed = await tables.refresh();
    expect(refreshed.directory?.get("Firenze")?.[0]).toBe("gn-3176959");
    expect(refreshed.network).not.toBe(partial.network);
    const next = JSON.stringify([...JSON.parse(rows), ["gn-2", "Roma", "IT", 41.9, 12.5, "Rome"]]);
    const cities = { ...metadata.cities, count: 2, sources: ["new"], sha256: fingerprint(next) };
    writeFileSync(index, JSON.stringify({ ...metadata, cities, updatedAt: "2026-10-13T12:00:00Z" }));
    const waiting = await tables.refresh();
    expect(waiting.directory?.get("Firenze")?.[0]).toBe("gn-3176959");
    expect(query(waiting, "coverage", {})).toMatchObject({ directory: { entries: 1 } });
    writeFileSync(join(dir, "cities.json"), next);
    const recovered = await tables.refresh();
    expect(recovered.directory?.get("Rome")?.[0]).toBe("gn-2");
    expect(query(recovered, "coverage", {})).toMatchObject({ directory: { entries: 2, sources: ["new"] } });
  });

  it("bounds the MCP wait and uses the same download once it finishes", async () => {
    const dir = writeApi();
    const tables = new Timetables(dir);
    vi.useFakeTimers();
    try {
      const pending = tables.readyWithin(10000);
      vi.advanceTimersByTime(10000);
      expect(await pending).toBe("loading");
      const state = await tables.refresh();
      expect(await tables.readyWithin(10000)).toBe(state);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reuses verified bundles on partial retries and picks up a changed digest at the same timestamp", async () => {
    const dir = writeApi();
    const tables = new Timetables(dir, "interrail", ["renfe", "nl"]);
    const first = await tables.refresh();
    const again = await loadBundles(dir, { operators: ["renfe", "nl"], previous: first.loaded });
    expect(again.bundles[0]).toBe(first.loaded.bundles[0]);
    const op = buildOperatorBundles("renfe", "Renfe", [trip("renfe", "NEW", [["Madrid", 540], ["Barcelona", 600]])], new Map());
    for (const f of [...op.files, buildIndexV2(first.loaded.index.updatedAt, [op.entry])]) {
      writeFileSync(join(dir, f.path.slice(3)), JSON.stringify(f.body));
    }
    const next = await tables.refresh();
    expect(next.loaded.bundles[0]?.trips[0]?.[0]).toBe("NEW");
    expect(await tables.refresh()).toBe(next);
  });

  it("accepts boarding after midnight on the final night train", async () => {
    const dir = writeApi();
    const sleeper = trip("renfe", "03171", [["Madrid", 1410], ["Zaragoza", 1485], ["Barcelona", 1550]]);
    const op = buildOperatorBundles("renfe", "Renfe", [sleeper], new Map());
    for (const f of [...op.files, buildIndexV2("2026-10-11T12:00:00Z", [op.entry])]) {
      writeFileSync(join(dir, f.path.slice(3)), JSON.stringify(f.body));
    }
    const state = await new Timetables(dir).refresh();
    expect(query(state, "coverage", {})).toMatchObject({ operators: [{ lastDate: "2026-10-13" }] });
    expect(query(state, "journeys", { from: "Zaragoza", to: "Barcelona", date: "2026-10-13" }))
      .toMatchObject({ journeys: [{ departure: "2026-10-13T00:45" }] });
  });

  it("shares a concurrent refresh and ignores a replayed or older index", async () => {
    const dir = writeApi();
    const tables = new Timetables(dir);
    const pending = tables.refresh();
    expect(tables.refresh()).toBe(pending);
    const current = await pending;
    expect(await tables.refresh()).toBe(current);
    writeFileSync(join(dir, "index.json"), JSON.stringify({ ...current.loaded.index, updatedAt: "2026-10-01T00:00:00Z" }));
    expect(await tables.refresh()).toBe(current);
  });

  it("quotes the indicative SNCF fee only on Interrail", async () => {
    const dir = writeApi();
    const args = { from: "barcelona", to: "paris", date: "2026-10-12" };
    const interrail = query(await new Timetables(dir, "interrail").refresh(), "journeys", args);
    expect(interrail).toMatchObject({ seat: "unknown", journeys: [{ legs: [{
      reservation: { min: 35, max: 35, class: 2, currency: "EUR", indicative: true },
    }] }] });
    const max = query(await new Timetables(dir, "max-jeune").refresh(), "journeys", { ...args, from: "lyon" });
    expect(max).toMatchObject({ seat: "free", journeys: [{ legs: [{ trainNo: "6620" }] }] });
    expect(max).not.toHaveProperty("journeys.0.legs.0.reservation");
  });

  it("starts with available operators and recovers a missing file at the same index version", async () => {
    const dir = writeApi();
    const file = join(dir, "renfe/interrail.json");
    const data = readFileSync(file, "utf8");
    writeFileSync(file, data.replace("03071", "03072"));
    const tables = new Timetables(dir, "interrail", ["sncf", "renfe", "nl"]);
    const partial = await tables.refresh();
    expect(partial.loaded.bundles.map((b) => b.operator)).toEqual(["sncf"]);
    expect(partial.loaded.unavailable).toEqual(["nl", "renfe"]);
    writeFileSync(file, data);
    const recovered = await tables.refresh();
    expect(recovered.loaded.unavailable).toEqual(["nl"]);
    expect(recovered.loaded.bundles).toHaveLength(2);
    const index = join(dir, "index.json");
    writeFileSync(index, JSON.stringify({ ...recovered.loaded.index, updatedAt: "2027-01-01T00:00:00Z",
      operators: recovered.loaded.index.operators.slice(0, 1) }));
    await expect(tables.refresh()).rejects.toThrow("retaining previous network");
    expect(tables.current).toBe(recovered);
  });

  it("retains the working network through a broken refresh and retries on recovery", async () => {
    const dir = writeApi();
    const tables = new Timetables(dir, "interrail", ["sncf", "renfe"]);
    const first = await tables.refresh();
    const file = join(dir, "renfe/interrail.json");
    const data = readFileSync(file, "utf8");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(data), pass: "max-jeune" }));
    await expect(tables.refresh()).rejects.toThrow("Invalid renfe timetable");
    expect(tables.current).toBe(first);
    writeFileSync(file, data);
    const index = join(dir, "index.json");
    writeFileSync(index, JSON.stringify({ ...first.loaded.index, updatedAt: "2026-10-12T12:00:00Z" }));
    expect((await tables.refresh()).loaded.index.updatedAt).toBe("2026-10-12T12:00:00Z");
    await expect(loadBundles(dir, { operators: ["unknown"] })).rejects.toThrow("No timetable");
  });

  it("reports malformed metadata and out-of-date legacy timetables without losing healthy operators", async () => {
    const dir = writeApi();
    const { index } = await loadBundles(dir);
    const sncf = index.operators.find((o) => o.id === "sncf")!;
    delete sncf.passes.find((p) => p.id === "interrail")!.sha256;
    sncf.dates = ["2026-10-13"];
    writeFileSync(join(dir, "index.json"), JSON.stringify(index));
    expect((await loadBundles(dir)).unavailable).toEqual(["sncf"]);
    writeFileSync(join(dir, "index.json"), JSON.stringify(index, (_, v) => v?.id === "sncf" ? { id: "sncf" } : v));
    expect((await loadBundles(dir)).unavailable).toEqual(["sncf"]);
    expect((await loadBundles(dir, { operators: ["renfe"] })).unavailable).toEqual([]);
  });

  it("reads a folder of v2 files, every operator or only some", async () => {
    const dir = writeApi();
    const all = await loadBundles(dir);
    expect(all.bundles.map((b) => b.operator).sort()).toEqual(["renfe", "sncf"]);
    expect(all.sources.get("renfe")).toBe("Renfe (CC BY 4.0)");
    expect((await loadBundles(dir, { operators: ["renfe"] })).bundles.map((b) => b.operator)).toEqual(["renfe"]);
  });
});

describe("search API", () => {
  let server: Server;
  let base = "";
  let state: State | null = null;

  beforeAll(async () => {
    const dir = writeApi();
    const loaded = await loadBundles(dir);
    state = { network: new Network(loaded.bundles), loaded };
    server = createServer((req, res) => handle(req, res, state, dir));
    await new Promise<void>((r) => server.listen(0, r));
    const addr = server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const get = async (path: string) => {
    const res = await fetch(base + path);
    return { status: res.status, cors: res.headers.get("access-control-allow-origin"), body: (await res.json()) as Record<string, unknown> };
  };

  it("streams the generated bundles and returns a JSON error for missing files", async () => {
    const index = await get("/v2/index.json");
    expect(index.body.version).toBe(2);
    const file = await get("/v2/sncf/interrail.json");
    expect(file.cors).toBe("*");
    expect(file.body.operator).toBe("sncf");
    expect((await get("/v2/sncf/stations.json")).status).toBe(200);
    expect((await get("/v2/nl/interrail.json")).status).toBe(404);
    expect((await get("/v2/sncf/other.json")).status).toBe(404);
    expect((await get("/v2/journeys?from=madrid&to=paris&date=2026-10-30")).status).toBe(422);
  });

  it("rejects overlapping endpoints instead of reporting no service", async () => {
    const result = await get("/v2/journeys?from=barcelona&to=barcelona-sants&date=2026-10-12");
    expect(result.status).toBe(400);
    expect(result.body.error).toMatch(/overlap/i);
  });

  it("returns HTTP 503 for city names while exact station IDs still work", async () => {
    const previous = state;
    state = { ...previous!, loadingCities: true };
    try {
      const cities = await get("/v2/journeys?from=Florence&to=paris&date=2026-10-12");
      expect(cities.status).toBe(503);
      expect(cities.body.error).toMatch(/loading/);
      expect((await get("/v2/places?q=Firenze")).status).toBe(503);
      const stations = await get("/v2/journeys?from=madrid-puerta-de-atocha&to=barcelona-sants&date=2026-10-12");
      expect(stations.status).toBe(200);
    } finally {
      state = previous;
    }
  });

  it("finds places by name", async () => {
    const { status, cors, body } = await get("/v2/places?q=barcelona");
    expect(status).toBe(200);
    expect(cors).toBe("*");
    expect(body.places).toEqual([
      {
        id: "barcelona-sants",
        name: "Barcelona-Sants",
        kind: "station",
        stations: [
          { operator: "renfe", name: "Barcelona-Sants" },
          { operator: "sncf", name: "BARCELONA SANTS" },
        ],
      },
    ]);
  });

  it("finds journeys with changes and credits the sources used", async () => {
    const { status, body } = await get("/v2/journeys?from=madrid&to=paris&date=2026-10-12");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      from: { name: "Madrid-Puerta de Atocha", kind: "station" },
      to: { id: "paris", name: "PARIS (intramuros)" },
      date: "2026-10-12",
      sources: ["Renfe (CC BY 4.0)", "SNCF (Licence Ouverte)"],
      timetables: "2026-10-11T12:00:00Z",
    });
    const journeys = body.journeys as { changes: number; departure: string; arrival: string }[];
    expect(journeys).toHaveLength(1);
    expect(journeys[0]).toMatchObject({ changes: 1, departure: "2026-10-12T07:45", arrival: "2026-10-12T17:20" });
  });

  it("lists the places reachable from one, fastest first", async () => {
    const { status, body } = await get("/v2/reachable?from=madrid&date=2026-10-12");
    expect(status).toBe(200);
    const places = body.places as { place: { name: string }; journey: { changes: number } }[];
    expect(places.map((r) => [r.place.name, r.journey.changes])).toEqual([
      ["Barcelona-Sants", 0],
      ["PARIS (intramuros)", 1],
    ]);
    expect(body.sources).toEqual(["Renfe (CC BY 4.0)", "SNCF (Licence Ouverte)"]);
  });

  it("says what is wrong with a request", async () => {
    for (const value of ["date=2026-02-29", "date=2026-10-12&time=24:00", "date=2026-10-12&time=13:22:00",
      "date=2026-10-12&maxTrains=0", "date=2026-10-12&results=1.5", "date=2026-10-12&results=11",
      "date=2026-10-12&from=paris"]) {
      expect((await get(`/v2/journeys?from=madrid&to=paris&${value}`)).status, value).toBe(400);
    }
    expect((await get("/v2/journeys?from=madrid&to=paris&date=2026-10-12&time=07:45&results=10")).status).toBe(200);
    expect((await get("/v2/reachable?from=madrid&date=2026-10-12&maxTrains=5")).status).toBe(400);
    expect((await get("/v2/journeys?from=madrid&to=paris&date=12/10/2026")).status).toBe(400);
    expect((await get("/v2/journeys?from=madrid&to=atlantis&date=2026-10-12")).status).toBe(404);
    expect((await get("/nowhere")).status).toBe(404);
    expect((await get("/health")).body).toEqual({ ok: true, timetables: "2026-10-11T12:00:00Z" });
  });

  it("serves the same journey and operator credits over stdio and HTTP", async () => {
    const client = new Client({ name: "workflow", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "src/mcp.ts"],
      env: { TRAIN_API: writeApi() },
    });
    try {
      await client.connect(transport);
      const tools = (await client.listTools()).tools;
      expect(tools.map((t) => t.name).sort()).toEqual(["train_compare_passes", "train_coverage", "train_journeys", "train_passes", "train_passes_for_destination", "train_places", "train_reachable"]);
      expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
      const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
      const coverage = await client.callTool({ name: "train_coverage" });
      expect(coverage.structuredContent).toMatchObject({ pass: "interrail" });
      expect(coverage.structuredContent).toEqual((await get("/v2/coverage")).body);
      expect((await call("train_places", { q: "Barcelona" })).structuredContent).toEqual((await get("/v2/places?q=Barcelona")).body);
      const args = { from: "madrid", date: "2026-10-12" };
      const http = await get("/v2/journeys?from=madrid&to=paris&date=2026-10-12");
      expect((await call("train_passes", { country: "DE" })).structuredContent).toEqual((await get("/v2/passes?country=DE")).body);
      expect((await call("train_passes_for_destination", { destination: "IT" })).structuredContent)
        .toEqual((await get("/v2/passes_for_destination?destination=IT")).body);
      expect((await call("train_compare_passes", { ids: ["interrail", "italia-in-tour"] })).structuredContent)
        .toEqual((await get("/v2/compare_passes?ids=interrail,italia-in-tour")).body);
      const result = await call("train_journeys", { ...args, to: "paris" });
      expect(result.structuredContent).toEqual(http.body);
      expect(result.structuredContent).toMatchObject({ seat: "unknown", journeys: [{ changes: 1 }] });
      const nearby = await call("train_reachable", { ...args, limit: 1 });
      expect(nearby.structuredContent).toEqual((await get("/v2/reachable?from=madrid&date=2026-10-12&limit=1")).body);
      expect(nearby.structuredContent).toMatchObject({ total: 2, places: [{ place: { name: "Barcelona-Sants" } }] });
      expect((await call("train_journeys", { ...args, to: "unknown" })).isError).toBe(true);
      expect((await call("train_reachable", { ...args, time: "99:00" })).isError).toBe(true);
    } finally {
      await client.close();
    }
  }, 15000);

  it("caps MCP reach at 20 by default and still reports the full total", async () => {
    const dir = writeApi();
    const many = buildOperatorBundles("sncf", "SNCF", Array.from({ length: 22 }, (_, i) =>
      trip("sncf", String(i), [["Origin", 400], [`Town${i}`, 500 + i]])), new Map());
    for (const f of [...many.files, buildIndexV2("2026-10-11T12:00:00Z", [many.entry])]) {
      writeFileSync(join(dir, f.path.slice(3)), JSON.stringify(f.body));
    }
    const client = new Client({ name: "workflow", version: "1" });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: ["--import", "tsx", "src/mcp.ts"], env: { TRAIN_API: dir },
      }));
      const result = await client.callTool({ name: "train_reachable", arguments: { from: "origin", date: "2026-10-12" } });
      expect(result.structuredContent).toMatchObject({ total: 22, places: expect.any(Array) });
      expect((result.structuredContent as { places: unknown[] }).places).toHaveLength(20);
    } finally {
      await client.close();
    }
  }, 15000);

  it("answers 503 until the timetables are loaded", async () => {
    const saved = state;
    state = null;
    expect((await get("/v2/places?q=a")).status).toBe(503);
    expect((await get("/health")).status).toBe(503);
    state = saved;
  });
});

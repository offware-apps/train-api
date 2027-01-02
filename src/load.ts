/**
 * Load trip bundles (v2) for the search, from a published API (a URL) or from a folder of
 * the same files on disk (`public/v2` after `npm run build:api`, or a download). Node only.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fingerprint, type ApiIndexV2 } from "./api";
import { validRuns, type Bundle } from "./bundle";
import { PASSES } from "./format";
import { CityDirectory, validCities } from "./directory";
import { foreignCountry } from "./operators/interrail-fees";
import { Network, type Place } from "./search";

/** The likely country of a station: its operator's own, or the one an SNCF stop abroad names. */
function countryOf(p: Place): string | undefined {
  const s = p.stations[0];
  if (s?.operator === "sncf") return foreignCountry(s.name) ?? "FR";
  return s?.operator === "renfe" ? "ES" : s?.operator.toUpperCase();
}

export const DEFAULT_API = "https://offware-apps.github.io/train-api/v2/";

async function getJson<T>(base: string, path: string, hash?: string): Promise<T> {
  let text: string;
  if (/^https?:\/\//.test(base)) {
    const url = new URL(path, base.endsWith("/") ? base : `${base}/`);
    const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    text = await res.text();
  } else {
    text = await readFile(join(base, path), "utf-8");
  }
  if (hash && fingerprint(text) !== hash) throw new Error(`Invalid ${path.split("/")[0]} timetable version`);
  return JSON.parse(text) as T;
}

export interface Loaded {
  index: ApiIndexV2;
  pass: string;
  bundles: Bundle[];
  unavailable: string[];
  /** Attribution per operator, for responses. */
  sources: Map<string, string>;
}

/** Load each available operator. A partial result lists the missing ones. */
export async function loadBundles(base = DEFAULT_API, {
  pass = "interrail", operators, previous, reuse = !!previous?.unavailable.length,
}: { pass?: string; operators?: string[]; previous?: Loaded; reuse?: boolean } = {}): Promise<Loaded> {
  const index = await getJson<ApiIndexV2>(base, "index.json");
  if (index?.version !== 2 || !Number.isFinite(Date.parse(index.updatedAt)) || !Array.isArray(index.operators)) {
    throw new Error("Invalid v2 timetable index");
  }
  if (!PASSES.some((id) => id === pass)) throw new Error("Unknown pass");
  const wanted = index.operators.filter(
    (o) => typeof o?.id === "string" && (!Array.isArray(o.passes) || o.passes.some((p) => !p?.id || p.id === pass))
      && (!operators?.length || operators.includes(o.id)),
  );
  if (!wanted.length) throw new Error("No timetable for the requested pass or operator");
  const unavailable = operators?.filter((id) => !wanted.some((o) => o.id === id)) ?? [];
  const results = await Promise.allSettled(wanted.map(async (op) => {
    if (!/^[a-z0-9-]+$/.test(op.id)) throw new Error("Invalid operator id");
    const entry = Array.isArray(op.passes) && op.passes.find((p) => p?.id === pass);
    if (!entry) throw new Error(`Invalid ${op.id} pass metadata`);
    if (reuse && previous?.pass === pass && entry.sha256) {
      const old = previous.index.operators.find((o) => o?.id === op.id)?.passes?.find((p) => p?.id === pass);
      const cached = previous.bundles.find((b) => b.operator === op.id);
      if (cached && old?.sha256 === entry.sha256 && cached.trips.length === entry.tripCount) return cached;
    }
    const b = await getJson<Bundle>(base, `${op.id}/${pass}.json`, entry.sha256);
    if (b?.v !== 2 || b.operator !== op.id || b.pass !== pass || !Array.isArray(b.stations)
        || !Array.isArray(b.families) || !Array.isArray(b.dates) || !Array.isArray(b.trips)
        || (!entry.sha256 && (!Array.isArray(op.dates) || b.dates.some((d) => !op.dates.includes(d))))
        || b.trips.length !== entry.tripCount || !validRuns(b)) {
      throw new Error(`Invalid ${op.id} timetable for ${pass}`);
    }
    return b;
  }));
  const bundles: Bundle[] = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") bundles.push(result.value);
    else {
      unavailable.push(wanted[i]!.id);
      console.error("[train-api] unavailable timetable:", result.reason);
    }
  });
  if (!bundles.length) throw new Error("No usable timetables");
  return {
    index, pass, bundles, unavailable,
    sources: new Map(wanted.map((o) => [o.id, o.source])),
  };
}

export interface State {
  network: Network;
  directory?: CityDirectory;
  loadingCities?: boolean;
  loaded: Loaded;
}

/** Concurrent callers share a refresh. The last working network stays readable throughout. */
export class Timetables {
  current: State | null = null;
  private pending?: Promise<State>;

  constructor(
    readonly base = process.env.TRAIN_API ?? DEFAULT_API,
    private readonly pass = process.env.PASS ?? "interrail",
    private readonly operators = process.env.OPERATORS?.split(",").map((s) => s.trim()).filter(Boolean),
  ) {}

  /** Bound the first workflow call while the shared download continues. */
  async readyWithin(ms: number, waitForCities = true): Promise<State | "loading" | null> {
    const usable = () => this.current && (!waitForCities || this.current.directory ||
      !this.pending || !this.needsCities(this.current)) ? this.current : null;
    const ready = usable();
    if (ready) return ready;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.refresh().catch(() => null),
        new Promise<State | "loading">((resolve) => { timer = setTimeout(() => resolve(usable() ?? "loading"), ms); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private needsCities({ loaded, directory }: State): boolean {
    const entry = loaded.index.cities;
    return loaded.pass === "interrail" && !!entry?.sha256 && entry.sha256 !== directory?.entry?.sha256;
  }

  /** Keep the last verified names during an outage and link them to the new network. */
  private async cities(loaded: Loaded, network: Network): Promise<CityDirectory | undefined> {
    const entry = loaded.index.cities;
    if (loaded.pass !== "interrail" || !entry?.sha256) return;
    let directory = this.current?.directory;
    if (directory?.entry?.sha256 !== entry.sha256) {
      const rows = await getJson(this.base, "cities.json", entry.sha256).catch((err) => {
        console.error("[train-api] city directory unavailable:", err);
        return null;
      });
      if (validCities(rows) && rows.length === entry.count) directory = new CityDirectory(rows, entry);
    }
    if (!directory) return;
    if (directory === this.current?.directory) {
      if (network === this.current.network) return directory;
      directory = new CityDirectory(directory.rows, directory.entry);
    }
    for (const p of network.places) directory.connect(p.city, p.name, p.lat, p.lon, countryOf(p), p.city !== p.id);
    return directory;
  }

  refresh(): Promise<State> {
    // Retrying for the directory alone must not download every bundle again.
    const partial = !!this.current && (this.current.loaded.unavailable.length > 0 || this.needsCities(this.current));
    this.pending ??= loadBundles(this.base, { pass: this.pass, operators: this.operators, previous: this.current?.loaded, reuse: partial })
      .then(async (loaded) => {
        const previous = this.current?.loaded;
        if (previous) {
          const delta = Date.parse(loaded.index.updatedAt) - Date.parse(previous.index.updatedAt);
          if (delta < 0) return this.current!;
          const lost = previous.bundles.find((b) => !loaded.bundles.some((n) => b.operator === n.operator));
          if (lost) throw new Error(`Invalid ${lost.operator} timetable, retaining previous network`);
          if (delta === 0) {
            if (loaded.bundles.length === previous.bundles.length && JSON.stringify(loaded.index) === JSON.stringify(previous.index)) {
              const directory = await this.cities(loaded, this.current!.network);
              if (directory !== this.current!.directory) this.current = { ...this.current!, directory };
              return this.current!;
            }
            // Keep the IDs of existing namesakes when a previously missing operator joins.
            const order = new Map(previous.bundles.map((b, i) => [b.operator, i]));
            loaded.bundles.sort((a, b) => (order.get(a.operator) ?? Infinity) - (order.get(b.operator) ?? Infinity));
          }
        }
        const network = new Network(loaded.bundles, { previous: this.current?.network });
        // On first boot, stations can answer while translated city names download.
        this.current ??= { network, loaded, loadingCities: this.needsCities({ network, loaded }) };
        const directory = await this.cities(loaded, network);
        this.current = { network, loaded, directory };
        return this.current;
      })
      .finally(() => { this.pending = undefined; });
    return this.pending;
  }

  start(): void {
    const hours = Number(process.env.RELOAD_HOURS ?? 6);
    if (!Number.isFinite(hours) || hours <= 0 || hours * 3600000 > 2147483647) throw new Error("Invalid RELOAD_HOURS");
    const reload = async () => {
      const state = await this.refresh().catch((err) => console.error("[train-api] timetable refresh failed:", err));
      const interval = hours * 3600000;
      const retry = !state || state.loaded.unavailable.length > 0 || this.needsCities(state);
      setTimeout(reload, retry ? Math.min(60000, interval) : interval).unref();
    };
    void reload();
  }
}

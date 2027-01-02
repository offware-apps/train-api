/**
 * Download every source to data/raw/ (git-ignored):
 *   data/raw/sncf-tgvmax.json    the SNCF feed
 *   data/raw/<operator>/*.txt    each GTFS operator's feed, unzipped
 * Retries with backoff and never overwrites a good file with an empty or malformed
 * response. A GTFS operator that can't be fetched is skipped (the build leaves it out);
 * the run fails only when nothing at all could be fetched.
 * Run: npm run fetch, or npm run fetch -- gb ch se for just those operators.
 */
import { execFileSync } from "node:child_process";
import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { dirname, join, resolve } from "node:path";
import { GTFS_OPERATORS } from "../src/operators";
import { NETWORK_RAIL_ENV, NETWORK_RAIL_URL } from "../src/operators/gb";
import { SNCF_FEED_URL } from "../src/operators/sncf";
import { SE_ARCHIVE, SE_KEY_ENV, swedishArchiveUrl } from "../src/operators/se";

const RAW = resolve("data/raw");
const TRIES = 3;

async function withRetries<T>(what: string, run: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let i = 1; i <= TRIES; i++) {
    try {
      return await run();
    } catch (err) {
      last = err;
      console.error(`[fetch] ${what}: attempt ${i}/${TRIES} failed: ${String(err)}`);
      if (i < TRIES) await new Promise((r) => setTimeout(r, 2_000 * i));
    }
  }
  throw last;
}

async function fetchSncf(): Promise<void> {
  const rows = await withRetries("sncf", async () => {
    const res = await fetch(SNCF_FEED_URL, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body: unknown = await res.json();
    if (!Array.isArray(body) || body.length === 0) throw new Error("expected a non-empty JSON array");
    return body;
  });
  const out = join(RAW, "sncf-tgvmax.json");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(rows), "utf-8");
  console.log(`[fetch] sncf: ${rows.length} records → ${out}`);
}

/** Files no reader uses; shapes.txt alone runs to gigabytes in some national feeds. */
const UNUSED = ["shapes.txt", "transfers.txt", "frequencies.txt", "pathways.txt", "levels.txt", "translations.txt"];

/** Stream `url` to `out`, retrying; `ok` checks the file's first bytes. Returns its size. */
async function download(
  id: string,
  url: string,
  out: string,
  ok: (head: Buffer) => boolean,
  headers?: Record<string, string>,
): Promise<number> {
  mkdirSync(dirname(out), { recursive: true });
  return withRetries(id, async () => {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(900_000) });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body as WebReadableStream), createWriteStream(out));
    const size = statSync(out).size;
    // Not an error page.
    if (size < 100 || !ok(firstBytes(out))) throw new Error("unexpected file type");
    return size;
  });
}

function firstBytes(path: string): Buffer {
  const head = Buffer.alloc(2);
  const fd = openSync(path, "r");
  readSync(fd, head, 0, 2, 0);
  closeSync(fd);
  return head;
}

const isZip = (h: Buffer): boolean => h[0] === 0x50 && h[1] === 0x4b;
const isGzip = (h: Buffer): boolean => h[0] === 0x1f && h[1] === 0x8b;

async function fetchGtfs(id: string, url: string, headers?: Record<string, string>): Promise<void> {
  const tmp = join(RAW, `${id}.zip`);
  const dir = join(RAW, id);
  const next = `${dir}.new`;
  // Streamed to disk: national feeds run to hundreds of MB. "PK": a zip archive.
  const bytes = await download(id, url, tmp, isZip, headers);
  rmSync(next, { recursive: true, force: true });
  execFileSync("unzip", ["-q", "-o", tmp, "-d", next, "-x", ...UNUSED], { stdio: ["ignore", "inherit", "ignore"] });
  rmSync(tmp, { force: true });
  if (!existsSync(join(next, "stop_times.txt"))) throw new Error(`${id}: the archive has no stop_times.txt`);
  rmSync(dir, { recursive: true, force: true });
  execFileSync("mv", [next, dir]);
  console.log(`[fetch] ${id}: ${(bytes / 1e6).toFixed(1)} MB → ${dir}`);
}

/** Great Britain: Network Rail's daily full SCHEDULE extract, behind a free account. */
async function fetchGb(user: string, password: string): Promise<void> {
  const auth = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
  // The answer redirects to a signed download URL; fetch drops the credentials on the way.
  const tmp = join(RAW, "gb-schedule.new");
  const bytes = await download("gb", NETWORK_RAIL_URL, tmp, (h) => isGzip(h) || h[0] === 0x7b, { Authorization: auth });
  // Gzipped as published, or already inflated if the host sent it with Content-Encoding.
  const gzipped = isGzip(firstBytes(tmp));
  const out = join(RAW, gzipped ? "gb-schedule.json.gz" : "gb-schedule.json");
  rmSync(join(RAW, "gb-schedule.json.gz"), { force: true });
  rmSync(join(RAW, "gb-schedule.json"), { force: true });
  execFileSync("mv", [tmp, out]);
  console.log(`[fetch] gb: ${(bytes / 1e6).toFixed(1)} MB → ${out}`);
}

async function fetchOperator({ op, url, headers }: typeof GTFS_OPERATORS[number]): Promise<void> {
  if (op.id === "gb") {
    const user = process.env[NETWORK_RAIL_ENV.user];
    const password = process.env[NETWORK_RAIL_ENV.password];
    if (user && password) {
      try {
        return await fetchGb(user, password);
      } catch {
        console.warn("[fetch] gb: SCHEDULE unavailable, trying GB Transit");
      }
    }
  }
  if (op.id === "se") {
    const key = process.env[SE_KEY_ENV];
    if (key) {
      try {
        return await fetchGtfs(op.id, url.replace("{key}", encodeURIComponent(key)), headers);
      } catch {
        console.warn("[fetch] se: direct feed unavailable, trying the public Sverige 2 archive");
      }
    }
    url = await withRetries("se catalogue", async () => {
      const response = await fetch(SE_ARCHIVE, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return swedishArchiveUrl(await response.text());
    });
  }
  await fetchGtfs(op.id, url, headers);
}

const requested = new Set(process.argv.slice(2));
let ok = 0;
const jobs: [string, () => Promise<void>][] = [
  ["sncf", fetchSncf],
  ...GTFS_OPERATORS.map((entry): [string, () => Promise<void>] => [entry.op.id, () => fetchOperator(entry)]),
];
for (const id of requested) if (!jobs.some(([name]) => name === id)) throw new Error(`Unknown operator: ${id}`);
for (const [id, job] of jobs) {
  if (requested.size && !requested.has(id)) continue;
  try {
    await job();
    ok++;
  } catch (err) {
    console.error(`[fetch] ${id}: skipped (${String(err)})`);
  }
}
if (!ok || ok < requested.size) process.exit(1);
if (requested.size) process.exit(0);

for (const [name, url, check] of [
  ["cities500.zip", "https://download.geonames.org/export/dump/cities500.zip", isZip],
  ["stations.csv", "https://raw.githubusercontent.com/trainline-eu/stations/master/stations.csv", (h: Buffer) => h.toString() === "id"],
] as const) {
  const file = join(RAW, name);
  try {
    await download(name, url, file + ".new", check);
    renameSync(file + ".new", file);
  } catch (err) {
    console.error(`[fetch] optional ${name} skipped: ${String(err)}`);
  }
}

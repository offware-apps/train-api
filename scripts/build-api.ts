/**
 * Build the static API into public/ from the sources on disk (see `npm run fetch`):
 *   data/raw/sncf-tgvmax.json, or the feed file given as the first argument
 *   data/raw/<operator>/       each GTFS operator, or `--gtfs <operator>=<dir>`
 *   data/raw/gb-schedule.json.gz  Network Rail's SCHEDULE extract, or `--gb <file>`
 * `--from YYYY-MM-DD` sets the first day of the GTFS window (default: today, UTC).
 * Sources that are missing are left out; the build fails only when none is there.
 * Run: npm run build:api [-- <feed.json>] [--gtfs renfe=<dir>] [--gb <file>] [--from <date>]
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cityFiles } from "../src/cities";
import { dirname, join, resolve } from "node:path";
import {
  buildIndex,
  buildIndexV2,
  buildOperatorApi,
  buildOperatorBundles,
  tripsFromTrains,
  type ApiFile,
  type ApiIndex,
  type ApiIndexV2,
} from "../src/api";
import type { Timetable } from "../src/format";
import { readGtfsTimetable } from "../src/gtfs";
import { GTFS_OPERATORS } from "../src/operators";
import { GB_SOURCE, readNetworkRailTimetable } from "../src/operators/gb";
import { mapSncfFeed } from "../src/operators/sncf";

const args = process.argv.slice(2);
const gtfsDirs = new Map<string, string>();
let feedArg: string | undefined;
let gbArg: string | undefined;
let from = new Date().toISOString().slice(0, 10);
for (let i = 0; i < args.length; i++) {
  const a = args[i] as string;
  if (a === "--gtfs") {
    const [id, dir] = (args[++i] ?? "").split("=");
    if (id && dir) gtfsDirs.set(id, resolve(dir));
  } else if (a === "--gb") gbArg = resolve(args[++i] ?? "");
  else if (a === "--from") from = args[++i] ?? from;
  else feedArg = a;
}
const outDir = resolve("public");
const entries: ApiIndex["operators"] = [];
const entriesV2: ApiIndexV2["operators"] = [];
const counts: string[] = [];
let fileCount = 0;
let bytes = 0;
rmSync(join(outDir, "v1"), { recursive: true, force: true });
rmSync(join(outDir, "v2"), { recursive: true, force: true });

/** Written as each operator is built, so the largest feeds never sit in memory together. */
function write(files: ApiFile[]): number {
  let size = 0;
  for (const f of files) {
    const p = join(outDir, f.path);
    mkdirSync(dirname(p), { recursive: true });
    const text = JSON.stringify(f.body);
    size += Buffer.byteLength(text);
    writeFileSync(p, text, "utf-8");
  }
  fileCount += files.length;
  bytes += size;
  return size;
}

function publish(id: string, source: string, { trains, trips, coords }: Timetable): void {
  const built = buildOperatorApi(id, source, trains);
  const size = write(built.files);
  entries.push(built.entry);
  const v2 = buildOperatorBundles(id, source, trips, coords);
  const sizeV2 = write(v2.files);
  entriesV2.push(v2.entry);
  console.log(
    `[build-api] ${id}: v1 ${built.files.length} files, ${(size / 1e6).toFixed(1)} MB; ` +
      `v2 ${(sizeV2 / 1e6).toFixed(1)} MB, ${v2.entry.locatedCount}/${v2.entry.stationCount} stations located`,
  );
}

const feedPath = resolve(feedArg ?? "data/raw/sncf-tgvmax.json");
if (existsSync(feedPath)) {
  const raw: unknown = JSON.parse(readFileSync(feedPath, "utf-8"));
  const trains = Array.isArray(raw) ? mapSncfFeed(raw) : [];
  if (trains.length > 0) {
    publish("sncf", "SNCF Open Data — tgvmax (Licence Ouverte)", { trains, trips: tripsFromTrains(trains), coords: new Map() });
  }
  else console.error(`[build-api] ${feedPath} has no usable trains; SNCF left out.`);
} else console.error(`[build-api] no SNCF feed at ${feedPath}; SNCF left out.`);

// Honour an explicit British feed. Otherwise use the most recent successful download.
const gbPath = gbArg ?? ["gb-schedule.json.gz", "gb-schedule.json"].map((p) => resolve("data/raw", p)).find((p) => existsSync(p));
const gbDir = gtfsDirs.get("gb") ?? resolve("data/raw/gb");
const useSchedule = gbArg || (gbPath && !gtfsDirs.has("gb") &&
  (!existsSync(join(gbDir, "stop_times.txt")) || statSync(gbPath).mtimeMs >= statSync(gbDir).mtimeMs));
for (const { op } of GTFS_OPERATORS) {
  if (op.id === "gb" && useSchedule) continue;
  const dir = gtfsDirs.get(op.id) ?? resolve("data/raw", op.id);
  if (!existsSync(join(dir, "stop_times.txt"))) {
    if (gtfsDirs.size === 0 || gtfsDirs.has(op.id)) console.error(`[build-api] no ${op.id} feed at ${dir}; left out.`);
    continue;
  }
  const timetable = await readGtfsTimetable(dir, op, from);
  if (timetable.trains.length === 0) {
    console.error(`[build-api] ${op.id}: no trains from ${from}; left out.`);
    continue;
  }
  publish(op.id, op.source, timetable);
}

if (gbPath && useSchedule) {
  const timetable = await readNetworkRailTimetable(gbPath, from);
  if (timetable.trains.length > 0) publish("gb", GB_SOURCE, timetable);
  else console.error(`[build-api] gb: no trains from ${from}; left out.`);
}

if (entries.length === 0) {
  console.error("[build-api] no source to publish.");
  process.exit(1);
}
const updatedAt = new Date().toISOString();
const cities = cityFiles(resolve("data/raw"));
if (cities) write([cities.file]);
write([buildIndex(updatedAt, entries), buildIndexV2(updatedAt, entriesV2, cities?.entry)]);
console.log(`[build-api] ${fileCount} files, ${(bytes / 1e6).toFixed(1)} MB in ${outDir}`);
for (const e of entries) {
  for (const p of e.passes) counts.push(`${e.id}/${p.id}: ${p.trainCount} trains, ${e.stationCount} stations`);
}
for (const c of counts) console.log(`[build-api]   ${c}`);

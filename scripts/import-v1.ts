// Add a missing operator to a local v2 build from its published Interrail stop pairs.
import { readFile, mkdir, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { fingerprint, type ApiIndex, type ApiIndexV2 } from "../src/api";
import { isCompact } from "../src/compact";
import { validRuns, type Bundle } from "../src/bundle";

const ids = [...new Set(process.argv.slice(2))];
if (!ids.length || ids.some((id) => !/^[a-z0-9-]+$/.test(id))) throw new Error("Pass operator IDs, e.g. renfe ie");
const root = "public/v2";
const previous = await readFile(join(root, "index.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
  return null;
});
async function download(path: string) {
  const response = await fetch(`https://offware-apps.github.io/train-api/v1/${path}`, {
    signal: AbortSignal.timeout(120000), headers: { "Cache-Control": "no-cache" },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${path}`);
  return response.json();
}
function minutes(value: string) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error("Invalid stop time");
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}
const source = await download("index.json") as ApiIndex;
const index: ApiIndexV2 = previous ? JSON.parse(previous) : { version: 2, updatedAt: source.updatedAt, operators: [] };
if (index.version !== 2 || !Number.isFinite(Date.parse(source.updatedAt))) throw new Error("Invalid snapshot index");
for (const id of ids) {
  if (index.operators.some((op) => op.id === id)) throw new Error(`${id} already present`);
  const op = source.operators.find((o) => o.id === id);
  const pass = op?.passes.find((p) => p.id === "interrail");
  if (!op || !pass || pass.seatKnown) throw new Error(`No Interrail timetable for ${id}`);
  const file = await download(`${id}/interrail/all.json`);
  if (!isCompact(file) || file.dates.some((d) => !op.dates.includes(d))) throw new Error(`Invalid snapshot for ${id}`);
  const bundle: Bundle = {
    v: 2, operator: id, pass: "interrail", dates: file.dates,
    stations: file.stations.map((name) => [name, null, null]),
    families: file.axes,
    trips: file.trains.map(([a, b, departure, arrival, no, family, mask, days]) => {
      const dep = minutes(departure);
      if (days !== undefined && !Number.isInteger(days)) throw new Error("Invalid arrival day");
      const arr = minutes(arrival) + (days ?? Number(arrival < departure)) * 1440;
      return [no, family, mask, [a, b], [dep, dep, arr, arr]];
    }),
  };
  if (!validRuns(bundle)) throw new Error(`Invalid trips for ${id}`);
  // trainCount includes duplicate stop pairs which the compact snapshot coalesces.
  if (pass.sha256 ? fingerprint(JSON.stringify(file)) !== pass.sha256 : JSON.stringify(op.dates) !== JSON.stringify(file.dates)) {
    throw new Error(`Snapshot version mismatch for ${id}`);
  }
  const body = JSON.stringify(bundle);
  const dir = join(root, id);
  await mkdir(dir, { recursive: true });
  const stations = JSON.stringify([...bundle.stations].sort((a, b) => a[0].localeCompare(b[0])));
  await writeFile(join(dir, "stations.json"), stations);
  await writeFile(join(dir, "interrail.json"), body);
  const { name, seatKnown, bookingUrl, note } = pass;
  index.operators.push({
    id, source: `${op.source} (v1, ${source.updatedAt})`, dates: file.dates,
    stationCount: file.stations.length, locatedCount: 0,
    stationsSha256: fingerprint(stations),
    passes: [{ id: pass.id, name, seatKnown, bookingUrl, note,
      tripCount: bundle.trips.length, bytes: Buffer.byteLength(body), sha256: fingerprint(body) }],
  });
  console.log(`${id}: ${bundle.trips.length} stop pairs from ${source.updatedAt}`);
}
// A repeated import can have the same source date on a newer local build.
const oldest = index.dataAsOf ?? index.updatedAt;
index.dataAsOf = Date.parse(source.updatedAt) < Date.parse(oldest) ? source.updatedAt : oldest;
index.updatedAt = new Date().toISOString();
await writeFile(join(root, "index.json.new"), JSON.stringify(index));
await rename(join(root, "index.json.new"), join(root, "index.json"));

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { fingerprint } from "../src/api";

function runImport(arrival = "07:00", stale = false) {
  const cwd = mkdtempSync(join(tmpdir(), "import-v1-"));
  const dates = ["2027-01-01"];
  const snapshot = {
    v: 1, dates, stations: ["Alpha", "Bravo"], axes: ["NJ"],
    trains: [
      [0, 1, "22:00", arrival, "Night", 0, "1"],
      [0, 1, "08:00", "12:00", "Long", 0, "1", 1],
    ],
  };
  const sha256 = fingerprint(JSON.stringify(stale ? {} : snapshot));
  const pass = { id: "interrail", seatKnown: false, sha256 };
  const index = { updatedAt: "2027-01-01T00:00:00Z", operators: [{ id: "de", dates, passes: [pass] }] };
  const fixture = join(cwd, "source.mjs");
  writeFileSync(fixture, `globalThis.fetch = async url => Response.json(
    url.endsWith("/index.json") ? ${JSON.stringify(index)} : ${JSON.stringify(snapshot)}
  );`);
  const proc = spawnSync(process.execPath, [
    "--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
    "--import", pathToFileURL(fixture).href,
    resolve("scripts/import-v1.ts"), "de",
  ], { cwd, encoding: "utf8" });
  return { proc, root: join(cwd, "public/v2") };
}

it("imports overnight stop pairs with inferred and explicit arrival days", () => {
  const { proc, root } = runImport();
  expect(proc.status, proc.stderr).toBe(0);
  const data = readFileSync(join(root, "de/interrail.json"), "utf8");
  expect(JSON.parse(data).trips.map((row: unknown[]) => row[4])).toEqual([
    [1320, 1320, 1860, 1860], [480, 480, 2160, 2160],
  ]);
  const index = JSON.parse(readFileSync(join(root, "index.json"), "utf8"));
  expect(index.operators[0].passes[0].sha256).toBe(fingerprint(data));
}, 30000);

it.each([["24:61", false, "Invalid stop time"], ["07:00", true, "Snapshot version mismatch"]] as const)(
  "rejects %s with stale digest %s before publishing the index", (time, stale, error) => {
    const { proc, root } = runImport(time, stale);
    expect(proc.status).not.toBe(0);
    expect(proc.stderr).toContain(error);
    expect(existsSync(join(root, "index.json"))).toBe(false);
  }, 30000,
);

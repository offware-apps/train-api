import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fingerprint } from "./api";
import { parseCsvLine } from "./gtfs";
import { cityKey, type CityRow } from "./directory";

const EUROPE = new Set("AD AL AM AT AX AZ BA BE BG BY CH CY CZ DE DK EE ES FI FO FR GB GE GG GI GR HR HU IE IM IS IT JE LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS RU SE SI SJ SK SM TR UA VA XK".split(" "));

/** Prefer populous towns for shared names. Keep station names and translated names searchable. */
export function buildCities(geonames: string, trainline: string): CityRow[] {
  const rows: { row: CityRow; rank: number }[] = [];
  function add(id: string, name: string, country: string, lat: string, lon: string, rank: number, aliases: string[]) {
    if (!EUROPE.has(country) || !name || !lat || !lon || !Number.isFinite(+lat) || !Number.isFinite(+lon)) return;
    if ((country === "RU" && +lon > 60) || +lat < 27 || +lat > 83) return;
    const seen = new Set([cityKey(name)]);
    const extra = aliases.filter(a => {
      if (!a || a.length > 80) return false;
      const key = cityKey(a);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    rows.push({ row: [id, name, country, +lat, +lon, ...extra], rank });
  }
  for (const line of geonames.split(/\r?\n/)) {
    const c = line.split("\t");
    if (c[6] !== "P" || !EUROPE.has(c[8] ?? "")) continue;
    add("gn-" + c[0], c[1]!, c[8]!, c[4]!, c[5]!, Number(c[14]) || 0, [c[2]!]);
  }
  const [head, ...lines] = trainline.split(/\r?\n/);
  const keys = parseCsvLine(head ?? "", ";");
  for (const line of lines) {
    const fields = parseCsvLine(line, ";");
    const get = (k: string) => fields[keys.indexOf(k)] ?? "";
    if (!get("uic") && get("is_city") !== "t" && get("is_main_station") !== "t") continue;
    // Swedish trains name Danish stations in Swedish, including Köpenhamn H.
    const languages = ["en", "fr", "de", "es", "it"];
    if (get("country") === "DK") languages.push("sv");
    add("tl-" + get("id"), get("name"), get("country"), get("latitude"), get("longitude"),
      get("is_city") === "t" ? 1 : -1, languages.map(lang => get("info:" + lang)));
  }
  const distinct = new Map<string, CityRow>();
  for (const { row } of rows.sort((a, b) => b.rank - a.rank)) {
    const key = cityKey(row[1]) + " " + row[2];
    // A local name and an exonym can come from different sources, e.g. Roma and Rome.
    const names = [row[1], ...(row.slice(5) as string[])];
    const old = names.map(name => distinct.get(cityKey(name) + " " + row[2]))
      .find(r => r && Math.hypot(r[3] - row[3], r[4] - row[4]) < 0.15);
    if (!old) distinct.set(distinct.has(key) ? row[0] : key, row);
    else for (const alias of names) if (!old.includes(alias)) old.push(alias);
  }
  return [...distinct.values()];
}

export function cityFiles(raw: string) {
  const zip = join(raw, "cities500.zip");
  const csv = join(raw, "stations.csv");
  const sources = [];
  let geonames = "";
  if (existsSync(zip)) {
    // The directory is optional: a broken archive leaves it out, never the timetables.
    try {
      geonames = execFileSync("unzip", ["-p", zip, "cities500.txt"], { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
      sources.push("GeoNames cities500, CC BY 4.0, https://www.geonames.org/");
    } catch (err) {
      console.error(`[build-api] ${zip} left out: ${String(err)}`);
    }
  }
  if (existsSync(csv)) sources.push("Trainline stations, ODbL, https://github.com/trainline-eu/stations");
  const body = buildCities(geonames, existsSync(csv) ? readFileSync(csv, "utf8") : "");
  if (!body.length) return;
  return { file: { path: "v2/cities.json", body }, entry: { count: body.length, sources, sha256: fingerprint(JSON.stringify(body)) } };
}

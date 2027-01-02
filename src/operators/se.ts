import type { GtfsOperator } from "../gtfs";

/**
 * Sweden's national timetable, every operator and mode (GTFS Sverige 2, CC0, Samtrafiken
 * via Trafiklab). Mobility Database archives the same CC0 dataset.
 */
export const SE_GTFS_URL = "https://api.resrobot.se/gtfs/sweden.zip?key={key}";
export const SE_ARCHIVE = "https://mobilitydatabase.org/feeds/gtfs/mdb-2661";

/** Read the dated Sverige 2 download links and ignore other datasets and hosts. */
export function swedishArchiveUrl(page: string): string {
  const links = page.matchAll(/https:\/\/files\.mobilitydatabase\.org\/mdb-2661\/mdb-2661-(\d{12})\/mdb-2661-\1\.zip/g);
  const latest = [...links].map(m => m[0]).sort().at(-1);
  if (!latest) throw new Error("No GTFS Sverige 2 download in the Mobility Database catalogue");
  return latest;
}
export const SE_KEY_ENV = "TRAFIKLAB_KEY";
export const SE_HEADERS = { "Accept-Encoding": "gzip" };

/** Participating rail operators as named in GTFS Sverige 2. */
const PARTICIPATING = new Set([
  "SJ", "SJ AB", "SJ Nord", "Snälltåget", "Vy Norge", "Vy Tåg", "Arlanda Express", "Inlandsbanan",
  "Norrtåg", "Tågåkeriet i Bergslagen", "Värmlandstrafik", "Krösatåg", "Krösatågen Syd", "Krösatågen Öst",
  "Västtrafik", "Öresundståg", "Mälartåg", "Skånetrafiken", "Tåg i Bergslagen",
]);

/** GTFS extended route types → family. */
const FAMILIES: Record<string, string> = {
  "101": "Snabbtåg",
  "102": "Fjärrtåg",
  "105": "Nattåg",
  "103": "Regionaltåg",
  "106": "Regionaltåg",
};

export const SE: GtfsOperator = {
  id: "se",
  source: "Samtrafiken via Trafiklab — GTFS Sverige 2 (CC0)",
  route: (r, agency) => {
    if (!PARTICIPATING.has(agency.trim())) return null;
    // Commuter trains (pendeltåg, 109) and every non-rail mode are left out.
    return FAMILIES[r.route_type ?? ""] ?? null;
  },
  // Sverige 2 lists SJ night trains as ordinary long-distance trains.
  tripFamily: (family, stops) =>
    family === "Fjärrtåg" && (stops[0]?.dep ?? 1440) < 1440 && (stops.at(-1)?.arr ?? 0) > 1680 ? "Nattåg" : family,
  // Regional trains only count between the stations the long-distance trains serve.
  narrow: (f) => f === "Regionaltåg",
  passes: () => ({ interrail: { bookable: true, seat: "unknown" } }),
};

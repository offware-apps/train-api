import { isTownTerminal, normalize } from "./search";
import type { ApiIndexV2 } from "./api";

/** An entry in the optional city directory. Only timetable stations can take a passenger. */
export type CityRow = [id: string, name: string, country: string, lat: number, lon: number, ...aliases: string[]];

export function cityKey(name: string): string {
  return name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/ß/g, "ss")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function validCities(rows: unknown): rows is CityRow[] {
  return Array.isArray(rows) && rows.length > 0 && rows.every(r =>
    Array.isArray(r) && /^(gn|tl)-\d+$/.test(r[0]) && typeof r[1] === "string" &&
    /^[A-Z]{2}$/.test(r[2]) && Number.isFinite(r[3]) && Number.isFinite(r[4]) &&
    r.slice(5).every(a => typeof a === "string"));
}

export function cityLabel(r: CityRow): string {
  return r[1] + " (" + r[2] + ")";
}

const stationQualifiers = new Set([
  "intramuros", "matabiau", "st jean", "st charles", "saint roch", "saint laud",
  "chantiers", "chateaucreux", "benedictins", "ville", "ville bourbon", "centre",
  "tgv", "gare", "gare sncf", "heuston", "pearse", "kent", "hbf", "central",
  "centrale", "sants", "stasjon",
  "viotte", "franche comte tgv", "loche tgv", "tgv auvergne rhone alpes", "sud de france",
  "santa justa", "guixar", "urzaiz", "estacio del nord", "joaquin sorolla", "cabanyal",
  "campanha", "campanha o porto campana", "alacant terminal", "iruna", "connolly",
  "station", "stn", "casement station", "europort", "strand", "rive droite", "frethun",
  "sud de france tgv", "turistico", "intermod abando indalecio prieto", "la concordia",
  "chamartin clara campoamor", "atocha cercanias", "puerta de atocha almudena grandes",
  "fonthill", "and naas", "julio anguita", "pirineus", "del carmen", "rosa manzano",
  "los llanos", "alta velocidad", "daniel castelao", "bahia sur",
]);

export class CityDirectory {
  private exact = new Map<string, CityRow>();
  private prefixes = new Map<string, [string, CityRow][]>();

  /** Per city: what it resolves to, and how far that is from a whole-town match (0). */
  private links = new Map<string, { id: string; rank: number }>();

  /** Every city of a name, the most populous first. */
  private named = new Map<string, CityRow[]>();

  /**
   * Only associate a named station in the same town. Never route to a nearby unrelated town.
   * `country` picks between namesakes when the station has no position. `town` says the ID
   * is a whole town's. A town beats a station, then the name closest to the city's wins.
   */
  connect(id: string, name: string, lat: number | null, lon: number | null, country?: string, town = false): void {
    const located = lat != null && lon != null && Number.isFinite(lat) && Number.isFinite(lon);
    const parts = cityKey(name).split(" ");
    // Renfe also serves Campanhã in Portugal. Spain has a different town named Porto.
    if (country === "ES" && /^porto campanha\b/.test(parts.join(" "))) country = "PT";
    for (let n = parts.length; n > 0; n--) {
      const rows = this.named.get(parts.slice(0, n).join(" ")) ?? [];
      const row = located
        ? rows.find((r) => Math.hypot(r[3] - lat, r[4] - lon) <= 0.15)
        : rows.find((r) => r[2] === country) ?? rows.find((r) => {
          // The Irish network reaches Northern Ireland, Renfe also serves Portugal and France.
          if (country === "IE") return r[2] === "GB" && r[3] >= 54 && r[3] <= 55.4 && r[4] <= -5.4;
          if (country === "ES") return r[2] === "PT" || (r[2] === "FR" && r[3] <= 46 && r[4] <= 5.5);
          return true;
        });
      if (!row) continue;
      // SNCF and imported station pairs can lack coordinates. Require the complete
      // city name, with at most a recognised station qualifier in that case.
      const suffix = parts.slice(n).join(" ");
      if (!located && suffix && !stationQualifiers.has(suffix) && !(n === 1 && isTownTerminal(name))) {
        const bracket = name.lastIndexOf("(");
        if (bracket < 1 || !name.endsWith(")") || cityKey(name.slice(0, bracket)) !== parts.slice(0, n).join(" ")) continue;
      }
      const rank = town ? 0 : 1 + normalize(suffix).length;
      const old = this.links.get(row[0]);
      if (!old || rank < old.rank) this.links.set(row[0], { id, rank });
    }
  }

  served(row: CityRow): string | undefined {
    return this.links.get(row[0])?.id;
  }

  constructor(readonly rows: CityRow[], readonly entry?: ApiIndexV2["cities"]) {
    for (const row of rows) {
      this.exact.set(row[0], row);
      for (const name of [row[1], ...row.slice(5) as string[]]) {
        const key = cityKey(name);
        if (!key) continue;
        if (!this.exact.has(key)) this.exact.set(key, row);
        const namesakes = this.named.get(key);
        if (namesakes) namesakes.push(row);
        else this.named.set(key, [row]);
        const country = key + " " + row[2].toLowerCase();
        if (!this.exact.has(country)) this.exact.set(country, row);
        const first = key[0]!;
        const list = this.prefixes.get(first) ?? [];
        list.push([key, row]);
        this.prefixes.set(first, list);
      }
    }
  }

  get(text: string): CityRow | undefined {
    return this.exact.get(text) ?? this.exact.get(cityKey(text));
  }

  search(text: string, limit: number): CityRow[] {
    const key = cityKey(text);
    if (!key || limit <= 0) return [];
    const rows = new Set<CityRow>();
    const hit = this.get(text);
    if (hit) rows.add(hit);
    for (const [name, row] of this.prefixes.get(key[0]!) ?? []) {
      if (rows.size >= limit) break;
      if (name.startsWith(key)) rows.add(row);
    }
    return [...rows];
  }
}

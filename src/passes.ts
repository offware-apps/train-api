import { z } from "zod";
import catalogue from "./catalogue.json";
import { QueryError } from "./queries";
import type { State } from "./load";

const country = z.string().regex(/^[A-Za-z]{2}$/).describe("ISO 3166-1 alpha-2 country code");
const kind = z.enum(["pass", "subscription", "discount"]).optional();

export const passInputs = {
  passes: z.strictObject({ country: country.optional(), kind }),
  passes_for_destination: z.strictObject({
    destination: z.string().trim().min(1).max(180).describe("City directory ID, city name or two-letter country code"),
    country: country.optional(),
    kind,
  }),
  compare_passes: z.strictObject({
    ids: z.array(z.string().min(1).max(80)).min(2).max(3),
    country: country.optional(),
  }),
};
export type PassMethod = keyof typeof passInputs;

// GeoNames GB-NIR uses the Ireland rail pass. The destination stays in GB.
function matchesDestination(pass: { id: string; countries: string[] }, country: string, city?: string) {
  if (country === "GB" && city && catalogue.northernIreland.includes(city)) {
    if (pass.id === "interrail-ireland") return true;
    if (pass.id === "interrail-great-britain" || pass.id === "britrail") return false;
  }
  return pass.countries.includes(country);
}

export function passQuery(state: State | null, name: PassMethod, raw: unknown) {
  const args = passInputs[name].parse(raw);
  let code = args.country?.toUpperCase();
  let city: string | undefined;
  if ("destination" in args && typeof args.destination === "string") {
    const value = args.destination;
    if (/^[A-Za-z]{2}$/.test(value)) {
      if (code && code !== value.toUpperCase()) throw new QueryError(400, "Conflicting countries");
      code = value.toUpperCase();
    } else {
      if (!state?.directory) throw new QueryError(503, "City directory unavailable. Use a two-letter country code.");
      let row = state.directory.get(value);
      // A bare name gives its most populous city: look for its namesake in the country asked for.
      if (code && row?.[2] !== code) row = state.directory.get(value + " " + code);
      if (!row || (code && code !== row[2])) throw new QueryError(404, "No matching city. Try its directory ID.");
      city = row[0];
      code = row[2];
    }
  }
  const { version, checked, passes } = catalogue;
  const result = { version, checked, country: code, city, coverage: "Country matches only. Check route, date, eligibility and reservation fees with the operator." };
  if ("ids" in args) {
    if (new Set(args.ids).size !== args.ids.length) throw new QueryError(400, "Choose distinct passes");
    return { ...result, passes: args.ids.map((id) => {
      const pass = passes.find((p) => p.id === id);
      if (!pass) throw new QueryError(404, "Unknown pass: " + id);
      return { ...pass, matchesCountry: code ? pass.countries.includes(code) : undefined };
    }) };
  }
  const cityId = city?.startsWith("gn-") ? city.slice(3) : undefined;
  const matches = passes.filter((p) => (!code || matchesDestination(p, code, cityId)) && (!args.kind || p.kind === args.kind));
  if (code) matches.sort((a, b) => a.countries.length - b.countries.length);
  return { ...result, passes: matches };
}

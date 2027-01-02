import { expect, it } from "vitest";
import { passQuery } from "../src/passes";
import { CityDirectory } from "../src/directory";
import type { State } from "../src/load";

it("accepts the place label and matching country together, rejecting contradictions", () => {
  const state = { directory: new CityDirectory([
    ["gn-3176959", "Florence", "IT", 43.8, 11.2, "Firenze"],
    ["gn-4692883", "Florence", "FR", 45, 1],
  ]) } as State;
  const ask = (destination: string, country: string) =>
    passQuery(state, "passes_for_destination", { destination, country }).country;
  expect(ask("Florence (IT)", "IT")).toBe("IT");
  expect(ask("Florence", "FR")).toBe("FR");
  expect(() => ask("Florence (IT)", "DE")).toThrow();
});

it("supports discovery and comparisons without timetables", () => {
  const all = passQuery(null, "passes", {}).passes;
  expect(new Set(all.map(p => p.id)).size).toBe(all.length);
  for (const p of all) {
    expect(p.source).toMatch(/^https:\/\//);
    expect(p.countries.length).toBeGreaterThan(0);
    expect(p.terms).toBeTruthy();
    if (p.eur) expect(p.period).toBeTruthy();
  }
  expect(passQuery(null, "passes_for_destination", { destination: "it" }).passes[0]?.id).toBe("italia-in-tour");
  expect(passQuery(null, "passes", { country: "de", kind: "discount" }).passes.map(p => p.id)).toEqual(["bahncard-25"]);
  expect(passQuery(null, "compare_passes", { country: "DE", ids: ["interrail", "italia-in-tour"] }).passes)
    .toMatchObject([{ matchesCountry: true }, { matchesCountry: false }]);
  expect(() => passQuery(null, "compare_passes", { ids: ["interrail", "interrail"] })).toThrow();
  expect(() => passQuery(null, "passes", { country: "Italy" })).toThrow();
});

it("selects Ireland passes for Northern Ireland without changing the country", () => {
  const state = { directory: new CityDirectory([["gn-2655984", "Belfast", "GB", 54.6, -5.93]]) } as State;
  const result = passQuery(state, "passes_for_destination", { destination: "Belfast", country: "GB" });
  expect(result.country).toBe("GB");
  const ids = result.passes.map(p => p.id);
  expect(ids).toContain("interrail-ireland");
  expect(ids).not.toContain("britrail");
  expect(ids).not.toContain("interrail-great-britain");
});

it("resolves cities without train service and rejects mismatched country IDs", () => {
  const state = { directory: new CityDirectory([["gn-3176959", "Florence", "IT", 43.8, 11.2, "Firenze"]]) } as State;
  expect(passQuery(state, "passes_for_destination", { destination: "Firenze", country: "IT" }).country).toBe("IT");
  expect(() => passQuery(state, "passes_for_destination", { destination: "gn-3176959", country: "FR" })).toThrow();
});

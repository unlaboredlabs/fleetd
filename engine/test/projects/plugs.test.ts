// What the projects area's plugs answer until private code fills them (src/plugs.ts): what suits a self-hosted team,
// which has no computer of fleetd's. An unfilled copy of the file, as other areas fill the one every test shares.
import { expect, test } from "bun:test";
import type { Caller, Service, Tx } from "../../src/area.ts";
import type * as Plugs from "../../src/plugs/machines.ts";

const file = "../../src/plugs/machines.ts?unfilled-projects";
const plugs = (await import(file)) as typeof Plugs;
/** No plug's usual answer asks the database, or the service. */
const never = new Proxy(() => {}, {
  get: () => {
    throw new Error("asked");
  },
  apply: () => {
    throw new Error("a query");
  },
});
const [tx, service] = [never as unknown as Tx, never as unknown as Service];

test("with no private code, nothing is kept for fleetd's computers and no repo is refused for them", async () => {
  expect(plugs.saveConnectionKey.filled()).toBe(false);
  expect(await plugs.computerCantFetch(service, "team", "ada/shop")).toBeUndefined();
  expect(await plugs.orderVarHere(tx, "shop", "W1", "TOKEN", "f")).toBe(false);
  expect(await plugs.dropLegacyProfile(service, "team", "shop")).toBeUndefined();
  expect(await plugs.saveConnectionKey(service, "team", tx, "c1", { sealed: "x" })).toBeUndefined();
  expect(await plugs.trialKey(service, "team", { id: "c1" })).toBeUndefined();
  expect(await plugs.saveToolVariable(service, "team", tx, "claude", "NAME", { sealed: "x" })).toBeUndefined();
  expect(await plugs.forgetToolVariables(tx, "claude", ["NAME"])).toBeUndefined();
  expect(await plugs.testConnection({ service, team: "team" }, { address: "https://models.example.com" })).toHaveProperty("failure.at", "address");
});

test("with no private code, every bot is a person's own, none made by a check of the service", () => {
  expect(plugs.onlyChecks({ kind: "agent", name: "anyone" } as unknown as Caller)).toBe(false);
});

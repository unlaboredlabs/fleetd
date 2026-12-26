// What the machines area's plugs answer until private code fills them (src/plugs/machines.ts): what suits a self-hosted team,
// which has no computer of fleetd's. An unfilled copy of the file, as other areas fill the one every test shares.
import { expect, test } from "bun:test";
import { systemClock } from "fleetd/shared/clock";
import type { Tx } from "../../src/area.ts";
import type * as Plugs from "../../src/plugs/machines.ts";

const file = "../../src/plugs/machines.ts?unfilled-machines";
const plugs = (await import(file)) as typeof Plugs;
/** No plug's usual answer asks the database. */
const tx = (() => {
  throw new Error("a query");
}) as unknown as Tx;

test("with no private code, a machine removed has no other tables and a moved bot keeps its folder", async () => {
  expect(plugs.machineTables.filled()).toBe(false);
  expect(plugs.machineTables()).toEqual({ machineGone: [], botMoved: [], botGone: [] });
  expect(await plugs.botFolder(tx, "shop", "/home/ada/shop")).toBe("/home/ada/shop");
  expect(await plugs.machineGone(tx, systemClock, "devbox")).toBeUndefined();
});

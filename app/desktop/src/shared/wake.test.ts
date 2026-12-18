import { expect, it } from "vitest";
import { heldWords, needsModel } from "./wake";

it("recovers Connect from provider state when a reload lost the send reason and billing also blocks the bot", () => {
  const blocked = "This workspace has no plan or credits";
  expect(needsModel(heldWords({ blocked, companies: [{ connected: false }] }))).toBe(true);
  expect(needsModel(heldWords({ blocked, companies: [{ connected: false }, { connected: true }] }))).toBe(false);
  expect(needsModel(heldWords({ blocked, companies: [] }))).toBe(false);
});

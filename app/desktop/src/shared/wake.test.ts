import { expect, it } from "vitest";
import { checkModelHold, heldWords, needsModel } from "./wake";

it("recovers Connect from provider state when a reload lost the send reason and billing also blocks the bot", () => {
  const blocked = "This workspace has no plan or credits";
  const companies = checkModelHold("billing") ? [{ connected: false }] : undefined;
  expect(needsModel(heldWords({ blocked, companies }))).toBe(true);
  expect(needsModel(heldWords({ blocked, companies: [{ connected: false }, { connected: true }] }))).toBe(false);
  expect(needsModel(heldWords({ blocked, companies: [] }))).toBe(false);
});

it("a message held as no model is switched on says so with where to, whichever way it is read", () => {
  const said = "No model is switched on. Switch one on in Settings › AI & models on desktop or web.";
  expect(heldWords({ blocked: said })).toBe(said);
  expect(heldWords({ leadWaiting: `${said} Your message goes in by itself then.` })).toBe(said);
});

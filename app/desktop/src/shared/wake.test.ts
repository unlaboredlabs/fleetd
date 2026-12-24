import { expect, it } from "vitest";
import { blockedStatus, checkModelHold, CONNECT_MODEL_LINE, heldWords, needsModel } from "./wake";

it("recovers Connect from provider state when a reload lost the send reason and billing also blocks the bot", () => {
  const blocked = "This workspace has no plan or credits";
  const companies = checkModelHold("billing") ? [{ connected: false }] : undefined;
  expect(needsModel(heldWords({ blocked, companies }))).toBe(true);
  expect(needsModel(heldWords({ blocked, companies: [{ connected: false }, { connected: true }] }))).toBe(false);
  expect(needsModel(heldWords({ blocked, companies: [] }))).toBe(false);
});

it("says Blocked in the list for what holds a start, but never for a model still to connect: the chat says that, once", () => {
  const held = (reason: string) => ({ kind: "starting" as const, text: "", failed: { reason } });
  expect(blockedStatus(held("devbox is offline"))).toBe("Blocked");
  expect(blockedStatus(held(CONNECT_MODEL_LINE))).toBeUndefined();
  expect(blockedStatus(undefined)).toBeUndefined();
});

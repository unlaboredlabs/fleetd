import { expect, it } from "vitest";
import { checkModelHold, heldWords, needsModel, wakeWords } from "./wake";

it("recovers Connect from provider state when a reload lost the send reason and billing also blocks the bot", () => {
  const blocked = "This workspace has no plan or credits";
  const companies = checkModelHold("billing") ? [{ connected: false }] : undefined;
  expect(needsModel(heldWords({ blocked, companies }))).toBe(true);
  expect(needsModel(heldWords({ blocked, companies: [{ connected: false }, { connected: true }] }))).toBe(false);
  expect(needsModel(heldWords({ blocked, companies: [] }))).toBe(false);
});

it("says a failed start's whole reason and when it tries again, on the clock, never in seconds", () => {
  const now = Date.parse("2026-12-24T18:22:00Z");
  const failed = { phase: "failed", reason: "this workspace had 25 new computers in the last hour" } as const;
  const said = (more: object) => wakeWords({ ...failed, retryAt: undefined, ...more }, now, "UTC")?.words;
  expect(said({ retryAt: now + 1_103_000 })).toMatch(/^Couldn’t start\. This workspace had 25 new computers in the last hour\. It tries again by itself at (18:40|6:40\sPM)\.$/u);
  expect(said({ retryAt: now + 9_000 })).toBe("Couldn’t start. This workspace had 25 new computers in the last hour. It tries again by itself in a moment.");
  expect(said({})).toBe("Couldn’t start. This workspace had 25 new computers in the last hour.");
});

// Self-hosted defaults of the user-facing wording plugs (src/plugs/words.ts): before anything fills them,
// people see neutral "fleetd" text that names no paid plan.
import { expect, test } from "bun:test";
import type * as Words from "../src/plugs/words.ts";

const file = "../src/plugs/words.ts?unfilled";
const words = (await import(file)) as typeof Words;

test("self-hosted wording defaults name no plan, credits or cloud", () => {
  expect(words.serviceLabel()).toBe("fleetd");
  expect(words.servicePossessive()).toBe("fleetd");
  expect(words.computerTierLabel("free")).toBeUndefined();
  expect(words.computerTierLabel("credits")).toBeUndefined();
  expect(words.computerTierLabel("plan")).toBeUndefined();
  expect(words.storageFullFix(false)).toBe("Delete files it no longer needs.");
  expect(words.storageFullFix(true)).toBe("Delete files it no longer needs.");
  expect(words.recordingCapRefusal(14)).toEqual({
    message: "Recordings are kept up to 14 days.",
    fix: "Pick 14 days or fewer.",
  });
  expect(words.noCreditsSignIn()).not.toContain("credits");
  expect(words.hostedRolesRefusal().fix).not.toContain("Billing");
  expect(words.hostedCapRefusal().fix).not.toContain("Billing");
  expect(words.previewUrlRefusal()).not.toContain("cloud");
});

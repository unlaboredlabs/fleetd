import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: {}, dialog: {} }));
const { replaceOnConflict, shouldOfferMove } = await import("./moveToApplications");

describe("Move to Applications (Mac S3)", () => {
  const base = { mac: true, release: true, inApplications: false, declined: false, fixture: false };
  it("asks a Mac release build running outside /Applications", () => {
    expect(shouldOfferMove(base)).toBe(true);
  });
  it("never asks in /Applications, off a Mac, in a dev or test build, on sample data, or once told not to", () => {
    for (const over of [{ inApplications: true }, { mac: false }, { release: false }, { fixture: true }, { declined: true }]) expect(shouldOfferMove({ ...base, ...over })).toBe(false);
  });
  it("replaces an old copy in /Applications, never one that is running", () => {
    expect(replaceOnConflict("exists")).toBe(true);
    expect(replaceOnConflict("existsAndRunning")).toBe(false);
  });
});

// Edge's update check (desktop-update-check.sh) runs a release build outside /Applications: a launch that awaited
// the question never opened its window or started its updater, and the app never took the update.
it("is asked once the app is up and never waited on: the window, the workspaces and the updater start first", () => {
  const main = readFileSync(join(import.meta.dirname, "index.ts"), "utf8");
  const offers = [...main.matchAll(/^(.*)offerMoveToApplications\(/gmu)].map((m) => m[1] ?? "");
  expect(offers).toEqual(["  void "]);
  expect(main.indexOf("void offerMoveToApplications(")).toBeGreaterThan(main.indexOf("updater.start();"));
});

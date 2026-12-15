import { describe, expect, it } from "vitest";
import { pulled } from "./update-stage";

describe("update stage", () => {
  it("steps back only when every build that ships this app was pulled", () => {
    const v = "0.0.0-edge.202611231406.4+5877c50";
    expect(pulled({ builds: [{ appVersion: v, pulledAt: "2026-11-23T15:00:00Z" }] }, v)).toBe(true);
    expect(pulled({ builds: [{ appVersion: v, pulledAt: "2026-11-23T15:00:00Z" }, { appVersion: v }] }, v)).toBe(false);
    expect(pulled({ builds: [] }, v)).toBe(false);
    // The app pulled alone (its error reports): one carrier's appPulledAt is enough.
    expect(pulled({ builds: [{ appVersion: v, appPulledAt: "2026-11-23T15:00:00Z" }, { appVersion: v }] }, v)).toBe(true);
    expect(pulled({ builds: [{ appVersion: "0.9.1+x", appPulledAt: "2026-11-23T15:00:00Z" }, { appVersion: v }] }, v)).toBe(false);
    expect(pulled(null, v)).toBe(false);
  });

  it("pulls every hot update of a build's range, not only the last one out", () => {
    // Pages of b, then c went out before their build 0.9.13 was listed; c's replaced b's on edge, and Macs still run b's.
    const build = { appVersion: "0.9.13+20261210.ccccccc", appCommits: ["c".repeat(40), "b".repeat(40)], pulledAt: "2026-12-10T18:00:00Z" };
    expect(pulled({ builds: [build] }, "0.9.13+20261210.bbbbbbb")).toBe(true);
    expect(pulled({ builds: [build] }, "0.9.13+20261210.ccccccc")).toBe(true);
  });
});

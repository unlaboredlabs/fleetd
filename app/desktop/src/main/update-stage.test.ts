import { describe, expect, it } from "vitest";
import { channelNow, feedFile, pulled } from "./update-stage";

describe("update stage", () => {

  it("reads its stage's feed only once that feed is out, else latest", async () => {
    expect(feedFile("stage10", "darwin")).toBe("stage10-mac.yml");
    expect(feedFile("stage50", "linux")).toBe("stage50-linux.yml");
    const there = (files: string[]) => (url: string) => Promise.resolve(files.some((f) => url === `https://feed/${f}`));
    expect(await channelNow("stage50", "https://feed", "linux", there(["stage50-linux.yml"]))).toBe("stage50");
    // No build has reached the stage yet (or a test's feed has only latest): latest, never a 404.
    expect(await channelNow("stage50", "https://feed", "linux", there(["latest-linux.yml"]))).toBe("latest");
    expect(await channelNow(null, "https://feed", "darwin", there(["stage10-mac.yml"]))).toBe("latest");
  });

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

  it("pulls a renderer hot update with the build that holds its commit, whatever that build's own version", () => {
    // The page went out as 0.9.7 of commit c; the build that carries it is 0.9.7 of commit d, the next day.
    const page = "0.9.7+20261210.ccccccc";
    const build = { appVersion: "0.9.7+20261211.ddddddd", appCommits: ["d".repeat(40), "c".repeat(40)] };
    const at = "2026-12-11T10:00:00Z";
    expect(pulled({ builds: [build] }, page)).toBe(false);
    expect(pulled({ builds: [{ ...build, pulledAt: at }] }, page)).toBe(true);
    expect(pulled({ builds: [{ ...build, appPulledAt: at }] }, page)).toBe(true);
    // Another build's pull leaves it.
    expect(pulled({ builds: [build, { appVersion: "0.9.6+20261210.bbbbbbb", appCommits: ["b".repeat(40)], pulledAt: at }] }, page)).toBe(false);
  });

  it("pulls every hot update of a build's range, not only the last one out", () => {
    // Pages of b, then c went out before their build 0.9.13 was listed; c's replaced b's on edge, and Macs still run b's.
    const build = { appVersion: "0.9.13+20261210.ccccccc", appCommits: ["c".repeat(40), "b".repeat(40)], pulledAt: "2026-12-10T18:00:00Z" };
    expect(pulled({ builds: [build] }, "0.9.13+20261210.bbbbbbb")).toBe(true);
    expect(pulled({ builds: [build] }, "0.9.13+20261210.ccccccc")).toBe(true);
  });

  it("pulls a hot update with its app when the app-pull names a later build that kept that app", () => {
    // 0.9.13 built the app (and carries c's page, out under the day before); 0.9.14 changed only the hub and kept it.
    const page = "0.9.13+20261210.ccccccc";
    const app = "0.9.13+20261211.ddddddd";
    const r = {
      builds: [
        { appVersion: app, appCommits: [], appPulledAt: "2026-12-11T12:00:00Z" },
        { appVersion: app, appCommits: ["d".repeat(40), "c".repeat(40)] },
        { appVersion: "0.9.12+20261210.aaaaaaa", appCommits: ["a".repeat(40)] },
      ],
    };
    expect(pulled(r, app)).toBe(true);
    expect(pulled(r, page)).toBe(true);
    expect(pulled(r, "0.9.12+20261210.aaaaaaa")).toBe(false);
  });
});

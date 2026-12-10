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

  it("pulls a renderer hot update with the build that lists it, whatever that build's own version", () => {
    // The page went out as 0.9.7 of commit c; the build that carries it is 0.9.7 of commit d, the next day.
    const page = "0.9.7+20261210.ccccccc";
    const build = { appVersion: "0.9.7+20261211.ddddddd", pages: [page] };
    const at = "2026-12-11T10:00:00Z";
    expect(pulled({ builds: [build] }, page)).toBe(false);
    expect(pulled({ builds: [{ ...build, pulledAt: at }] }, page)).toBe(true);
    expect(pulled({ builds: [{ ...build, appPulledAt: at }] }, page)).toBe(true);
    // Another build's pull leaves it.
    expect(pulled({ builds: [build, { appVersion: "0.9.6+20261210.bbbbbbb", pulledAt: at }] }, page)).toBe(false);
  });
});

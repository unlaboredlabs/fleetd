// Whether this build still takes updates, from fleetd.sh's served.txt: a build of an older runtime version than the
// newest update's says a newer one waits, in TestFlight's words or the App Store's; one that's current, or not listed,
// says nothing. And what the phone tells the workspace of itself.
import { describe, expect, it } from "vitest";
import { appBuildOf, listSays, newBuildWords, newerRuntime, servedRuntimes, storeOf, titleFits } from "./appBuild";

// Edge's served.txt on Dec 1 2026 (phone-rollout.ts servedText): build 198's runtime first, as its update is the newest.
const SERVED = `stage10 ios 993728c792e31594ace176d6f5fcdf7d8773c778 7ae91b99-16a0-fc56-412d-76b531385190
stage50 ios 993728c792e31594ace176d6f5fcdf7d8773c778 7ae91b99-16a0-fc56-412d-76b531385190
everyone ios 993728c792e31594ace176d6f5fcdf7d8773c778 7ae91b99-16a0-fc56-412d-76b531385190
stage10 android f3432af5bf126bc329dc0f7eee9b05dd85fa8c95 7ae91b99-16a0-fc56-412d-76b531385190
everyone android f3432af5bf126bc329dc0f7eee9b05dd85fa8c95 7ae91b99-16a0-fc56-412d-76b531385190
stage10 ios 42c370486a212dfce1abf8593e81ef8b1255bd3b 8b9431ae-465f-72e5-6d6a-24314734e56e
everyone ios 42c370486a212dfce1abf8593e81ef8b1255bd3b 8b9431ae-465f-72e5-6d6a-24314734e56e back
stage10 ios 5aa98fae2d079eb0ed66e5aa48ae58a714502598 87ca2c43-a895-6e50-85f3-bfdd9e73e3f0
everyone android 2325a46aa9fe7735ebeeaa3be753a305ac927358 87ca2c43-a895-6e50-85f3-bfdd9e73e3f0
`;
const NEWEST = "993728c792e31594ace176d6f5fcdf7d8773c778";
const OLDER = "5aa98fae2d079eb0ed66e5aa48ae58a714502598";

describe("servedRuntimes", () => {
  it("lists each platform's runtimes once, newest first", () => {
    expect(servedRuntimes(SERVED, "ios")).toEqual([NEWEST, "42c370486a212dfce1abf8593e81ef8b1255bd3b", OLDER]);
    expect(servedRuntimes(SERVED, "android")).toEqual(["f3432af5bf126bc329dc0f7eee9b05dd85fa8c95", "2325a46aa9fe7735ebeeaa3be753a305ac927358"]);
  });

  it("reads a release's updates.txt too, and nothing from a page that isn't either", () => {
    expect(servedRuntimes(`ios ${NEWEST} 7ae91b99\nandroid f343 7ae91b99\n`, "ios")).toEqual([NEWEST]);
    expect(servedRuntimes("<!doctype html>\n<html lang=\"en\">", "ios")).toEqual([]);
    expect(servedRuntimes("", "ios")).toEqual([]);
  });
});

describe("newerRuntime", () => {
  const served = servedRuntimes(SERVED, "ios");
  it("is the newest runtime when this build's is an older one", () => {
    expect(newerRuntime(served, OLDER)).toBe(NEWEST);
  });
  it("is nothing for the newest build, a build fleetd.sh doesn't list, or one with no runtime", () => {
    expect(newerRuntime(served, NEWEST)).toBeUndefined();
    expect(newerRuntime(served, "a-build-whose-first-update-isnt-out")).toBeUndefined();
    expect(newerRuntime(served, null)).toBeUndefined();
    expect(newerRuntime([], OLDER)).toBeUndefined();
  });
});

describe("where a newer build comes from", () => {
  it("is what iOS says, else the channel's", () => {
    expect(storeOf("sandbox", "stable")).toBe("testflight");
    expect(storeOf("production", "edge")).toBe("appstore");
    expect(storeOf(null, "stable")).toBe("appstore");
    expect(storeOf("xcode", "edge")).toBe("testflight");
    expect(storeOf(undefined, null)).toBe("testflight");
  });

  it("is said in its own words", () => {
    expect(newBuildWords("testflight").title).toBe("New Version in TestFlight");
    expect(newBuildWords("testflight").line).toBe("A new version is waiting in TestFlight. This one takes no more updates.");
    expect(newBuildWords("appstore").title).toBe("New Version on the App Store");
    expect(newBuildWords("appstore").hint).toBe("Opens the App Store");
  });

  it("is said on the list until its word for that runtime was tapped, and again for a newer one", () => {
    expect(listSays(undefined, "")).toBe(false);
    expect(listSays(NEWEST, "")).toBe(true);
    expect(listSays(NEWEST, NEWEST)).toBe(false);
    expect(listSays("a-newer-one", NEWEST)).toBe(true);
  });
});

describe("appBuildOf", () => {
  it("is the build as the workspace keeps it, with what's unknown left out", () => {
    expect(appBuildOf({ platform: "ios", version: "0.9.196", build: "196", runtime: OLDER, update: "embedded", channel: "edge", newestRuntime: NEWEST })).toEqual({
      platform: "ios",
      version: "0.9.196",
      build: "196",
      runtime: OLDER,
      update: "embedded",
      channel: "edge",
      newestRuntime: NEWEST,
    });
    expect(appBuildOf({ platform: "android", version: "", build: "7", runtime: null, update: null, channel: null })).toEqual({ platform: "android", version: "unknown", build: "7" });
  });

  it("cuts what the schema wouldn't take: a line's breaks, a long value", () => {
    const b = appBuildOf({ platform: "ios", version: "0.9\n1", build: "1".repeat(40), update: "u".repeat(80) });
    expect(b.version).toBe("0.9 1");
    expect(b.build).toHaveLength(32);
    expect(b.update).toHaveLength(64);
  });
});

describe("titleFits", () => {
  it("is the title on a phone's list, and the capsule on the unfolded Duo's list pane, a small phone or large text", () => {
    expect(titleFits(402, 1)).toBe(true); // iPhone 17
    expect(titleFits(375, 1)).toBe(true); // iPhone mini, SE
    expect(titleFits(239, 1)).toBe(false); // the unfolded iPhone Duo's list pane
    expect(titleFits(320, 1)).toBe(false);
    expect(titleFits(402, 1.35)).toBe(false); // an accessibility text size
  });
});

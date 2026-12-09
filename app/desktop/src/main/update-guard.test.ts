import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildFeed, GUARD_WINDOW_MS, guardDied, guardLoaded, guardSkip, guardSkips, guardStart, readGuard } from "./update-guard";

const file = () => join(mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "guard-")), "update-guard.json");
const OLD = "0.9.230+20261209.aaaaaaa";
const NEW = "0.9.231+20261209.bbbbbbb";
const T = 1_800_000_000_000;

describe("update guard", () => {
  it("judges nothing on the version it was installed on: there is nowhere to go back to", () => {
    const f = file();
    expect(guardStart(f, NEW, T)).toEqual({ kind: "fine" });
    expect(guardDied(f, T + 1)).toEqual({ kind: "fine" });
    expect(guardDied(f, T + 2)).toEqual({ kind: "fine" });
  });

  it("goes back from a new version whose page dies twice within its first 10 minutes", () => {
    const f = file();
    guardStart(f, OLD, T);
    guardLoaded(f);
    expect(guardStart(f, NEW, T + 1000)).toEqual({ kind: "fine" });
    guardLoaded(f);
    expect(guardDied(f, T + 2000)).toEqual({ kind: "fine" });
    expect(guardDied(f, T + 3000)).toEqual({ kind: "back", to: OLD });
  });

  it("forgives deaths after the first 10 minutes", () => {
    const f = file();
    guardStart(f, OLD, T);
    guardStart(f, NEW, T);
    guardLoaded(f);
    expect(guardDied(f, T + GUARD_WINDOW_MS)).toEqual({ kind: "fine" });
    expect(guardDied(f, T + GUARD_WINDOW_MS + 1)).toEqual({ kind: "fine" });
  });

  it("counts a launch that never loaded a page, and goes back at the start after the second", () => {
    const f = file();
    guardStart(f, OLD, T);
    guardLoaded(f);
    guardStart(f, NEW, T);
    // It ended before any page loaded, twice.
    expect(guardStart(f, NEW, T + 1000)).toEqual({ kind: "fine" });
    expect(guardStart(f, NEW, T + 2000)).toEqual({ kind: "back", to: OLD });
    // One that loaded counts nothing.
    const g = file();
    guardStart(g, OLD, T);
    guardStart(g, NEW, T);
    guardLoaded(g);
    expect(guardStart(g, NEW, T + 1000)).toEqual({ kind: "fine" });
    expect(readGuard(g)?.bad).toBe(0);
  });

  it("never judges a version it went back to, and skips the bad one from then on", () => {
    const f = file();
    guardStart(f, OLD, T);
    guardStart(f, NEW, T);
    guardSkip(f, NEW);
    // Back on the old version: no previous to go to, so its own deaths never send it anywhere.
    expect(guardStart(f, OLD, T + 1000)).toEqual({ kind: "fine" });
    expect(readGuard(f)?.previous).toBeUndefined();
    guardDied(f, T + 2000);
    expect(guardDied(f, T + 3000)).toEqual({ kind: "fine" });
    expect(guardSkips(f, NEW)).toBe(true);
    expect(guardSkips(f, OLD)).toBe(false);
  });

  it("left forward from a bad version, goes back past it", () => {
    const f = file();
    guardStart(f, OLD, T);
    guardStart(f, NEW, T);
    guardSkip(f, NEW);
    guardStart(f, "0.9.232+20261209.ccccccc", T + 1000);
    expect(readGuard(f)?.previous).toBe(OLD);
  });

  it("goes back by the build's own release beside the edge feed, and not from a feed elsewhere", () => {
    expect(buildFeed("https://github.com/unlaboredlabs/fleetd/releases/download/edge", OLD)).toBe(
      "https://github.com/unlaboredlabs/fleetd/releases/download/build-0.9.230",
    );
    expect(buildFeed("http://127.0.0.1:8080/feed", OLD)).toBeUndefined();
    expect(buildFeed("https://github.com/unlaboredlabs/fleetd/releases/download/edge", "0.0.0-edge.202611231406.4+5877c50")).toBeUndefined();
  });
});

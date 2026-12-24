import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isQuiet, markRestart, restartFailed, takeRestart } from "./quiet";

const file = () => join(mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "quiet-")), "update-restart.json");

describe("isQuiet", () => {
  it("is never quiet while a page holds what a restart would lose: a dialog, a field typed into, a draft's files", () => {
    // Nobody near for an hour: still held.
    expect(isQuiet({ others: 0, held: true }, 3600)).toBe(false);
  });

  it("waits until fleetd hasn't been used for 10 minutes, so a glance at another window never finds it closed", () => {
    const free = { others: 0, held: false };
    expect(isQuiet(free, 30), "the person looked something up").toBe(false);
    expect(isQuiet(free, 599)).toBe(false);
    expect(isQuiet(free, 600)).toBe(true);
    expect(isQuiet({ others: 1, held: false }, 3600), "another window of its own is open").toBe(false);
  });
});

describe("the restart marker", () => {
  it("remembers an update whose restart came back on the old build, so it never restarts into it quietly again", () => {
    const f = file();
    markRestart(f, { version: "0.9.240", at: 1_000, window: "none", hash: "" });
    expect(takeRestart(f, "0.9.239", 2_000)).toMatchObject({ window: "none" });
    expect(restartFailed(f, "0.9.240")).toBe(true);
    // A newer build may.
    expect(restartFailed(f, "0.9.241")).toBe(false);
    // And the next start is a plain one.
    expect(takeRestart(f, "0.9.239", 3_000)).toBeNull();
  });

  it("brings the session windows back on their sessions, and nothing a marker names that isn't one", () => {
    const f = file();
    const sessions = [
      { hash: "#/session/devbox/p1/bs-1", window: "shown" as const },
      { hash: "#/session/devbox/p1/bs-2?at=h1", window: "minimized" as const },
    ];
    markRestart(f, { version: "0.9.240", at: 1_000, window: "none", hash: "", sessions });
    expect(takeRestart(f, "0.9.240", 2_000)?.sessions).toEqual(sessions);
    const g = file();
    markRestart(g, { version: "0.9.240", at: 1_000, window: "none", hash: "", sessions: [{ hash: "#/settings", window: "shown" }, { hash: "https://example.com", window: "shown" }] });
    expect(takeRestart(g, "0.9.240", 2_000)?.sessions).toBeUndefined();
  });
});

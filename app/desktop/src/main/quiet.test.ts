import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isQuiet, markRestart, restartFailed, takeRestart } from "./quiet";

const file = () => join(mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "quiet-")), "update-restart.json");

describe("isQuiet", () => {
  it("is never quiet while a page holds what a restart would lose: a dialog, a field typed into, a draft's files", () => {
    // Minimized, nobody near for an hour: still held.
    expect(isQuiet({ focused: false, shown: 0, others: 0, held: true }, 3600)).toBe(false);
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

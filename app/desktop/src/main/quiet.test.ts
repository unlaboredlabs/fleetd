import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isQuiet, markRestart, QUIET_IDLE_S, RESTART_FRESH_MS, restartFailed, takeRestart } from "./quiet";

const file = () => join(mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "quiet-")), "update-restart.json");

describe("isQuiet", () => {
  it("is quiet with no window shown, or one shown nobody has touched the computer near for a while", () => {
    expect(isQuiet({ focused: false, shown: 0, others: 0 }, 0)).toBe(true);
    expect(isQuiet({ focused: false, shown: 1, others: 0 }, QUIET_IDLE_S)).toBe(true);
    expect(isQuiet({ focused: false, shown: 1, others: 0 }, QUIET_IDLE_S - 1)).toBe(false);
  });

  it("is never quiet while a fleetd window has the focus or another window of its own is open", () => {
    expect(isQuiet({ focused: true, shown: 1, others: 0 }, 3600)).toBe(false);
    expect(isQuiet({ focused: true, shown: 0, others: 0 }, 3600)).toBe(false);
    expect(isQuiet({ focused: false, shown: 0, others: 1 }, 3600)).toBe(false);
  });
});

describe("the restart marker", () => {
  it("brings the window back as it was once the update took, and is gone after", () => {
    const f = file();
    markRestart(f, { version: "0.9.240+20261209.abc1234", at: 1_000, window: "shown", hash: "#/chat/x" });
    expect(takeRestart(f, "0.9.240+20261209.abc1234", 2_000)).toMatchObject({ window: "shown", hash: "#/chat/x" });
    expect(takeRestart(f, "0.9.240+20261209.abc1234", 2_000)).toBeNull();
    expect(restartFailed(f, "0.9.240+20261209.abc1234")).toBe(false);
  });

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

  it("ignores a stale marker's window, and reads nothing from a broken one", () => {
    const f = file();
    markRestart(f, { version: "0.9.240", at: 1_000, window: "shown", hash: "javascript:x" });
    expect(JSON.parse(readFileSync(f, "utf8"))).toMatchObject({ kind: "restart" });
    expect(takeRestart(f, "0.9.240", 1_000 + RESTART_FRESH_MS)).toBeNull();
    expect(takeRestart(join(f, "missing"), "0.9.240", 0)).toBeNull();
  });

  it("keeps only a route for the hash", () => {
    const f = file();
    markRestart(f, { version: "0.9.240", at: 1_000, window: "minimized", hash: "javascript:x" });
    expect(takeRestart(f, "0.9.240", 1_000)).toEqual({ kind: "restart", version: "0.9.240", at: 1_000, window: "minimized", hash: "" });
  });
});

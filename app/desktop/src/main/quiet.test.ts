import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RESTART_WAIT } from "./in-use";
import { isQuiet, markRestart, windowsOf, RESTART_FRESH_MS, restartFailed, takeRestart } from "./quiet";

const file = () => join(mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "quiet-")), "update-restart.json");

describe("isQuiet", () => {
  it("is quiet with no window shown, or one shown once the person left fleetd for another app a few seconds ago", () => {
    expect(isQuiet({ focused: false, shown: 0, others: 0, held: false }, 0)).toBe(true);
    // fleetd's own windows took no input since: typing in the other app doesn't count.
    expect(isQuiet({ focused: false, shown: 1, others: 0, held: false }, RESTART_WAIT.away)).toBe(true);
    expect(isQuiet({ focused: false, shown: 1, others: 0, held: false }, RESTART_WAIT.away - 1)).toBe(false);
  });

  it("is quiet with fleetd in front once its windows took no input for a while, never sooner", () => {
    expect(isQuiet({ focused: true, shown: 1, others: 0, held: false }, RESTART_WAIT.focused)).toBe(true);
    // Typing or dragging in fleetd is input: its clock starts again.
    expect(isQuiet({ focused: true, shown: 1, others: 0, held: false }, RESTART_WAIT.focused - 1)).toBe(false);
    expect(isQuiet({ focused: true, shown: 1, others: 0, held: false }, RESTART_WAIT.away)).toBe(false);
    expect(isQuiet({ focused: true, shown: 1, others: 0, held: false }, 0)).toBe(false);
    // In front with a draft's files or an open dialog: held, however long nobody is near.
    expect(isQuiet({ focused: true, shown: 1, others: 0, held: true }, 3600)).toBe(false);
  });

  it("is never quiet while another window of its own is shown", () => {
    expect(isQuiet({ focused: false, shown: 0, others: 1, held: false }, 3600)).toBe(false);
    expect(isQuiet({ focused: true, shown: 1, others: 1, held: false }, 3600)).toBe(false);
  });

  it("is never quiet while a page holds what a restart would lose: a dialog, a field typed into, a draft's files", () => {
    // Minimized, nobody near for an hour: still held.
    expect(isQuiet({ focused: false, shown: 0, others: 0, held: true }, 3600)).toBe(false);
  });

  it("counts a hidden window of its own, such as the menu bar popover once closed, as nothing a restart would cut", () => {
    const win = (visible: boolean, minimized = false) => ({ isVisible: () => visible, isMinimized: () => minimized });
    const app = win(true, true);
    const popover = win(false);
    expect(windowsOf([app], [], [app, popover], false)).toEqual({ focused: false, shown: 0, others: 0 });
    // Any other window of its own shown, not a session's: a restart would end it.
    const other = win(true);
    expect(windowsOf([app], [], [app, popover, other], false)).toEqual({ focused: false, shown: 0, others: 1 });
    expect(windowsOf([win(true)], [], [], true)).toMatchObject({ focused: true, shown: 1 });
  });

  it("holds for a session window only as for any page: being open, shown or minimized, holds nothing, as it comes back", () => {
    const win = (visible: boolean, minimized = false) => ({ isVisible: () => visible, isMinimized: () => minimized });
    const app = win(false);
    const shown = win(true);
    const minimized = win(false, true);
    const windows = windowsOf([app], [shown, minimized], [app, shown, minimized], false);
    expect(windows).toEqual({ focused: false, shown: 1, others: 0 });
    expect(isQuiet({ ...windows, held: false }, 3600)).toBe(true);
    // Its page holds (a screen taken over, words typed): not quiet.
    expect(isQuiet({ ...windows, held: true }, 3600)).toBe(false);
    // Minimized alone: nothing on screen, so no wait for the idle rule.
    expect(isQuiet({ ...windowsOf([app], [minimized], [app, minimized], false), held: false }, 0)).toBe(true);
  });

  it("waits for fleetd to go unused while a session window is on screen, the app's own window closed", () => {
    const win = (visible: boolean, minimized = false) => ({ isVisible: () => visible, isMinimized: () => minimized });
    const session = win(true);
    const windows = windowsOf([], [session], [session], false);
    expect(isQuiet({ ...windows, held: false }, 0)).toBe(false);
    expect(isQuiet({ ...windows, held: false }, RESTART_WAIT.away)).toBe(true);
  });
});

describe("the restart marker", () => {
  it("brings the window back as it was once the update took, and is gone after", () => {
    const f = file();
    markRestart(f, { version: "0.9.240+20261209.abc1234", at: 1_000, window: "shown", hash: "#/chat/x" });
    expect(takeRestart(f, "0.9.240+20261209.abc1234", 2_000)).toMatchObject({ window: "shown", hash: "#/chat/x" });
    expect(takeRestart(f, "0.9.240+20261209.abc1234", 2_000)).toBeNull();
    // In front when it restarted: in front again.
    markRestart(f, { version: "0.9.240", at: 1_000, window: "shown", focused: true, hash: "#/chat/x" });
    expect(takeRestart(f, "0.9.240", 2_000)).toMatchObject({ window: "shown", focused: true });
    // Only a shown window comes back in front.
    markRestart(f, { version: "0.9.240", at: 1_000, window: "minimized", focused: true, hash: "" });
    expect(takeRestart(f, "0.9.240", 2_000)?.focused).toBeUndefined();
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

  it("keeps only a route for the hash", () => {
    const f = file();
    markRestart(f, { version: "0.9.240", at: 1_000, window: "minimized", hash: "javascript:x" });
    expect(takeRestart(f, "0.9.240", 1_000)).toEqual({ kind: "restart", version: "0.9.240", at: 1_000, window: "minimized", hash: "" });
  });
});

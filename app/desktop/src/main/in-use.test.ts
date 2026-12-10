import { describe, expect, it } from "vitest";
import { notInUse, OwnUse, RELOAD_WAIT, RESTART_WAIT } from "./in-use";

describe("fleetd in use", () => {
  it("is in use until its windows took no input for the wait, the longer one while one of them is in front", () => {
    for (const wait of [RELOAD_WAIT, RESTART_WAIT]) {
      expect(notInUse(false, wait.away - 1, wait)).toBe(false);
      expect(notInUse(false, wait.away, wait)).toBe(true);
      expect(notInUse(true, wait.away, wait)).toBe(false);
      expect(notInUse(true, wait.focused - 1, wait)).toBe(false);
      expect(notInUse(true, wait.focused, wait)).toBe(true);
    }
  });

  it("waits longer for a restart than for a reload, and a few seconds at most once the person is in another app", () => {
    expect(RESTART_WAIT.focused).toBeGreaterThanOrEqual(RELOAD_WAIT.focused);
    expect(RESTART_WAIT.away).toBeGreaterThanOrEqual(RELOAD_WAIT.away);
    expect(RELOAD_WAIT.away).toBeLessThan(RELOAD_WAIT.focused);
    // The person accepts a short interruption, not a wait of minutes after they left: never the old 120 s system-wide.
    expect(RESTART_WAIT.away).toBeLessThanOrEqual(30);
  });

  it("counts from the last input or focus change to its windows, and from the start", () => {
    const use = new OwnUse(1_000);
    expect(use.idleSeconds(1_000)).toBe(0);
    expect(use.idleSeconds(31_000)).toBe(30);
    use.touched(31_000);
    expect(use.idleSeconds(41_000)).toBe(10);
    // A late event for an earlier moment doesn't move the clock back.
    use.touched(20_000);
    expect(use.idleSeconds(41_000)).toBe(10);
    // A clock set back is a use now, never a negative wait.
    expect(use.idleSeconds(0)).toBe(0);
  });
});

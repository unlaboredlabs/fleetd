// The phone's three notification switches as kept on disk and as the workspace lists them.
import { describe, expect, it } from "vitest";
import { ALL_ON, keptByWorkspace, parseSwitches, SWITCHES } from "./notifySwitches";

describe("the notification switches", () => {
  it("are all on until one is kept off, and anything unreadable reads as on", () => {
    expect(parseSwitches(undefined)).toEqual(ALL_ON);
    expect(parseSwitches("off")).toEqual(ALL_ON);
    expect(parseSwitches({ finished: false, needsMe: "no" })).toEqual({ needsMe: true, finished: false, machineOffline: true });
  });

  it("show in the desktop's order and words", () => {
    expect(SWITCHES.map((s) => s.title)).toEqual(["Something needs me", "A bot finishes what I asked", "A machine goes offline"]);
  });

  it("show only where the workspace lists a phone with them", () => {
    expect(keptByWorkspace([])).toBe(false);
    expect(keptByWorkspace([{}])).toBe(false);
    expect(keptByWorkspace([{ notify: { needsMe: true, finished: true, machineOffline: true } }])).toBe(true);
  });
});

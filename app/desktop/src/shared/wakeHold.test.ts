import { describe, expect, test } from "vitest";
import { holdNow, holdTimer, MIN_SHOWN_MS, SHOW_AFTER_MS, type Hold } from "./wakeHold";

const pending: Hold = { phase: "pending" };
const shown = (at: number): Hold => ({ phase: "shown", at });

describe("the bot's hold in the reply's place", () => {
  test("a wait keeps its slot at once, and shows the bot SHOW_AFTER_MS on", () => {
    expect(holdNow(undefined, true, false)).toEqual(pending);
    expect(holdTimer(pending, true, 0)).toBe(SHOW_AFTER_MS);
    expect(holdNow(shown(5), true, false)).toEqual(shown(5));
    expect(holdTimer(shown(5), true, 100)).toBeUndefined();
  });

  test("a wait over before the bot showed gives its slot back, with no bot", () => {
    expect(holdNow(pending, false, false)).toBeUndefined();
    expect(holdNow(pending, false, true)).toBeUndefined();
  });

  test("a bot shown stays MIN_SHOWN_MS, unless the reply takes its place", () => {
    expect(holdNow(shown(1_000), false, false)).toEqual(shown(1_000));
    expect(holdTimer(shown(1_000), false, 1_300)).toBe(MIN_SHOWN_MS - 300);
    expect(holdTimer(shown(1_000), false, 5_000)).toBe(0);
    expect(holdNow(shown(1_000), false, true)).toBeUndefined();
    expect(holdNow(undefined, false, false)).toBeUndefined();
  });
});

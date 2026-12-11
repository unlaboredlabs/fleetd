import { describe, expect, it } from "vitest";
import { stackRun } from "./chartGeometry";

describe("a stacked bar's segments", () => {
  it("draws nothing for a zero segment above others, never a 2px sliver in its colour", () => {
    expect(stackRun(74, 74, true)).toBeUndefined();
  });

  it("takes the gap to the segment under it from its own length, never past its end", () => {
    // Upright: pixels grow upward, so the segment runs from 100 up to 60.
    expect(stackRun(100, 60, true)).toEqual([98, 60]);
    // Thinner than the gap: half its length goes to the gap, the rest still draws, the right way round.
    expect(stackRun(100, 98.5, true)).toEqual([99.25, 98.5]);
    // Sideways, growing right; the first segment has no gap.
    expect(stackRun(10, 50, true)).toEqual([12, 50]);
    expect(stackRun(10, 50, false)).toEqual([10, 50]);
  });
});

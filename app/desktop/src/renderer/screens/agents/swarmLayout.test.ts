import { describe, expect, it } from "vitest";
import { SIDE, swarmLayout, UNIT } from "./swarmLayout";

describe("swarmLayout", () => {
  it("keeps every mark inside the width and clear of every other", () => {
    for (const width of [9, 20, 64, 99, 140]) {
      const { at, height } = swarmLayout(45, width);
      expect(at).toHaveLength(45);
      for (const [i, a] of at.entries()) {
        expect(a.x).toBeGreaterThanOrEqual(0);
        expect(a.x + SIDE).toBeLessThanOrEqual(Math.max(width, SIDE));
        expect(a.y + SIDE).toBeLessThanOrEqual(height);
        for (const b of at.slice(i + 1)) expect(Math.abs(a.x - b.x) >= SIDE + 1 || Math.abs(a.y - b.y) >= SIDE + 1).toBe(true);
      }
    }
  });

  it("fits 90 agents in the panel at a normal window's size, without scrolling", () => {
    // The panel's list at its usual width and height: 396 × 844 px.
    const { height } = swarmLayout(90, Math.floor(396 / UNIT));
    expect(height * UNIT).toBeLessThan(844);
  });
});

// The reorder's arithmetic: where a lifted row drops, how far the rows it passes slide aside, and the run of its group.
import { describe, expect, it } from "vitest";
import { blockOver, dropIndex, moved, nearest } from "./reorder";

describe("a lifted row", () => {
  // Four 28 px rows: centres at 14, 42, 70, 98.
  const centres = [14, 42, 70, 98];

  it("drops past every row whose centre it reached", () => {
    expect(dropIndex(centres, 0, 14)).toBe(0);
    expect(dropIndex(centres, 0, 43)).toBe(1);
    expect(dropIndex(centres, 0, 99)).toBe(3);
    expect(dropIndex(centres, 3, 41)).toBe(1);
    expect(dropIndex(centres, 3, 0)).toBe(0);
    // Held at either end, its centre on the end row's: that end.
    expect(dropIndex(centres, 0, 98)).toBe(3);
    expect(dropIndex(centres, 3, 14)).toBe(0);
    expect(dropIndex(centres, 2, 70)).toBe(2);
  });

  it("takes its new place in the list", () => {
    expect(moved(["a", "b", "c", "d"], 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(moved(["a", "b", "c", "d"], 3, 0)).toEqual(["d", "a", "b", "c"]);
  });
});

describe("a lifted block", () => {
  // A 56 px block, a 24 px one and a 56 px one, 12 px apart: from 0, 68 and 104; middles at 28, 80 and 132.
  const tops = [0, 68, 104];
  const heights = [56, 24, 56];

  it("passes a block once its leading edge is past that block's middle, the gaps the nearer block's", () => {
    expect(blockOver(tops, heights, 0, 0)).toBe(0);
    // Going down, its bottom: past 80 (24 px down), then past 132.
    expect(blockOver(tops, heights, 0, 24)).toBe(0);
    expect(blockOver(tops, heights, 0, 25)).toBe(1);
    expect(blockOver(tops, heights, 0, 77)).toBe(2);
    // Going up, its top: under 80, then under 28.
    expect(blockOver(tops, heights, 2, -25)).toBe(1);
    expect(blockOver(tops, heights, 2, -77)).toBe(0);
    expect(blockOver(tops, heights, 1, 0)).toBe(1);
  });
});

describe("a lifted cell of a grid", () => {
  // Three to a row, 80 by 76: four cells, the fourth under the first.
  const slots = [
    { x: 0, y: 0 },
    { x: 80, y: 0 },
    { x: 160, y: 0 },
    { x: 0, y: 76 },
  ];
  const centres = slots.map((s) => ({ x: s.x + 40, y: s.y + 38 }));

  it("drops on the cell whose centre is nearest its own", () => {
    expect(nearest(centres, { x: 40, y: 38 })).toBe(0);
    expect(nearest(centres, { x: 190, y: 50 })).toBe(2);
    expect(nearest(centres, { x: 50, y: 100 })).toBe(3);
  });
});

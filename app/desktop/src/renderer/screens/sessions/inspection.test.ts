import { describe, expect, it } from "vitest";
import { FIT, magnify, pan } from "./inspection";

describe("3D inspection", () => {
  const extent = { x: 0.4, y: 0.9 };

  it("keeps the point under a pinch fixed even after panning", () => {
    const start = pan(magnify(FIT, 2, 0, 0, extent), 0.1, -0.15, extent);
    const next = magnify(start, 1.5, -0.05, 0.22, extent);
    expect(next.zoom).toBe(3);
    expect((-0.05 - next.x) / next.zoom).toBeCloseTo((-0.05 - start.x) / start.zoom);
    expect((0.22 - next.y) / next.zoom).toBeCloseTo((0.22 - start.y) / start.zoom);
  });

  it("limits movement to the fitted device, returning to centre at 1×", () => {
    const edge = pan(magnify(FIT, 10, 0, 0, extent), -5, 5, extent);
    expect(edge.zoom).toBe(4);
    expect(edge.x).toBeCloseTo(-0.6);
    expect(edge.y).toBeCloseTo(1.35);
    expect(magnify(edge, 0.2, 0.1, 0, extent)).toEqual(FIT);
  });
});

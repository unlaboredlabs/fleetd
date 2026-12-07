import { describe, expect, it } from "vitest";
import { cropOf } from "./crop";

const PHOTO = { width: 4000, height: 3000 };
const CIRCLE = 300;

describe("crop", () => {

  it("names the square under the circle when zoomed and moved", () => {
    // Zoom 2: 800 × 600 points; the circle covers 1500 px. Moved 100 pt left and 50 pt up of centre.
    expect(cropOf(PHOTO, CIRCLE, 2, -100, -50)).toEqual({ x: 1750, y: 1000, size: 1500 });
  });
});

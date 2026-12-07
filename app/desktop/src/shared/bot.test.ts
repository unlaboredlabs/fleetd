
import { describe, expect, it } from "vitest";
import { BOT_PAINT, colorOf, paintOf } from "./bot";

describe("the bot", () => {

  it("paints grey for no color and for one it doesn't know, and each earlier name as the color it became", () => {
    expect(paintOf(undefined, false)).toBe(BOT_PAINT.grey.light);
    expect(paintOf("neon", true)).toBe(BOT_PAINT.grey.dark);
    expect(paintOf("green", true)).toBe(BOT_PAINT.green.dark);
    // Today's eight keep their pick: four by name, the others as the nearest of the palette.
    expect(["slate", "mono", "blue", "lilac", "coral", "amber", "sage", "teal"].map(colorOf)).toEqual(["grey", "mono", "blue", "purple", "red", "amber", "green", "teal"]);
    expect(paintOf("lilac", false)).toBe(BOT_PAINT.purple.light);
  });
});

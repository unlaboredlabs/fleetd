import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { drawEveryMs, drawStep, glowDrawn, glowShadowOpacity } from "./beingDraw";
import { BOT_PAINT, DIMMED, LARGE } from "./desktop";

/** How many drawings `seconds` of frames at `hz` make. */
const drawings = (hz: number, seconds: number, every: number): number => {
  let since = 0;
  let drawn = 0;
  for (let i = 0; i < hz * seconds; i++) {
    const step = drawStep(since, 1000 / hz, every);
    since = step.since;
    if (step.draw) drawn++;
  }
  return drawn;
};

describe("A moving bot's drawings", () => {
  it("come 30 a second in a list and 60 for a large bot, however fast the screen", () => {
    expect(drawings(120, 10, drawEveryMs(52))).toBe(300);
    expect(drawings(60, 10, drawEveryMs(52))).toBe(300);
    expect(drawings(120, 10, drawEveryMs(LARGE))).toBe(600);
    expect(drawings(60, 10, drawEveryMs(LARGE))).toBe(600);
  });

  it("go on at once after a long frame, without a burst to catch up", () => {
    const every = drawEveryMs(52);
    const late = drawStep(0, 500, every);
    expect(late.draw).toBe(true);
    expect(late.since).toBeLessThanOrEqual(every);
    expect(drawStep(late.since, 8, every).draw).toBe(late.since + 8 >= every - 1);
  });
});

describe("a bot's glow", () => {
  it("is drawn only while lit, and never for dark eyes, which don't glow", () => {
    expect(glowDrawn("ios", false, BOT_PAINT.blue.light.glowA)).toBe("none");
    expect(glowDrawn("ios", true, BOT_PAINT.teal.light.glowA)).toBe("none");
    expect(glowDrawn("android", true, BOT_PAINT.amber.dark.glowA)).toBe("none");
  });

  it("is the eyes' layer shadow on iOS, off the main thread, and an SVG filter on Android", () => {
    expect(glowDrawn("ios", true, BOT_PAINT.blue.light.glowA)).toBe("shadow");
    expect(glowDrawn("android", true, BOT_PAINT.blue.light.glowA)).toBe("filter");
  });

  it("casts a shadow as strong as the filter's undimmed glow, whatever the eyes' dimming", () => {
    const glowA = BOT_PAINT.blue.light.glowA;
    expect(glowShadowOpacity(glowA, { glow: 1, dim: 0 })).toBeCloseTo(glowA);
    // The shadow's opacity times the dimmed eyes' alpha is the glow's own.
    for (const dim of [0.5, 1]) expect(glowShadowOpacity(glowA, { glow: 1, dim }) * (1 - DIMMED * dim)).toBeCloseTo(glowA);
    expect(glowShadowOpacity(glowA, { glow: 0.5, dim: 0 })).toBeCloseTo(glowA / 2);
    expect(glowShadowOpacity(0, { glow: 1, dim: 1 })).toBe(0);
    for (const paint of Object.values(BOT_PAINT))
      for (const theme of [paint.light, paint.dark]) expect(glowShadowOpacity(theme.glowA, { glow: 1, dim: 1 })).toBeLessThanOrEqual(1);
  });

  it("follows the paint as it changes: a bot's drawings read its glow from a shared value, not the first render's paint", () => {
    // The bot's life keeps the first render's `settle`, which draws it as it comes to rest (with Reduce Motion on, at
    // each change of state), so a paint read there from the render would be the one before a theme change or recolor.
    const being = readFileSync(join(import.meta.dirname, "ui", "Being.tsx"), "utf8");
    const draw = being.slice(being.indexOf("const draw = "), being.indexOf("const tick = "));
    expect(draw).toContain("glowShadowOpacity(glowA.value, next)");
    expect(draw).not.toMatch(/\bp\./u);
    expect(being).toMatch(/useEffect\(\(\) => \{\s*glowA\.value = p\.glowA;/u);
  });
});

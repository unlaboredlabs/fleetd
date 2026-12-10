import { describe, expect, it } from "vitest";
import { BOTTOM_EDGE_TAIL, bottomEdgeFade, EDGE_TAIL, edgeBackdropBleed, topEdgeFade } from "./edgeFade";

describe("edgeFade", () => {
  it("never paints an opaque solid band across the top islands in portrait or Duo side-strip", () => {
    const portrait = topEdgeFade("#FFFFFF", 116, 62);
    const duo = topEdgeFade("#FFFFFF", 80, 0);

    for (const fade of [portrait, duo]) {
      // Every stop stays strictly below opaque 1.0 and ends fully transparent.
      expect(Math.max(...fade.alphas)).toBeLessThan(1);
      expect(fade.alphas.at(-1)).toBe(0);
      // Locations strictly ascend from 0 to 1, and alphas strictly decrease (no flat solid plateau).
      expect(fade.locations[0]).toBe(0);
      expect(fade.locations.at(-1)).toBe(1);
      for (let i = 1; i < fade.locations.length; i++) {
        expect(fade.locations[i]!).toBeGreaterThan(fade.locations[i - 1]!);
        expect(fade.alphas[i]!).toBeLessThan(fade.alphas[i - 1]!);
      }
    }
    expect(portrait.height).toBe(116 + EDGE_TAIL);
    expect(duo.height).toBe(80 + EDGE_TAIL);
  });

  it("keeps portrait status bar strongly veiled while staying translucent behind the islands", () => {
    const portrait = topEdgeFade("#FFFFFF", 116, 62);
    // Stop 1 sits in the status bar (~48 pt); stop 2 sits behind the middle of the islands (~89 pt).
    expect(portrait.alphas[1]).toBeGreaterThanOrEqual(0.75);
    expect(portrait.alphas[2]).toBeLessThanOrEqual(0.45);
    expect(portrait.alphas[3]).toBeLessThanOrEqual(0.15);
  });

  it("mirrors the eased curve for the bottom composer edge", () => {
    const bottom = bottomEdgeFade("#000000", 74);
    expect(bottom.height).toBe(74 + BOTTOM_EDGE_TAIL);
    expect(bottom.alphas[0]).toBe(0);
    expect(bottom.alphas.at(-1)).toBeLessThan(1);
    expect(bottom.alphas.at(-1)).toBeGreaterThanOrEqual(0.85);
    for (let i = 1; i < bottom.locations.length; i++) {
      expect(bottom.locations[i]!).toBeGreaterThan(bottom.locations[i - 1]!);
      expect(bottom.alphas[i]!).toBeGreaterThan(bottom.alphas[i - 1]!);
    }
  });

  it("bleeds the backdrop full-width across side strips without affecting unstripped layouts", () => {
    expect(edgeBackdropBleed(0, 0)).toEqual({ left: 0, right: 0 });
    // iPhone Duo folded and unfolded chat pane: right status/control column.
    expect(edgeBackdropBleed(0, 86)).toEqual({ left: 0, right: -86 });
    // Split with another app: left side strip.
    expect(edgeBackdropBleed(86, 0)).toEqual({ left: -86, right: 0 });
    // Negative values clamp cleanly to 0.
    expect(edgeBackdropBleed(-10, -5)).toEqual({ left: 0, right: 0 });
  });
});

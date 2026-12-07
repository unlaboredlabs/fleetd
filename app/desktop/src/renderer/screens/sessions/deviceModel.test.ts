// The device around a phone screen's picture (W859): the right body for the model and the picture, how it stands
// (which Duo panel is lit, its hinge, its turn), and where the picture lies on it, so it fills the display exactly.
import { describe, expect, it } from "vitest";
import { bodyOf, DUO_COVER_PX, DUO_INNER_PX, flatOf, isDuoPicture, poseOf, type Body } from "./deviceModel";

const duo = bodyOf("ios", "iPhone Duo", undefined) as Extract<Body, { kind: "duo" }>;
const cover = { width: DUO_COVER_PX.width, height: DUO_COVER_PX.height };
const inner = { width: DUO_INNER_PX.width, height: DUO_INNER_PX.height };
const turn = (s: { width: number; height: number }) => ({ width: s.height, height: s.width });

describe("bodyOf", () => {
  it("puts a Duo around a Duo, even from an older node that names no model (F1391's replay)", () => {
    expect(duo.kind).toBe("duo");
    expect(bodyOf("ios", undefined, cover)?.kind).toBe("duo");
    expect(bodyOf("ios", undefined, { width: 700, height: 1018 })?.kind).toBe("duo");
    expect(bodyOf("ios", undefined, turn(inner))?.kind).toBe("duo");
    expect(bodyOf("ios", undefined, { width: 1206, height: 2622 })?.kind).toBe("phone");
  });

  it("never takes an iPad Pro 11-inch's picture for a Duo's cover, though its shape is within a third of a percent (F2172)", () => {
    const ipad = { width: 1668, height: 2420 };
    expect(Math.abs(Math.log(ipad.width / ipad.height / (DUO_COVER_PX.width / DUO_COVER_PX.height)))).toBeLessThan(0.005);
    expect(isDuoPicture(ipad)).toBe(false);
    expect(isDuoPicture(turn(ipad))).toBe(false);
    expect(isDuoPicture({ width: 834, height: 1210 })).toBe(false);
    // Named or not, it is never the Duo: named, an iPad; unnamed, a plain slab.
    expect(bodyOf("ios", "iPad Pro 11-inch (M5) (16GB)", ipad)).toMatchObject({ kind: "phone", form: "ipad" });
    expect(bodyOf("ios", undefined, ipad)).toMatchObject({ kind: "phone", form: "neutral" });
    // The Duo's own panels still are, at their pixels, a half or a third of them.
    expect(isDuoPicture({ width: 466, height: 678 })).toBe(true);
    expect(isDuoPicture({ width: 2007, height: 2853 })).toBe(true);
  });
});

describe("the Mac's simulator device types", () => {
  it("draws a device it has no numbers for as a plain slab at its picture's shape, never another device's", () => {
    for (const [name, w, h] of [
      ["iPad (9th generation)", 1620, 2160],
      ["iPhone SE (3rd generation)", 750, 1334],
      ["iPhone 8 Plus", 1080, 1920],
      ["Apple Vision Pro", 1920, 1080],
      [undefined, 1290, 2796],
    ] as const) {
      const body = bodyOf("ios", name, { width: w, height: h });
      expect(body).toMatchObject({ kind: "phone", form: "neutral" });
      if (body?.kind !== "phone") continue;
      expect(body.island).toBeUndefined();
      expect(body.lens).toBeUndefined();
      const f = flatOf(body, poseOf(body, undefined, undefined, { width: w, height: h }));
      expect(f.screenAspect).toBeCloseTo(w / h, 5);
      expect(new Set(f.outer).size).toBe(1);
    }
  });
});

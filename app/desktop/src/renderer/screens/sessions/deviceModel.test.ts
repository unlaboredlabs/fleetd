// The device around a phone screen's picture (W859): the right body for the model and the picture, how it stands
// (which Duo panel is lit, its hinge, its turn), and where the picture lies on it, so it fills the display exactly.
import { describe, expect, it } from "vitest";
import { bodyOf, DUO_COVER_PX, isDuoPicture } from "./deviceModel";
const turn = (s: { width: number; height: number }) => ({ width: s.height, height: s.width });

describe("bodyOf", () => {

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

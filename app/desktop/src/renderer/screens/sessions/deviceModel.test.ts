// The device around a phone screen's picture (W859): the right body for the model and the picture, how it stands
// (which Duo panel is lit, its hinge, its turn), and where the picture lies on it, so it fills the display exactly.
import { describe, expect, it } from "vitest";
import { bodyOf, DUO_COVER_PX, DUO_INNER_PX, flatOf, HALF_OPEN, isDuoPicture, MM_PER_PX, placeShown, poseOf, radiiShown, shownPanel, uvOf, type Body } from "./deviceModel";
import { railOf, textSizeWord } from "./strip";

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

  it("builds an iPhone's display from the picture's shape at its model's size, whatever the picture was scaled to", () => {
    const pro = bodyOf("ios", "iPhone 17 Pro", { width: 552, height: 1200 });
    expect(pro?.kind).toBe("phone");
    if (pro?.kind !== "phone") return;
    expect(pro.screen.height).toBeCloseTo(2622 * MM_PER_PX, 3);
    expect(pro.screen.width / pro.screen.height).toBeCloseTo(552 / 1200, 5);
    expect(pro.island).toBeDefined();
    expect(pro.depth).toBe(8.75);
    const air = bodyOf("ios", "iPhone Air", undefined);
    expect(air?.kind === "phone" && air.depth).toBe(5.64);
    const e = bodyOf("ios", "iPhone 17e", undefined);
    expect(e?.kind === "phone" && e.island).toBe(undefined);
  });

  it("gives an Android a plain phone and anything else no device", () => {
    const android = bodyOf("android", undefined, { width: 412, height: 915 });
    expect(android?.kind === "phone" && android.island).toBe(undefined);
    expect(bodyOf("linux_desktop", undefined, undefined)).toBeUndefined();
    expect(bodyOf(undefined, undefined, undefined)).toBeUndefined();
  });

  it("gives the Duo's cover its square corners on the hinge's side", () => {
    expect(duo.cover.radii[0]).toBeLessThan(duo.cover.radii[1]);
    expect(duo.cover.radii[3]).toBeLessThan(duo.cover.radii[2]);
  });
});

/** The iOS device types the agents' Mac lists (xcrun simctl list devicetypes), each with its display in pixels. */
const IPADS: readonly [string, number, number][] = [
  ["iPad Pro 13-inch (M5)", 2064, 2752],
  ["iPad Pro 13-inch (M5) (16GB)", 2064, 2752],
  ["iPad Pro 11-inch (M5)", 1668, 2420],
  ["iPad Pro 11-inch (M5) (16GB)", 1668, 2420],
  ["iPad Pro 11-inch (M4)", 1668, 2420],
  ["iPad Pro 13-inch (M4) (16GB)", 2064, 2752],
  ["iPad Air 13-inch (M4)", 2048, 2732],
  ["iPad Air 11-inch (M4)", 1640, 2360],
  ["iPad Air 11-inch (M2)", 1640, 2360],
  ["iPad (A16)", 1640, 2360],
  ["iPad mini (A20 Pro)", 1536, 2316],
  ["iPad mini (A17 Pro)", 1488, 2266],
  ["iPad Pro (11-inch) (4th generation)", 1668, 2388],
  ["iPad Pro (12.9-inch) (6th generation)", 2048, 2732],
  ["iPad (10th generation)", 1640, 2360],
  ["iPad Air (5th generation)", 1640, 2360],
  ["iPad mini (6th generation)", 1488, 2266],
];
const IPHONES: readonly [string, number, number, boolean][] = [
  ["iPhone 17 Pro", 1206, 2622, true],
  ["iPhone 17 Pro Max", 1320, 2868, true],
  ["iPhone Air", 1260, 2736, true],
  ["iPhone 17", 1206, 2622, true],
  ["iPhone 16e", 1170, 2532, false],
  ["iPhone 16 Plus", 1290, 2796, true],
  ["iPhone 15", 1179, 2556, true],
  ["iPhone 14 Pro", 1179, 2556, true],
  ["iPhone 14", 1170, 2532, false],
  ["iPhone 13 mini", 1080, 2340, false],
  ["iPhone 11 Pro", 1125, 2436, false],
  ["iPhone Xs", 1125, 2436, false],
];

describe("the Mac's simulator device types", () => {
  it.each(IPADS)("draws %s as an iPad: even bezels, its own corners, its picture's shape", (name, w, h) => {
    const body = bodyOf("ios", name, { width: w, height: h });
    expect(body).toMatchObject({ kind: "phone", form: "ipad" });
    if (body?.kind !== "phone") return;
    expect(body.island).toBeUndefined();
    expect(body.lens).toBeDefined();
    // Even all round: one bezel, the same share of the frame's width and height in millimetres.
    const f = flatOf(body, poseOf(body, undefined, "portrait", { width: w, height: h }));
    expect(f.bezelX * (body.screen.width + body.bezel * 2)).toBeCloseTo(f.bezelY * (body.screen.height + body.bezel * 2), 6);
    // Four equal corners, concentric with the display's.
    expect(new Set(f.outer).size).toBe(1);
    expect(f.screenAspect).toBeCloseTo(w / h, 5);
    // Its body is a tablet's: 7 to 11 mm of bezel, under 7.5 mm deep, wider than 130 mm.
    expect(body.bezel).toBeGreaterThan(7);
    expect(body.bezel).toBeLessThan(11);
    expect(body.depth).toBeLessThan(7.5);
    expect(body.screen.width + body.bezel * 2).toBeGreaterThan(130);
  });

  it("gives the iPad Pro 11-inch (M5) Apple's own body: 177.5 × 249.7 mm, its display's corners 30 pt at 264 ppi", () => {
    const body = bodyOf("ios", "iPad Pro 11-inch (M5)", { width: 1668, height: 2420 });
    if (body?.kind !== "phone") throw new Error("no iPad");
    expect(body.screen.width + body.bezel * 2).toBeCloseTo(177.5, 0);
    expect(body.screen.height + body.bezel * 2).toBeCloseTo(249.7, 0);
    expect(body.screen.radii[0]).toBeCloseTo((60 * 25.4) / 264, 3);
    expect(body.depth).toBe(5.3);
  });

  it("turns an iPad with its picture: landscape is the same body on its side, its camera on the top edge", () => {
    const body = bodyOf("ios", "iPad Pro 11-inch (M5)", { width: 2420, height: 1668 }) as Body;
    const upright = flatOf(body, poseOf(body, undefined, "portrait", { width: 1668, height: 2420 }));
    const pose = poseOf(body, undefined, "landscape_left", { width: 2420, height: 1668 });
    expect(pose.roll).toBe(90);
    const side = flatOf(body, pose);
    expect(side.aspect).toBeCloseTo(1 / upright.aspect, 5);
    expect(side.screenAspect).toBeCloseTo(2420 / 1668, 5);
    // Upright, the camera is in the right bezel's middle; turned its top to the left, it is in the top bezel's.
    const up = upright.lens;
    const turned = side.lens;
    if (up === undefined || turned === undefined) throw new Error("an iPad's frame draws its camera");
    expect(up.left + up.width / 2).toBeGreaterThan(1 - upright.bezelX);
    expect(up.top + up.height / 2).toBeCloseTo(0.5, 5);
    expect(turned.top + turned.height / 2).toBeLessThan(side.bezelY);
    expect(turned.left + turned.width / 2).toBeCloseTo(0.5, 5);
  });

  it.each(IPHONES)("draws %s as an iPhone, an island only on those that have one", (name, w, h, island) => {
    const body = bodyOf("ios", name, { width: w, height: h });
    expect(body).toMatchObject({ kind: "phone", form: "iphone" });
    expect(body?.kind === "phone" && body.island !== undefined).toBe(island);
    expect(body?.kind === "phone" && body.lens).toBeFalsy();
  });

  it("draws the Duo as a Duo, shut, half open, open and as a laptop", () => {
    const body = bodyOf("ios", "iPhone Duo", cover) as Body;
    expect(body.kind).toBe("duo");
    expect(poseOf(body, "closed", "portrait", cover).panel).toBe("cover");
    for (const fold of ["half-open", "open"]) expect(poseOf(body, fold, "portrait", inner).panel).toBe("inner");
    expect(poseOf(body, "laptop", "landscape_left", turn(inner)).laptop).toBe(true);
    // The cover's corners stay square on the hinge's side.
    const f = flatOf(body, poseOf(body, "closed", "portrait", cover));
    expect(f.outer[0]).toBeLessThan(f.outer[1]);
  });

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

describe("poseOf", () => {
  it("stands a Duo by what its picture shows: the cover shut, the inner open, half open as a book, on its side as a laptop", () => {
    expect(poseOf(duo, "closed", "portrait", cover)).toEqual({ hinge: 0, panel: "cover", roll: 0, laptop: false });
    expect(poseOf(duo, "open", "portrait", inner)).toEqual({ hinge: 180, panel: "inner", roll: 0, laptop: false });
    expect(poseOf(duo, "half-open", "portrait", inner)).toEqual({ hinge: HALF_OPEN, panel: "inner", roll: 0, laptop: false });
    expect(poseOf(duo, "laptop", "landscape_left", turn(inner))).toEqual({ hinge: HALF_OPEN, panel: "inner", roll: 90, laptop: true });
  });

  it("believes the picture over a fold or a turn that came a moment before it", () => {
    // The session says open; the frame still shows the cover.
    expect(poseOf(duo, "open", "portrait", cover).panel).toBe("cover");
    // It says turned; the frame still stands.
    expect(poseOf(duo, "closed", "landscape_left", cover).roll).toBe(0);
    // It says upright; the frame lies on its side.
    expect(poseOf(duo, "closed", "portrait", turn(cover)).roll).toBe(90);
    expect(poseOf(duo, "closed", "landscape_right", turn(cover)).roll).toBe(-90);
  });

  it("goes by the fold and the turn before the first picture", () => {
    expect(poseOf(duo, undefined, undefined, undefined).panel).toBe("cover");
    expect(poseOf(duo, "open", "landscape_right", undefined)).toMatchObject({ panel: "inner", roll: -90 });
  });

  it("turns an iPhone with its picture", () => {
    const pro = bodyOf("ios", "iPhone 17 Pro", undefined) as Body;
    expect(poseOf(pro, undefined, "portrait", { width: 1206, height: 2622 }).roll).toBe(0);
    expect(poseOf(pro, undefined, "landscape_left", { width: 2622, height: 1206 }).roll).toBe(90);
    expect(poseOf(pro, undefined, "portrait_upside_down", { width: 1206, height: 2622 }).roll).toBe(180);
  });
});

describe("where the picture lies", () => {
  it("fills the display corner to corner, upright or turned", () => {
    const panel = { width: 60, height: 120 };
    expect(uvOf(-30, 60, panel, 0)).toEqual([0, 1]);
    expect(uvOf(30, -60, panel, 0)).toEqual([1, 0]);
    // Turned a quarter anticlockwise: the device's top left is the picture's bottom left.
    expect(uvOf(-30, 60, panel, 90)).toEqual([0, 0]);
    expect(uvOf(30, 60, panel, -90)).toEqual([1, 0]);
  });

  it("is the picture's own shape: the shown display matches it, so nothing is letterboxed", () => {
    const pose = poseOf(duo, "laptop", "landscape_left", turn(inner));
    const shown = shownPanel(duo, pose);
    expect(shown.width / shown.height).toBeCloseTo(DUO_INNER_PX.height / DUO_INNER_PX.width, 2);
    const f = flatOf(duo, pose);
    expect(f.screenAspect).toBeCloseTo(DUO_INNER_PX.height / DUO_INNER_PX.width, 2);
    expect(f.crease).toBe("across");
    expect(flatOf(duo, poseOf(duo, "open", "portrait", inner)).crease).toBe("down");
  });

  it("turns the corners and the island with the device", () => {
    expect(radiiShown({ width: 1, height: 2, radii: [1, 2, 3, 4] }, 90)).toEqual([2, 3, 4, 1]);
    expect(radiiShown({ width: 1, height: 2, radii: [1, 2, 3, 4] }, -90)).toEqual([4, 1, 2, 3]);
    expect(radiiShown({ width: 1, height: 2, radii: [1, 2, 3, 4] }, 180)).toEqual([3, 4, 1, 2]);
    // An island at the display's top, the device turned its top to the left: along the left edge.
    const at = placeShown({ x: 0, y: 50, width: 20, height: 6 }, { width: 60, height: 120 }, 90);
    expect(at.left).toBeCloseTo(7 / 120, 5);
    expect(at.top).toBeCloseTo(0.5 - 10 / 60, 5);
    expect(at.width).toBeCloseTo(6 / 120, 5);
    expect(at.height).toBeCloseTo(20 / 60, 5);
  });

  it("marks the cover's camera only on the cover", () => {
    expect(flatOf(duo, poseOf(duo, "closed", "portrait", cover)).island).toBeDefined();
    expect(flatOf(duo, poseOf(duo, "open", "portrait", inner)).island).toBeUndefined();
  });
});

describe("the toolbar's groups", () => {
  it("shows home and rotate, the look with More behind it, and a Duo's postures, only what the machine says works", () => {
    const ios = ["rotate_left", "rotate_right", "shake", "home", "lock", "appearance", "text_size", "screenshot", "location", "fold"];
    expect(railOf(ios, ["closed", "half-open", "open", "laptop"])).toEqual({
      buttons: ["home", "rotate_left"],
      look: ["appearance", "text_size", "screenshot"],
      more: ["rotate_right", "lock", "shake", "location"],
      postures: ["closed", "half-open", "open", "laptop"],
    });
    expect(railOf(["rotate_left", "home", "back", "screenshot"], undefined)).toEqual({ buttons: ["home", "rotate_left"], look: ["screenshot"], more: ["back"], postures: [] });
    expect(railOf(["home"], ["closed", "flat"]).postures).toEqual([]);
  });

  it("names a text size, and none before it is read", () => {
    expect(textSizeWord("large")).toBe("Large (default)");
    expect(textSizeWord(undefined)).toBe("Text size");
  });
});

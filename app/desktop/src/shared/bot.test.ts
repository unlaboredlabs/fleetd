import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { botLookOf } from "./contracts";
import { SHARED_DEFS, selfContained } from "./contracts/schema/defs";
import { advanceRig, bodyOf, BOT_STATES, CROP, DIM, drawnAt, frameOf, GLOW, isAwake, LIFT, LOW, MOODS, moment, newRig, BODY, BOT_BODIES, REACH, BOT_COLORS, BOT_PAINT, BOT_SHAPES, colorOf, paintOf, shapeOf, setRigState, STEP, traceEyes, UP, type BotState, type Rig } from "./bot";

const readSchema = (file: string) => JSON.parse(readFileSync(join(__dirname, "contracts/schema", file), "utf8")) as object;
/** ProjectSummary.json joined to the shared defs it reaches (schema/defs.json). */
const projectSummary = () => selfContained(readSchema("ProjectSummary.json"), readSchema(SHARED_DEFS)) as { $defs: { BotShape: { enum: string[] }; BotColor: { enum: string[] } } };

/** WCAG's contrast ratio of two "#rrggbb". */
const contrast = (a: string, b: string): number => {
  const lum = (hex: string) => {
    const n = Number.parseInt(hex.slice(1), 16);
    const [r, g, bl] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

const run = (r: Rig, seconds: number, calm = false, each?: (r: Rig) => void) => {
  for (let i = 0; i < Math.round(seconds / STEP); i++) {
    advanceRig(r, STEP, calm);
    each?.(r);
  }
};

/** The largest change of any channel in one step, over `seconds`. */
const largestStep = (r: Rig, seconds: number): number => {
  let most = 0;
  let before = r.x.slice();
  run(r, seconds, false, (x) => {
    for (let i = 0; i < x.x.length; i++) most = Math.max(most, Math.abs((x.x[i] ?? 0) - (before[i] ?? 0)));
    before = x.x.slice();
  });
  return most;
};

describe("the bot", () => {
  it("paints each color, light and dark, as hex, its eyes legible and its body clear of the ground", () => {
    expect(Object.keys(BOT_PAINT)).toEqual([...BOT_COLORS]);
    for (const c of BOT_COLORS) {
      for (const [p, ground] of [[BOT_PAINT[c].light, "#ffffff"], [BOT_PAINT[c].dark, "#1c1c1b"]] as const) {
        for (const v of Object.values(p)) if (typeof v === "string") expect(v).toMatch(/^#[0-9a-f]{6}$/);
        expect(contrast(p.body, p.eye), `${c}'s eyes`).toBeGreaterThan(3.3);
        expect(contrast(p.body, ground), `${c} on its ground`).toBeGreaterThan(1.9);
      }
    }
  });

  it("paints grey for no color and for one it doesn't know, and each earlier name as the color it became", () => {
    expect(paintOf(undefined, false)).toBe(BOT_PAINT.grey.light);
    expect(paintOf("neon", true)).toBe(BOT_PAINT.grey.dark);
    expect(paintOf("green", true)).toBe(BOT_PAINT.green.dark);
    // Today's eight keep their pick: four by name, the others as the nearest of the palette.
    expect(["slate", "mono", "blue", "lilac", "coral", "amber", "sage", "teal"].map(colorOf)).toEqual(["grey", "mono", "blue", "purple", "red", "amber", "green", "teal"]);
    expect(paintOf("lilac", false)).toBe(BOT_PAINT.purple.light);
  });

  it("comes in the contracts' shapes, each its own body, and wears Pebble for none or one it doesn't know", () => {
    expect([...BOT_SHAPES]).toEqual(projectSummary().$defs.BotShape.enum);
    expect(Object.keys(BOT_BODIES)).toEqual([...BOT_SHAPES]);
    expect(new Set(Object.values(BOT_BODIES)).size).toBe(BOT_SHAPES.length);
    expect(BOT_BODIES.pebble).toBe(BODY);
    for (const d of Object.values(BOT_BODIES)) expect(d).toMatch(/^M[\d. C]+Z$/u);
    expect([undefined, "ghost", "dragon"].map(shapeOf)).toEqual(["pebble", "ghost", "pebble"]);
  });

  it("keeps every body, in every state, within the room whatever draws it leaves past its crop (REACH)", () => {
    const lo = { x: CROP.x - REACH, y: CROP.y - REACH };
    const hi = { x: CROP.x + CROP.w + REACH, y: CROP.y + CROP.w + REACH };
    for (const shape of BOT_SHAPES) {
      // Its points and curves' handles: the curves never leave their hull.
      const n = (BOT_BODIES[shape].match(/-?[\d.]+/gu) ?? []).map(Number);
      for (const state of BOT_STATES) {
        for (const box of [20, 112]) {
          const r = newRig(state, drawnAt(box), 7, box >= 80);
          let top = Infinity;
          run(r, 20, false, (x) => {
            const [a, b, c, d, e, f] = bodyOf(x);
            for (let i = 0; i + 1 < n.length; i += 2) {
              const px = a * (n[i] ?? 0) + c * (n[i + 1] ?? 0) + e;
              const py = b * (n[i] ?? 0) + d * (n[i + 1] ?? 0) + f;
              top = Math.min(top, py);
              if (px < lo.x || px > hi.x || py < lo.y || py > hi.y) throw new Error(`${shape} ${state} at ${String(box)} px reaches ${px.toFixed(1)}, ${py.toFixed(1)}`);
            }
          });
          expect(top, `${shape} ${state} at ${String(box)} px`).toBeGreaterThan(lo.y);
        }
      }
    }
  });

  it("gives a new bot a shape and color from its id: the same id the same look, and ids apart look apart", () => {
    expect(botLookOf("dcffccea-c5a7-40a6-940d-7f70239ffa22")).toEqual(botLookOf("dcffccea-c5a7-40a6-940d-7f70239ffa22"));
    const looks = Array.from({ length: 200 }, (_, i) => botLookOf(`project-${String(i)}`));
    expect(new Set(looks.map((l) => l.shape))).toEqual(new Set(BOT_SHAPES));
    expect(new Set(looks.map((l) => l.color))).toEqual(new Set(BOT_COLORS));
    expect(new Set(looks.map((l) => `${l.shape}/${l.color}`)).size).toBeGreaterThan(40);
  });

  it("offers the contracts' colors, in their order", () => {
    expect([...BOT_COLORS]).toEqual(projectSummary().$defs.BotColor.enum);
  });

  it("draws every state as a body and two closed eyes", () => {
    for (const s of BOT_STATES) {
      for (const size of [20, 36, 88]) {
        const f = frameOf(newRig(s, size, 1));
        expect(f.body.every(Number.isFinite)).toBe(true);
        for (const d of f.eyes) expect(d).toMatch(/^M[-\d.]+ [-\d.]+(C[-\d. ]+)+Z$/);
      }
    }
  });

  it("traces on a canvas the same eyes and body as its SVG frame", () => {
    const r = newRig("needs", 45, 5);
    run(r, 1.3);
    const f = frameOf(r);
    // A pen that writes what it's given as path data, to frameOf's 2 decimals.
    let d = "";
    const n = (v: number) => String(Math.round(v * 100) / 100);
    traceEyes(r, { moveTo: (x, y) => (d += `M${n(x)} ${n(y)}`), bezierCurveTo: (...v) => (d += `C${v.map(n).join(" ")}`), closePath: () => (d += "Z|") }, []);
    expect(d).toBe(`${f.eyes[0]}|${f.eyes[1]}|`);
    expect(bodyOf(r)).toEqual(f.body);
  });

  it("arrives settled in its state's pose", () => {
    const r = newRig("error", 36, 3);
    expect(r.x[DIM]).toBe(1);
    expect(r.x[UP]).toBeCloseTo(MOODS.error.pose[UP] ?? 0, 1);
    expect(newRig("done", 36, 3).x[LOW]).toBeCloseTo(MOODS.done.pose[LOW] ?? 0, 1);
    expect(newRig("needs", 36, 3).x[GLOW]).toBe(1);
  });

  it("blends a state change from where it is: no channel jumps, and its clock runs on", () => {
    const r = newRig("idle", 88, 5);
    run(r, 2.3);
    // A steady step's size, then switches mid-motion, one after another.
    const steady = largestStep(r, 2);
    const order: BotState[] = ["working", "needs", "error", "thinking", "done", "idle", "needs"];
    for (const s of order) {
      const t = r.t;
      const x = r.x.slice();
      setRigState(r, s, false);
      // Nothing moves in the switch itself.
      expect(r.x).toEqual(x);
      expect(r.t).toBe(t);
      expect(largestStep(r, 0.4 + (order.indexOf(s) % 3) * 0.3)).toBeLessThan(Math.max(steady, 0.02) * 6);
    }
    // And it gets there.
    run(r, 4);
    expect(r.x[GLOW]).toBeGreaterThan(0.85);
  });

  it("nudges the body's speed on arriving, not its place", () => {
    const r = newRig("idle", 88, 9);
    const lift = r.x[LIFT] ?? 0;
    setRigState(r, "needs", false);
    expect(r.x[LIFT]).toBe(lift);
    expect(r.v[LIFT]).toBeGreaterThan(20);
  });

  it("with reduced motion, settles each state into a still pose in well under a second, without overshoot", () => {
    const r = newRig("idle", 36, 2);
    setRigState(r, "error", true);
    let most = 0;
    run(r, 0.6, true, (x) => (most = Math.max(most, x.x[DIM] ?? 0)));
    expect(most).toBeLessThanOrEqual(1 + 1e-9);
    expect(r.x[DIM]).toBeGreaterThan(0.99);
    const x = r.x.slice();
    expect(isAwake(r, true)).toBe(false);
    run(r, 3, true);
    for (let i = 0; i < x.length; i++) expect(r.x[i]).toBeCloseTo(x[i] ?? 0, 2);
  });

  it("sizes itself for lists by the size it's drawn at: larger eyes, 0.8 of the body's motion, no glow, a closed eye never a hole", () => {
    // Its box shows only the body, so a 16 px box draws it as a 20 px circle would, and a 36 px one above the line.
    expect(drawnAt(16)).toBe(20);
    expect(drawnAt(CROP.w)).toBe(100);
    const small = newRig("needs", drawnAt(16), 1);
    const large = newRig("needs", drawnAt(64), 1);
    expect(small.eyeK).toBeCloseTo(1.2);
    expect(large.eyeK).toBe(1);
    expect(small.B).toBeCloseTo(0.8);
    expect(frameOf(small).glow).toBe(0);
    expect(frameOf(large).glow).toBeGreaterThan(0.9);
    expect(newRig("needs", drawnAt(36), 1).glow).toBe(true);
    expect(newRig("needs", drawnAt(28), 1).glow).toBe(false);
    // Shut: in a 16 px box its line is still 1 px thick (5 units of the drawing).
    small.bk = 1;
    const ys = [...frameOf(small).eyes[0].matchAll(/ ([-\d.]+)(?=C|Z)/g)].map((m) => Number(m[1]));
    expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThanOrEqual(4.5);
  });

  it("takes turns idle in a list: asleep between moments, awake in a live state or on its own", () => {
    const row = newRig("idle", 36, 4);
    expect(isAwake(row, false)).toBe(false);
    moment(row);
    expect(isAwake(row, false)).toBe(true);
    run(row, 4);
    expect(isAwake(row, false)).toBe(false);
    setRigState(row, "working", false);
    run(row, 5);
    expect(isAwake(row, false)).toBe(true);
    setRigState(row, "idle", false);
    run(row, 3);
    expect(isAwake(row, false)).toBe(false);
    expect(isAwake(newRig("idle", 88, 4), false)).toBe(true);
  });

  it("blinks on its own when alive, and a done bot's smiling eyes don't", () => {
    const shut = (s: BotState) => {
      const r = newRig(s, 88, 11);
      let n = 0;
      let was = false;
      run(r, 30, false, (x) => {
        const now = x.bk > 0.5;
        if (now && !was) n++;
        was = now;
      });
      return n;
    };
    expect(shut("idle")).toBeGreaterThanOrEqual(4);
    expect(shut("done")).toBe(0);
  });
});

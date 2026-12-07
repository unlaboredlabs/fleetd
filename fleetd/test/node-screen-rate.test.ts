// A screen's picture as its encoder takes it (NV12, only what changed converted again) and the fixed rules its frame
// rate follows: src/node/screen/nv12.ts, src/node/screen/live.ts.
import { expect, test } from "bun:test";
import { Nv12 } from "../src/node/screen/nv12.ts";

/** A BGRA screen of one colour ([r, g, b]). */
const screen = (w: number, h: number, [r, g, b]: number[]) => {
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) out.set([b!, g!, r!, 255], i * 4);
  return out;
};

test("NV12 is BT.601 limited range, as ffmpeg's own conversion makes it, at the screen's size cut to even", () => {
  const nv12 = new Nv12();
  const yuv = (rgb: number[]) => {
    const p = nv12.update(screen(5, 3, rgb), 5, 3);
    return [p[0], p[nv12.width * nv12.height], p[nv12.width * nv12.height + 1]];
  };
  expect(yuv([0, 0, 0])).toEqual([16, 128, 128]);
  expect(yuv([255, 255, 255])).toEqual([235, 128, 128]);
  expect(yuv([255, 0, 0])).toEqual([82, 90, 240]);
  expect([nv12.width, nv12.height]).toEqual([4, 2]);
  expect(nv12.data.length).toBe((4 * 2 * 3) / 2);
});

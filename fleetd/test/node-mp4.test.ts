// The screen video's MP4 writer (src/node/screen/mp4.ts): what it writes, frame for frame, and a file a stopped node left
// going on where it ended.
import { afterEach, expect, test } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fragment, lengthPrefixed, Mp4Writer, resumeAt } from "../src/node/screen/mp4.ts";
import { tempHome } from "./helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const SPS = [0x67, 0x4d, 0x00, 0x1f, 0xaa];
const PPS = [0x68, 0xee, 0x3c];
const au = (key: boolean, n: number) => Uint8Array.from([...(key ? [0, 0, 0, 1, ...SPS, 0, 0, 1, ...PPS] : []), 0, 0, 0, 1, key ? 0x65 : 0x41, n]);

test("a file cut short mid-fragment goes on from its last whole one", () => {
  const home = tempHome();
  cleanups.push(home.done);
  const path = join(home.dir, "video.mp4");
  writeFileSync(path, "");
  const w = new Mp4Writer((b) => appendFileSync(path, b));
  w.frame({ data: au(true, 1), key: true, atMs: 0, size: [640, 1386] });
  w.frame({ data: au(false, 2), key: false, atMs: 40, size: [640, 1386] });
  w.end(80);
  const whole = readFileSync(path).length;
  // The node stopped while writing the next: half a moof.
  appendFileSync(path, fragment(3, 80, 40, false, lengthPrefixed(au(false, 3))).subarray(0, 30));
  expect(resumeAt(path)).toEqual({ sequence: 2, endMs: 80, bytes: whole });
  expect(resumeAt(join(home.dir, "none.mp4"))).toBeUndefined();
});

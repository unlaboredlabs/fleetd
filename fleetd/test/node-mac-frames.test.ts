// fleetd-frames' side in the node (src/node/screen/mac_frames.ts): its frames read off stdout however the chunks cut
// them, and the helper built once with a stand-in swiftc. The Swift itself runs only on a Mac (bench/screens/mac.ts).
import { afterEach, expect, test } from "bun:test";
import { FrameReader, type MacFrame } from "../src/node/screen/mac_frames.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

/** One frame as fleetd-frames writes it. */
function framed(kind: 1 | 2 | 3, key: boolean, screen: [number, number], picture: [number, number], seq: number, data: number[]): Uint8Array {
  const out = new Uint8Array(28 + data.length);
  const v = new DataView(out.buffer);
  out[0] = kind;
  out[1] = key ? 1 : 0;
  [screen[0], screen[1], picture[0], picture[1], data.length, seq].forEach((n, i) => v.setUint32(4 + i * 4, n, true));
  out.set(data, 28);
  return out;
}

test("frames come whole however stdout cuts them: across chunks, several in one", () => {
  const seen: MacFrame[] = [];
  const r = new FrameReader((f) => seen.push({ ...f, data: Uint8Array.from(f.data) }));
  const a = framed(1, true, [1206, 2622], [588, 1280], 1, [0xff, 0xd8, 1, 2, 0xff, 0xd9]);
  const b = framed(2, false, [1920, 1080], [1280, 720], 2, Array.from({ length: 300 }, (_, i) => i & 0xff));
  const c = framed(2, true, [1920, 1080], [1280, 720], 3, [0, 0, 0, 1, 0x67]);
  const all = Uint8Array.from([...a, ...b, ...c]);
  // A byte at a time through the first header, then the rest in uneven pieces.
  for (let i = 0; i < 10; i++) r.push(all.subarray(i, i + 1));
  r.push(all.subarray(10, 40));
  r.push(all.subarray(40, 200));
  expect(seen.length).toBe(1);
  r.push(all.subarray(200));
  expect(seen.map((f) => [f.kind, f.key, f.screen, f.picture, f.seq, f.data.length])).toEqual([
    ["jpeg", true, [1206, 2622], [588, 1280], 1, 6],
    ["h264", false, [1920, 1080], [1280, 720], 2, 300],
    ["h264", true, [1920, 1080], [1280, 720], 3, 5],
  ]);
  expect([...seen[1]!.data.subarray(0, 4)]).toEqual([0, 1, 2, 3]);
  expect(() => r.push(framed(1, true, [1, 1], [1, 1], 4, []).fill(7, 0, 1))).toThrow("of kind 7");
});

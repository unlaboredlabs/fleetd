// x264 for live views without a hardware encoder (src/node/screen/x264.ts): its FLV read into Annex B frames however
// the chunks cut it, and, where the pinned ffmpeg is at hand, a real encoder's frames.
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { FlvReader, KEY_EVERY, paramSets, X264, type Encoded } from "../src/node/screen/x264.ts";
import { Mp4Sink } from "../src/node/browser/record.ts";
import { tempHome } from "./helpers.ts";

/** An FLV as ffmpeg writes it: header, then tags (11-byte header, data, previous tag size). */
function flv(tags: { type: number; data: number[] }[]): Uint8Array {
  const out = [0x46, 0x4c, 0x56, 1, 1, 0, 0, 0, 9, 0, 0, 0, 0];
  for (const t of tags) {
    const n = t.data.length;
    out.push(t.type, (n >> 16) & 255, (n >> 8) & 255, n & 255, 0, 0, 0, 0, 0, 0, 0, ...t.data, 0, 0, (n + 11) >> 8, (n + 11) & 255);
  }
  return Uint8Array.from(out);
}

const SPS = [0x67, 0x64, 0x00, 0x28];
const PPS = [0x68, 0xee];
const record = [1, 0x64, 0, 0x28, 0xff, 0xe1, 0, SPS.length, ...SPS, 1, 0, PPS.length, ...PPS];

test("FLV's video tags come out as Annex B access units, the parameter sets before each keyframe, however the chunks fall", () => {
  expect(paramSets(Uint8Array.from(record)).map((p) => [...p])).toEqual([SPS, PPS]);
  const frames: Encoded[] = [];
  const r = new FlvReader((f) => frames.push({ data: Uint8Array.from(f.data), key: f.key }));
  const stream = flv([
    { type: 18, data: [2, 0, 4] },
    { type: 9, data: [0x17, 0, 0, 0, 0, ...record] },
    { type: 9, data: [0x17, 1, 0, 0, 0, 0, 0, 0, 2, 0x65, 0x88] },
    { type: 9, data: [0x27, 1, 0, 0, 0, 0, 0, 0, 2, 0x41, 0x9a, 0, 0, 0, 1, 0x41] },
  ]);
  for (let i = 0; i < stream.length; i += 7) r.push(stream.subarray(i, i + 7));
  expect(frames.map((f) => [f.key, [...f.data]])).toEqual([
    [true, [0, 0, 0, 1, ...SPS, 0, 0, 0, 1, ...PPS, 0, 0, 0, 1, 0x65, 0x88]],
    [false, [0, 0, 0, 1, 0x41, 0x9a, 0, 0, 0, 1, 0x41]],
  ]);
  expect(() => new FlvReader(() => {}).push(new Uint8Array(13))).toThrow("not FLV");
});

// The pinned ffmpeg, where a node has fetched it (Android's, the same file) or $FLEETD_TEST_FFMPEG names it: a real
// encoder, one frame out per frame in.
const ffmpeg = process.env.FLEETD_TEST_FFMPEG ?? join(process.env.HOME ?? "", ".fleetd/node/device/ffmpeg/ffmpeg-6.0.1-amd64-static/ffmpeg");
test.skipIf(!existsSync(ffmpeg))("a real x264's frames copied into an MP4 play back whole, at the times they were put, a keyframe each KEY_EVERY frames", async () => {
  const home = tempHome();
  const out = join(home.dir, "video.mp4");
  const sink = new Mp4Sink(ffmpeg, out);
  let n = 0;
  const keys: number[] = [];
  const x = new X264(ffmpeg, { raw: [64, 48] }, 500, (f, atMs) => {
    if (f.key) keys.push(n);
    n++;
    sink.frame(f.data, f.key, [64, 48], atMs);
  });
  // A screen that changes a little each frame (no scene cut): only the keyframe interval makes keyframes.
  const screen = new Uint8Array(64 * 48 * 4);
  const count = 2 * KEY_EVERY + 1;
  for (let i = 0; i < count; i++) {
    screen.fill(128);
    screen.fill(255, (i % 48) * 64 * 4, ((i % 48) + 1) * 64 * 4);
    x.put(screen, i * 10);
    const deadline = Date.now() + 5_000;
    while (n <= i && Date.now() < deadline) await Bun.sleep(1);
  }
  x.stop();
  expect(await sink.finish(count * 10 + 1_000)).toBeUndefined();
  // Decoded again: every frame, the last shown until the end, and a keyframe to seek to each KEY_EVERY frames.
  const decoded = (extra: string[]) =>
    Bun.spawnSync([ffmpeg, "-v", "error", ...extra, "-i", out, "-fps_mode", "passthrough", "-f", "framemd5", "-"], { stdout: "pipe" })
      .stdout.toString()
      .split("\n")
      .filter((l) => /^0,/.test(l)).length;
  expect(decoded([])).toBe(count);
  expect(keys[0]).toBe(0);
  expect(Math.max(...keys.slice(1).map((k, i) => k - keys[i]!), count - keys.at(-1)!)).toBeLessThanOrEqual(KEY_EVERY);
  expect(decoded(["-skip_frame", "nokey"])).toBe(keys.length);
  const info = Bun.spawnSync([ffmpeg, "-i", out], { stderr: "pipe" }).stderr.toString();
  expect(info).toContain("Video: h264");
  expect(info).toMatch(/Duration: 00:00:04\.0/);
  home.done();
});

import { describe, expect, it } from "vitest";
import { chunkData, readMp4, shownAt, type Track } from "./mp4";
import { type Decoder, type Picture, Replay } from "./player";

// An MP4 as the node writes one (fleetd/src/node/screen/mp4.ts): ftyp, a moov with an avc3 entry, then a moof + mdat a
// frame, timed in ms. Built here box by box, so the reader is held to the layout, not to the writer's code.
const box = (type: string, ...parts: number[][]): number[] => {
  const body = parts.flat();
  const size = 8 + body.length;
  return [(size >>> 24) & 255, (size >>> 16) & 255, (size >>> 8) & 255, size & 255, ...Array.from(new TextEncoder().encode(type)), ...body];
};
const u16 = (n: number) => [(n >> 8) & 255, n & 255];
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u64 = (n: number) => [...u32(Math.floor(n / 2 ** 32)), ...u32(n >>> 0)];
const full = (type: string, version: number, flags: number, ...parts: number[][]) => box(type, [version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255], ...parts);
const zeros = (n: number) => new Array<number>(n).fill(0);

function nodeMp4(frames: { at: number; ms: number; key: boolean; byte: number }[], size: [number, number] = [1600, 1126]): Uint8Array {
  const avcC = box("avcC", [1, 0x4d, 0, 0x1f, 0xff, 0xe0, 0]);
  const avc3 = box("avc3", zeros(6), u16(1), zeros(16), u16(size[0]), u16(size[1]), u32(0x00480000), u32(0x00480000), zeros(4), u16(1), zeros(32), u16(0x18), u16(0xffff), avcC);
  const stbl = box("stbl", full("stsd", 0, 0, u32(1), avc3), full("stts", 0, 0, u32(0)), full("stsc", 0, 0, u32(0)), full("stsz", 0, 0, u32(0), u32(0)), full("stco", 0, 0, u32(0)));
  const mdia = box("mdia", full("mdhd", 0, 0, u32(0), u32(0), u32(1000), u32(0), u16(0x55c4), u16(0)), full("hdlr", 0, 0, u32(0), Array.from(new TextEncoder().encode("vide")), zeros(12), [0]), box("minf", stbl));
  const tkhd = full("tkhd", 0, 3, u32(0), u32(0), u32(1), u32(0), u32(0), zeros(52), u32(size[0] << 16), u32(size[1] << 16));
  const out = [...box("ftyp", Array.from(new TextEncoder().encode("iso6")), u32(0)), ...box("moov", full("mvhd", 0, 0, zeros(96)), box("trak", tkhd, mdia), box("mvex", full("trex", 0, 0, u32(1), u32(1), u32(0), u32(0), u32(0))))];
  frames.forEach((f, i) => {
    // One NAL unit: a slice whose one byte names the frame.
    const sample = [0, 0, 0, 2, f.key ? 0x65 : 0x41, f.byte];
    const traf = (offset: number) => box("traf", full("tfhd", 0, 0x020000, u32(1)), full("tfdt", 1, 0, u64(f.at)), full("trun", 0, 0x701, u32(1), u32(offset), u32(f.ms), u32(sample.length), u32(f.key ? 0x02000000 : 0x01010000)));
    const moof = (offset: number) => box("moof", full("mfhd", 0, 0, u32(i + 1)), traf(offset));
    out.push(...moof(moof(0).length + 8), ...box("mdat", sample));
  });
  return Uint8Array.from(out);
}

/** A decoder stand-in: each chunk a picture at its time as soon as it is fed (as a low-latency decoder gives them),
 * and what it was given kept. */
function fakeDecoder() {
  const fed: { type: string; timestamp: number; first: number }[] = [];
  let output: (p: Picture) => void = () => {};
  let pending: { timestamp: number }[] = [];
  const decoder: Decoder = {
    decodeQueueSize: 0,
    state: "unconfigured",
    configure() {
      (decoder as { state: string }).state = "configured";
    },
    decode(c) {
      fed.push({ type: c.type, timestamp: c.timestamp, first: c.data[5] ?? -1 });
      pending.push({ timestamp: c.timestamp });
      drain();
    },
    flush() {
      drain();
      return Promise.resolve();
    },
    reset() {
      pending = [];
    },
    close() {},
  };
  const drain = () => {
    const now = pending;
    pending = [];
    for (const p of now) output({ timestamp: p.timestamp, displayWidth: 1600, displayHeight: 1126, close() {} });
  };
  return { decoder, fed, drain, make: (out: (p: Picture) => void) => ((output = out), decoder) };
}

/** A page's clock and animation frames, both moved by the test. */
function fakePage() {
  let now = 0;
  let frames: (() => void)[] = [];
  return {
    now: () => now,
    frame: (fn: () => void) => void frames.push(fn),
    advance(ms: number, step = 16) {
      for (let t = 0; t < ms; t += step) {
        now += step;
        const run = frames;
        frames = [];
        for (const fn of run) fn();
      }
    },
  };
}

const FRAMES = [
  { at: 500, ms: 40, key: true, byte: 1 },
  { at: 540, ms: 40, key: false, byte: 2 },
  { at: 580, ms: 1_420, key: false, byte: 3 },
  { at: 2_000, ms: 40, key: true, byte: 4 },
  { at: 2_040, ms: 40, key: false, byte: 5 },
  { at: 2_080, ms: 40, key: false, byte: 6 },
  { at: 2_120, ms: 2_880, key: false, byte: 7 },
];

describe("a recording's MP4", () => {
  it("reads the node's fragments as samples on the screen's clock, keyframes marked, Annex B for avc3", () => {
    const file = nodeMp4(FRAMES);
    const track = readMp4(file) as Track;
    expect(track.codec).toBe("avc3.4d001f");
    expect(track.description).toBeUndefined();
    expect([track.width, track.height]).toEqual([1600, 1126]);
    expect(track.samples.map((s) => [s.dts, s.pts, s.key])).toEqual(FRAMES.map((f) => [f.at, f.at, f.key]));
    expect(track.endMs).toBeGreaterThan(2_120);
    expect([...chunkData(file, track, track.samples[1] ?? track.samples[0] ?? { dts: 0, pts: 0, key: false, offset: 0, size: 0 })]).toEqual([0, 0, 0, 1, 0x41, 2]);
  });

  it("stops at a fragment cut short: the frames before it play", () => {
    const file = nodeMp4(FRAMES);
    const track = readMp4(file.subarray(0, file.length - 3)) as Track;
    expect(track.samples.length).toBe(FRAMES.length - 1);
  });

  it("finds the picture shown at a time and the keyframe its decode starts from", () => {
    const track = readMp4(nodeMp4(FRAMES)) as Track;
    expect(shownAt(track.samples, 2_090)).toEqual({ shown: 5, from: 3, pts: 2_080 });
    expect(shownAt(track.samples, 1_000)).toEqual({ shown: 2, from: 0, pts: 580 });
    // Before the first picture: the first.
    expect(shownAt(track.samples, 0)).toEqual({ shown: 0, from: 0, pts: 500 });
  });
});

describe("the screen player's replay", () => {
  const setup = () => {
    const file = nodeMp4(FRAMES);
    const track = readMp4(file) as Track;
    const dec = fakeDecoder();
    const page = fakePage();
    const drawn: number[] = [];
    const times: number[] = [];
    const replay = new Replay(file, track, { draw: () => {} }, { onDraw: (pts) => drawn.push(pts), onTime: (t) => times.push(t) }, { make: dec.make, now: page.now, frame: page.frame });
    return { replay, dec, page, drawn, times };
  };

  it("seeks paused to the picture shown then, decoded from the keyframe before, drawing none on the way", async () => {
    const { replay, dec, drawn } = setup();
    replay.seek(2_100);
    await Promise.resolve();
    await Promise.resolve();
    // Decoded from the keyframe at 2 000: 4, 5, 6 (and 7, past it, while it might reorder); only 6 drawn.
    expect(dec.fed.map((f) => f.first)).toEqual([4, 5, 6]);
    expect(dec.fed[0]?.type).toBe("key");
    expect(drawn).toEqual([2_080]);
  });

  it("plays every picture in order at 1×, then at 4× without decoding anything again, and a seek while playing jumps straight to its picture", async () => {
    const { replay, dec, page, drawn } = setup();
    replay.seek(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(drawn).toEqual([500]);
    replay.play();
    page.advance(700);
    expect(drawn).toEqual([500, 540, 580]);
    const fedBefore = dec.fed.length;
    replay.speed(4);
    page.advance(400);
    // 4× from ~730: past 2 000 within 400 ms, in order (two pictures due in one animation frame show the newer), every
    // one decoded once: the change of speed fed nothing twice.
    expect(drawn.slice(3).at(-1)).toBe(2_120);
    expect(drawn).toEqual([...drawn].sort((a, b) => a - b));
    // (The first, decoded for the paused picture, again as play starts from its keyframe.)
    expect(dec.fed.map((f) => f.first)).toEqual([1, 1, 2, 3, 4, 5, 6, 7]);
    expect(fedBefore).toBeLessThanOrEqual(5);
    // Back to 600 while playing: decoded again from the keyframe at 500, only the picture at 580 on.
    drawn.length = 0;
    replay.seek(600);
    page.advance(32);
    expect(drawn).toEqual([580]);
    // Never a picture from before the time asked for.
    expect(drawn.every((p) => p >= 580)).toBe(true);
  });

  it("plays the part of its file that has come, waits at its end playing, and plays on into the rest as it comes", async () => {
    const whole = nodeMp4(FRAMES);
    // The first three frames' fragments, as the first piece brings them.
    const cut = readMp4(whole) as Track;
    const part = whole.subarray(0, (cut.samples[3]?.offset ?? 0) - 1);
    const first = readMp4(part) as Track;
    expect(first.samples).toHaveLength(3);
    const dec = fakeDecoder();
    const page = fakePage();
    const drawn: number[] = [];
    let ended = 0;
    const replay = new Replay(part, first, { draw: () => {} }, { onDraw: (pts) => drawn.push(pts), onEnd: () => (ended += 1) }, { make: dec.make, now: page.now, frame: page.frame }, false);
    replay.seek(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(drawn).toEqual([500]);
    replay.play();
    page.advance(3_000);
    // At the end of what is here: still playing, not ended, its clock held there.
    expect(replay.playing()).toBe(true);
    expect(ended).toBe(0);
    expect(replay.time()).toBe(first.endMs);
    expect(drawn).toEqual([500, 540, 580]);
    // The rest comes: it plays on from there, every picture once, in order, to the end.
    replay.grow(whole, readMp4(whole) as Track, true);
    page.advance(4_000);
    expect(drawn).toEqual([500, 540, 580, 2_000, 2_040, 2_080, 2_120]);
    expect(ended).toBe(1);
    expect(replay.playing()).toBe(false);
  });

  it("shows a paused seek past what has come once it comes", async () => {
    const whole = nodeMp4(FRAMES);
    const cut = readMp4(whole) as Track;
    const part = whole.subarray(0, (cut.samples[3]?.offset ?? 0) - 1);
    const dec = fakeDecoder();
    const page = fakePage();
    const drawn: number[] = [];
    const replay = new Replay(part, readMp4(part) as Track, { draw: () => {} }, { onDraw: (pts) => drawn.push(pts) }, { make: dec.make, now: page.now, frame: page.frame }, false);
    replay.seek(2_090);
    await Promise.resolve();
    await Promise.resolve();
    // The newest picture there is for now.
    expect(drawn).toEqual([580]);
    replay.grow(whole, readMp4(whole) as Track, true);
    await Promise.resolve();
    await Promise.resolve();
    expect(drawn).toEqual([580, 2_080]);
  });

  it("plays from a seek past what has come, made while playing, once it comes", () => {
    const whole = nodeMp4(FRAMES);
    const cut = readMp4(whole) as Track;
    const part = whole.subarray(0, (cut.samples[3]?.offset ?? 0) - 1);
    const first = readMp4(part) as Track;
    const dec = fakeDecoder();
    const page = fakePage();
    const drawn: number[] = [];
    const replay = new Replay(part, first, { draw: () => {} }, { onDraw: (pts) => drawn.push(pts) }, { make: dec.make, now: page.now, frame: page.frame }, false);
    replay.play();
    page.advance(100);
    replay.seek(2_090);
    page.advance(500);
    // Held at the end of what is here, playing.
    expect(replay.playing()).toBe(true);
    expect(replay.time()).toBe(first.endMs);
    const before = drawn.length;
    replay.grow(whole, readMp4(whole) as Track, true);
    page.advance(16);
    // There, not on from where it waited: nothing between drawn.
    expect(replay.time()).toBeGreaterThanOrEqual(2_090);
    expect(drawn.slice(before).every((p) => p >= 2_080)).toBe(true);
    page.advance(100);
    expect(drawn.slice(before)).toContain(2_120);
  });

  it("past the end (a session longer than its video) shows its last picture, paused", async () => {
    const { replay, dec, page, drawn } = setup();
    replay.play();
    replay.seek(60_000);
    await Promise.resolve();
    await Promise.resolve();
    dec.drain();
    page.advance(16);
    expect(replay.playing()).toBe(false);
    expect(drawn.at(-1)).toBe(2_120);
  });

  it("never moves its clock back through a still stretch on a slow decoder: it waits only for a picture due, and plays on in real time", () => {
    // A screen still for 3 s between two runs of frames, on a decoder whose pictures come two animation frames late.
    const frames = [
      { at: 0, ms: 40, key: true, byte: 1 },
      { at: 40, ms: 40, key: false, byte: 2 },
      { at: 80, ms: 2_920, key: false, byte: 3 },
      { at: 3_000, ms: 40, key: false, byte: 4 },
      { at: 3_040, ms: 960, key: false, byte: 5 },
    ];
    const file = nodeMp4(frames);
    const track = readMp4(file) as Track;
    const page = fakePage();
    let output: (p: Picture) => void = () => {};
    const late: { timestamp: number; in: number }[] = [];
    const decoder: Decoder = {
      get decodeQueueSize() {
        return late.length;
      },
      state: "configured",
      configure() {},
      decode: (c) => void late.push({ timestamp: c.timestamp, in: 2 }),
      flush: () => Promise.resolve(),
      reset: () => void (late.length = 0),
      close() {},
    };
    // Each animation frame, the decoder's pictures a frame nearer; those due come out first.
    const frame = (fn: () => void) =>
      page.frame(() => {
        for (const l of [...late]) {
          l.in -= 1;
          if (l.in <= 0) {
            late.splice(late.indexOf(l), 1);
            output({ timestamp: l.timestamp, displayWidth: 1600, displayHeight: 1126, close() {} });
          }
        }
        fn();
      });
    const times: number[] = [];
    const replay = new Replay(file, track, { draw: () => {} }, { onTime: (t) => times.push(t) }, { make: (out) => ((output = out), decoder), now: page.now, frame });
    replay.play();
    page.advance(4_200);
    expect(times.every((t, i) => i === 0 || t >= (times[i - 1] ?? 0))).toBe(true);
    // Through to the end in about real time: never more than a few animation frames behind.
    expect(times.at(-1) ?? 0).toBeGreaterThanOrEqual(track.endMs - 1);
  });

  it("says when its frames don't decode, and a seek after that throws nothing on the closed decoder", () => {
    const file = nodeMp4(FRAMES);
    const track = readMp4(file) as Track;
    const page = fakePage();
    const errors: string[] = [];
    let state = "configured";
    let fail: (e: Error) => void = () => {};
    const decoder: Decoder = {
      decodeQueueSize: 0,
      get state() {
        return state;
      },
      configure() {
        if (state === "closed") throw new Error("configure on a closed decoder");
      },
      decode() {
        // WebCodecs closes the decoder and calls its error callback.
        state = "closed";
        fail(new Error("unsupported"));
      },
      flush: () => Promise.resolve(),
      reset() {},
      close() {},
    };
    const replay = new Replay(file, track, { draw: () => {} }, { onError: (why) => errors.push(why) }, { make: (_out, err) => ((fail = err), decoder), now: page.now, frame: page.frame });
    replay.seek(2_100);
    expect(errors).toEqual(["unsupported"]);
    expect(() => replay.seek(500)).not.toThrow();
    replay.play();
    expect(replay.playing()).toBe(false);
  });

  it("feeds a paused seek a few chunks at a time, never the whole run from its keyframe at once", () => {
    const frames = Array.from({ length: 40 }, (_, i) => ({ at: i * 40, ms: 40, key: i === 0, byte: i }));
    const file = nodeMp4(frames);
    const track = readMp4(file) as Track;
    const page = fakePage();
    let queued = 0;
    let most = 0;
    const decoder: Decoder = {
      get decodeQueueSize() {
        return queued;
      },
      state: "configured",
      configure() {},
      decode() {
        queued += 1;
        most = Math.max(most, queued);
      },
      flush: () => Promise.resolve(),
      reset: () => void (queued = 0),
      close() {},
    };
    const replay = new Replay(file, track, { draw: () => {} }, {}, { make: () => decoder, now: page.now, frame: (fn) => page.frame(() => ((queued = 0), fn())) });
    replay.seek(1_500);
    page.advance(200);
    expect(most).toBeLessThanOrEqual(8);
  });
});


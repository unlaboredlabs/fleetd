// A recording's video read as it is wanted (stream.ts): the replay's requests before its first frame are one piece, the
// rest come a few at a time, in order, and what plays is only ever what has come from the start.
import { describe, expect, it } from "vitest";
import type { Call } from "../../../shared/contracts";
import { AT_ONCE, PIECE_BYTES, RETRY_MS, streamOf, VideoStream } from "./stream";

if (!("fromBase64" in Uint8Array)) {
  Object.defineProperty(Uint8Array, "fromBase64", { value: (b64: string) => new Uint8Array(Buffer.from(b64, "base64")), configurable: true });
}
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

/** A hub holding `file` in stored pieces of `stored` bytes, answering each read when the test says. */
function hub(file: Uint8Array, stored = PIECE_BYTES) {
  const asked: { offset: number; answer: () => void }[] = [];
  const call = ((tool: string, input: { offset?: number }) => {
    expect(tool).toBe("browser_recording_get");
    const offset = input.offset ?? 0;
    return new Promise((resolve) => {
      asked.push({
        offset,
        answer: () => {
          const end = Math.min(file.length, offset - (offset % stored) + stored, offset + PIECE_BYTES);
          resolve({ ok: true, output: { dataB64: b64(file.subarray(offset, end)), bytes: file.length, done: end >= file.length } });
        },
      });
    });
  }) as unknown as Call;
  return { call, asked };
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => i % 251);

describe("a recording's video as it comes", () => {
  it("asks only its first piece for a first picture, and nothing more until the rest is wanted", async () => {
    const file = bytes(PIECE_BYTES * 10 + 7);
    const { call, asked } = hub(file);
    const stream = new VideoStream(call, "B1", "video_mp4");
    const first = stream.first();
    void stream.first();
    expect(asked.map((a) => a.offset)).toEqual([0]);
    asked[0]?.answer();
    await first;
    expect(stream.read().file.length).toBe(PIECE_BYTES);
    expect(stream.read().bytes).toBe(file.length);
    expect(stream.read().done).toBe(false);
    await settle();
    expect(asked).toHaveLength(1);
  });

  it("reads the rest a few pieces at a time, in order, playing only what has come from the start", async () => {
    const file = bytes(PIECE_BYTES * 10 + 7);
    const { call, asked } = hub(file);
    const stream = new VideoStream(call, "B1", "video_mp4");
    stream.rest();
    asked[0]?.answer();
    await settle();
    // Never more than AT_ONCE at once, the earliest first.
    const first = Array.from({ length: AT_ONCE }, (_, i) => (i + 1) * PIECE_BYTES);
    expect(asked.slice(1).map((a) => a.offset)).toEqual(first);
    // A later piece first: nothing more plays until the one before it is here.
    asked[2]?.answer();
    await settle();
    expect(stream.read().file.length).toBe(PIECE_BYTES);
    asked[1]?.answer();
    await settle();
    expect(stream.read().file.length).toBe(PIECE_BYTES * 3);
    // Each answer frees a place for the next piece.
    expect(asked).toHaveLength(1 + AT_ONCE + 2);
    for (let i = 0; i < 20 && !stream.read().done; i++) {
      for (const a of asked.splice(0)) a.answer();
      await settle();
    }
    expect(stream.read().done).toBe(true);
    expect(Buffer.compare(stream.read().file, file)).toBe(0);
  });

  it("goes on where a store's shorter piece ended", async () => {
    const file = bytes(PIECE_BYTES * 2 + 100);
    // Stored in pieces of 300 KB: a read gives at most the rest of the piece it starts in.
    const { call, asked } = hub(file, 300 * 1024);
    const stream = new VideoStream(call, "B1", "video_mp4");
    stream.rest();
    const seen: number[] = [];
    for (let i = 0; i < 20 && !stream.read().done; i++) {
      for (const a of asked.splice(0)) {
        seen.push(a.offset);
        a.answer();
      }
      await settle();
    }
    expect(stream.read().done).toBe(true);
    expect(Buffer.compare(stream.read().file, file)).toBe(0);
    expect(seen.length).toBeLessThan(10);
  });

  it("asks a piece whose read fails again a few times, then says so, plays what came, and asks again from it on a retry", async () => {
    const file = bytes(PIECE_BYTES * 3 + 9);
    // Each read answered at once; those of the second piece fail until `healed`.
    let healed = false;
    const asked: number[] = [];
    const call = ((_tool: string, input: { offset?: number }) => {
      const offset = input.offset ?? 0;
      asked.push(offset);
      if (offset === PIECE_BYTES && !healed) return Promise.reject(new Error("The workspace didn't answer."));
      const end = Math.min(file.length, offset + PIECE_BYTES);
      return Promise.resolve({ ok: true, output: { dataB64: b64(file.subarray(offset, end)), bytes: file.length, done: end >= file.length } });
    }) as unknown as Call;
    const waited: number[] = [];
    const stream = new VideoStream(call, "B1", "video_mp4", 1, (ms) => {
      waited.push(ms);
      return Promise.resolve();
    });
    stream.rest();
    for (let i = 0; i < 5; i++) await settle();
    expect(asked.filter((x) => x === PIECE_BYTES)).toHaveLength(1 + RETRY_MS.length);
    expect(waited).toEqual(RETRY_MS);
    expect(stream.read().failed).toBe("The workspace didn't answer.");
    // What came before it still plays; nothing after it was asked.
    expect(stream.read().file.length).toBe(PIECE_BYTES);
    expect(asked).not.toContain(PIECE_BYTES * 2);
    healed = true;
    stream.read().retry?.();
    expect(stream.read().failed).toBeUndefined();
    for (let i = 0; i < 5; i++) await settle();
    expect(stream.read().done).toBe(true);
    expect(Buffer.compare(stream.read().file, file)).toBe(0);
    // The first piece was never asked again.
    expect(asked.filter((x) => x === 0)).toHaveLength(1);
  });

  it("reads on past a read that fails once", async () => {
    const file = bytes(PIECE_BYTES + 9);
    let failures = 1;
    const call = ((_tool: string, input: { offset?: number }) => {
      const offset = input.offset ?? 0;
      if (failures-- > 0) return Promise.resolve({ ok: false, error: { code: "failed", message: "busy" } });
      const end = Math.min(file.length, offset + PIECE_BYTES);
      return Promise.resolve({ ok: true, output: { dataB64: b64(file.subarray(offset, end)), bytes: file.length, done: end >= file.length } });
    }) as unknown as Call;
    const stream = new VideoStream(call, "B1", "video_mp4", AT_ONCE, () => Promise.resolve());
    stream.rest();
    for (let i = 0; i < 5; i++) await settle();
    expect(stream.read().failed).toBeUndefined();
    expect(stream.read().done).toBe(true);
  });

  it("asks a first piece that failed again when a view opens it again", async () => {
    let fail = true;
    const call = (() =>
      Promise.resolve(fail ? { ok: false, error: { code: "failed", message: "fleetd could not read B1's recording." } } : { ok: true, output: { dataB64: b64(bytes(10)), bytes: 10, done: true } })) as unknown as Call;
    const stream = new VideoStream(call, "B1", "video_mp4", AT_ONCE, () => Promise.resolve());
    await stream.first();
    expect(stream.read().failed).toBe("fleetd could not read B1's recording.");
    expect(stream.read().file.length).toBe(0);
    fail = false;
    stream.read().retry?.();
    await stream.first();
    expect(stream.read().failed).toBeUndefined();
    expect(stream.read().done).toBe(true);
  });

  it("holds only the first piece for a card's picture, and the whole file's room once the rest is wanted, as the same recording", async () => {
    const file = bytes(PIECE_BYTES * 40);
    const { call, asked } = hub(file);
    const stream = new VideoStream(call, "B1", "video_mp4");
    const source = stream.read().source;
    const first = stream.first();
    asked[0]?.answer();
    await first;
    expect(stream.size()).toBe(PIECE_BYTES);
    stream.rest();
    await settle();
    expect(stream.size()).toBe(file.length);
    expect(stream.read().source).toBe(source);
    expect(Buffer.compare(stream.read().file, file.subarray(0, PIECE_BYTES))).toBe(0);
  });

  it("keeps a recording's stream for the next view of it", () => {
    const { call } = hub(bytes(10));
    expect(streamOf(call, "B2", "video_mp4")).toBe(streamOf(call, "B2", "video_mp4"));
  });
});

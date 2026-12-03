// A recording's video read as it is wanted (stream.ts): the replay's requests before its first frame are one piece, the
// rest come a few at a time, in order, and what plays is only ever what has come from the start.
import { describe, expect, it } from "vitest";
import type { Call } from "../../../shared/contracts";
import { AT_ONCE, PIECE_BYTES, streamOf, VideoStream } from "./stream";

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

  it("says so when a piece can't be read, and a new stream asks again", async () => {
    const call = (() => Promise.resolve({ ok: false, error: { code: "failed", message: "fleetd could not read B1's recording." } })) as unknown as Call;
    const stream = streamOf(call, "B1", "video_mp4");
    await stream.first();
    expect(stream.read().failed).toBe("fleetd could not read B1's recording.");
    expect(streamOf(call, "B1", "video_mp4")).not.toBe(stream);
  });

  it("keeps a recording's stream for the next view of it", () => {
    const { call } = hub(bytes(10));
    expect(streamOf(call, "B2", "video_mp4")).toBe(streamOf(call, "B2", "video_mp4"));
  });
});

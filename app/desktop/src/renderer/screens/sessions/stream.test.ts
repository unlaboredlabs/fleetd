// A recording's video read as it is wanted (stream.ts): the replay's requests before its first frame are one piece, the
// rest come a few at a time, in order, and what plays is only ever what has come from the start.
import { describe, expect, it } from "vitest";
import type { Call } from "../../../shared/contracts";
import { AT_ONCE, PIECE_BYTES, VideoStream } from "./stream";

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
});

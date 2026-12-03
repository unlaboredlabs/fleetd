// A browser's WebM fed to Media Source as it comes (webm.ts): each stretch appended once the one before is in, in
// order, never a byte twice, and the stream ended once all of it is in.
import { describe, expect, it } from "vitest";
import { webmType, WebmFeed } from "./webm";

/** A Media Source and its one buffer, each append done when the test says. */
function fakes() {
  const appended: number[][] = [];
  let ended = 0;
  const on = new Map<string, () => void>();
  const bufferOn = new Map<string, () => void>();
  const buffer = {
    updating: false,
    addEventListener: (name: string, fn: () => void) => bufferOn.set(name, fn),
    appendBuffer(part: Uint8Array) {
      if (this.updating) throw new Error("still updating");
      appended.push([...part]);
      this.updating = true;
    },
  };
  const source = {
    readyState: "closed",
    addEventListener: (name: string, fn: () => void) => on.set(name, fn),
    addSourceBuffer: () => buffer,
    endOfStream: () => (ended += 1),
  };
  return {
    make: () => source as unknown as MediaSource,
    open() {
      source.readyState = "open";
      on.get("sourceopen")?.();
    },
    /** The append in progress is done. */
    done() {
      buffer.updating = false;
      bufferOn.get("updateend")?.();
    },
    appended,
    ended: () => ended,
  };
}

const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => i % 251);

describe("a WebM as it comes", () => {
  it("appends each stretch that came once the one before is in, in order, then ends the stream", () => {
    const f = fakes();
    const feed = new WebmFeed('video/webm; codecs="vp9"', () => undefined, f.make, () => "blob:x");
    expect(feed.url).toBe("blob:x");
    const file = bytes(30);
    // Its first piece before the source opens: appended once it does.
    feed.give(file.subarray(0, 10), false);
    expect(f.appended).toEqual([]);
    f.open();
    expect(f.appended).toEqual([[...file.subarray(0, 10)]]);
    // Two pieces come while the first is being appended: one stretch of both next.
    feed.give(file.subarray(0, 20), false);
    feed.give(file.subarray(0, 30), true);
    expect(f.appended).toHaveLength(1);
    f.done();
    expect(f.appended).toEqual([[...file.subarray(0, 10)], [...file.subarray(10, 30)]]);
    expect(f.ended()).toBe(0);
    f.done();
    expect(f.ended()).toBe(1);
    f.done();
    expect(f.ended()).toBe(1);
  });

  it("says so once when Media Source refuses it", () => {
    const f = fakes();
    let failed = 0;
    const feed = new WebmFeed('video/webm; codecs="vp9"', () => (failed += 1), f.make, () => "blob:x");
    f.open();
    feed.give(bytes(10), false);
    // The append in progress: one more throws.
    (feed as unknown as { buffer: { updating: boolean } }).buffer.updating = false;
    (feed as unknown as { buffer: { appendBuffer: () => void } }).buffer.appendBuffer = () => {
      throw new Error("refused");
    };
    feed.give(bytes(20), false);
    feed.give(bytes(30), true);
    expect(failed).toBe(1);
    expect(feed.failed).toBe(true);
  });

  it("names the codec its track entry has", () => {
    const head = (codec: string) => new TextEncoder().encode(`\x1aE\xdf\xa3...webm...\x86\x85${codec}...`);
    expect(webmType(head("V_VP9"))).toBe('video/webm; codecs="vp9"');
    expect(webmType(head("V_VP8"))).toBe('video/webm; codecs="vp8"');
    expect(webmType(head("V_MPEG4/ISO/AVC"))).toBeUndefined();
  });
});

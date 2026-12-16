// A watched screen's live frames, fitted to what its slowest watcher's link takes (the hub's `kbps`), for every kind
// of screen alike. Browser motion uses smaller JPEGs until the page settles. With a link budget,
// frames aim at AIM of it: each waits until the one before has had its time on the link, and when even the target
// frames a second at the kind's own quality wouldn't fit, a frame is encoded again at a lower one first (Bun's
// libjpeg-turbo, off the event loop). Only the live view's copy: the session's video keeps every frame as it was.
import type { BrowserFrame } from "../../shared/contracts.ts";
import { attachBytes, MAX_KBPS, rawBytesOf } from "../screen/live.ts";

const AIM = 0.8;
const MIN_FPS = 3;
const MOTION_FPS = 22;
const MOTION_BYTES = MAX_KBPS * 1000 / 8 / MOTION_FPS;
const MAX_WAIT = 2_000;
const QUALITIES = [0, 40, 25] as const;
const SIZES = [1, 0.64, 0.5] as const;

const linkRate = (kbps: number | undefined) => kbps === undefined ? Infinity : Math.max(kbps, 1) * AIM / 8;

/** The best tier whose frames fit `fps` a second into the budget; the lowest when none does. */
function tier(perMs: number, full: number, fps: number): number {
  for (let t = 0; t < SIZES.length; t++) if (((full * SIZES[t]! * fps) / 1000) <= perMs) return t;
  return SIZES.length - 1;
}

const bytesOf = (f: BrowserFrame) => rawBytesOf(f)?.byteLength ?? Math.floor((f.jpegB64 ?? f.h264B64 ?? "").length / 4) * 3;

/** The frames that went to one watcher: how big the last was, when, and at which tier. */
export class Pacer {
  private last: { at: number; bytes: number; tier: number; motion: boolean } | undefined;

  constructor(private readonly now = () => performance.now()) {}

  private rate(kbps: number | undefined): number {
    const link = linkRate(kbps);
    if (!this.last?.motion) return link;
    const needed = this.last.bytes * MOTION_FPS / 1000;
    return Math.min(link, MAX_KBPS * 2 / 8, Math.max(MAX_KBPS / 8, needed));
  }

  linkLimited(kbps: number | undefined): boolean {
    return this.rate(kbps) < this.rate(undefined);
  }

  /** How long the next frame waits for the link, in ms: none without a budget. */
  wait(kbps: number | undefined): number {
    if (!this.last) return 0;
    const due = this.last.at + Math.min(this.last.bytes / this.rate(kbps), MAX_WAIT);
    return Math.max(due - this.now(), 0);
  }

  /** The frame as it goes to the watcher: itself, or under a tight budget the same screen at a lower quality. */
  async fit(kbps: number | undefined, frame: BrowserFrame, motion = false): Promise<BrowserFrame> {
    const link = linkRate(kbps);
    const full = motion || this.last?.motion ? bytesOf(frame) : this.last ? this.last.bytes / SIZES[this.last.tier]! : 0;
    const shrink = motion && full > 2 * MOTION_BYTES;
    const t = motion
      ? tier(Math.min(link, MAX_KBPS / 8), full, MOTION_FPS)
      : kbps !== undefined && this.last ? tier(link, full, MIN_FPS) : 0;
    let out = frame;
    let used = 0;
    // An H.264 frame goes as it is: its encoder took the budget already (its bit rate and frame rate).
    if (t > 0 && frame.jpegB64 !== undefined) {
      try {
        const jpeg = rawBytesOf(frame) ?? Buffer.from(frame.jpegB64, "base64");
        const image = new Bun.Image(jpeg);
        const picture = shrink ? image.resize(Math.ceil(frame.width / 2), Math.ceil(frame.height / 2), { fit: "fill" }) : image;
        const smaller = await picture.jpeg({ quality: shrink ? 16 : QUALITIES[t]! }).bytes();
        if (smaller.length < jpeg.length) {
          out = attachBytes(
            { ...frame, jpegB64: frame.jpegB64 === "" ? "" : Buffer.from(smaller).toString("base64") },
            smaller,
          );
          used = t;
        }
      } catch {
        // A frame that doesn't decode goes as it came.
      }
    }
    this.last = { at: this.now(), bytes: bytesOf(out), tier: used, motion };
    return out;
  }
}

/** A JPEG's width and height, from its first start-of-frame marker (session.rs `jpeg_size`). */
export function jpegSize(jpeg: Uint8Array): [number, number] | undefined {
  let at = 2;
  while (at + 9 < jpeg.length) {
    if (jpeg[at] !== 0xff) return undefined;
    const marker = jpeg[at + 1]!;
    const len = (jpeg[at + 2]! << 8) | jpeg[at + 3]!;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = (jpeg[at + 5]! << 8) | jpeg[at + 6]!;
      const width = (jpeg[at + 7]! << 8) | jpeg[at + 8]!;
      return width > 0 && height > 0 ? [width, height] : undefined;
    }
    at += 2 + len;
  }
  return undefined;
}

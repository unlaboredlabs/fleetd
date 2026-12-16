import { LIVE_VIDEO_FPS } from "../../shared/screens_wire.ts";

const VIDEO_WINDOW = Math.ceil(LIVE_VIDEO_FPS * 0.2);
const WINDOW_BYTES = 96 << 10;

type Picture = { text: string; h264: boolean; key: boolean };

export class ScreenLane {
  private readonly waiting: Picture[] = [];
  private flying = 0;
  private keyInFlight = false;
  private deltaBytes = 0;
  private jpegBytes = 0;
  private lost = false;

  constructor(
    private readonly write: (text: string, crossed: () => void) => void,
    private readonly requestKey: () => void,
    private readonly idle: () => void,
  ) {}

  stop(): void {
    this.waiting.length = 0;
  }

  offer(frame: Picture): void {
    if (!frame.h264 || frame.key) {
      this.waiting.length = 0;
      this.lost = false;
    } else if (this.lost) {
      return;
    } else if (this.waiting.length >= VIDEO_WINDOW || this.waiting.some((queued) => !queued.h264)) {
      this.lost = true;
      return this.requestKey();
    }
    this.waiting.push(frame);
    this.pump();
  }

  private pump(): void {
    while (this.waiting.length && this.flying < VIDEO_WINDOW) {
      const frame = this.waiting[0]!;
      const delta = frame.h264 && !frame.key;
      const bytes = Buffer.byteLength(frame.text);
      if (this.flying && !frame.h264 && (this.keyInFlight || this.deltaBytes || this.jpegBytes + bytes > WINDOW_BYTES)) return;
      if (this.flying && frame.h264 && (delta ? this.deltaBytes + bytes > WINDOW_BYTES : this.keyInFlight)) return;
      this.waiting.shift();
      this.flying++;
      if (frame.key) this.keyInFlight = true;
      if (delta) this.deltaBytes += bytes;
      if (!frame.h264) this.jpegBytes += bytes;
      this.write(frame.text, () => {
        this.flying--;
        if (frame.key) this.keyInFlight = false;
        if (delta) this.deltaBytes -= bytes;
        if (!frame.h264) this.jpegBytes -= bytes;
        this.pump();
        if (!this.flying && !this.lost) this.idle();
      });
    }
  }
}

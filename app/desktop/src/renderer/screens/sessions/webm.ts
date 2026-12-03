// A browser's recording (a WebM: VP9 from ffmpeg, its index at its end) played in a <video> as it comes, through Media
// Source: its first piece holds its header and first frames, so its first picture shows once that is here, and the
// rest is appended in order as stream.ts brings it. Where Media Source can't take it (no Media Source, a codec it
// doesn't play, a file it refuses), the <video> plays a blob of the whole file once it is here, as before.
import { useEffect, useMemo, useState } from "react";
import type { VideoRead } from "./stream";

/** The type Media Source is asked for a WebM, its codec from its track entry (CodecID); undefined for none found. */
export function webmType(head: Uint8Array): string | undefined {
  const text = new TextDecoder("latin1").decode(head.subarray(0, Math.min(head.length, 64 * 1024)));
  const codec = text.includes("V_VP9") ? "vp9" : text.includes("V_VP8") ? "vp8" : undefined;
  return codec === undefined ? undefined : `video/webm; codecs="${codec}"`;
}

/** One file fed to a Media Source as it grows: each stretch that came appended once the one before is in. */
export class WebmFeed {
  readonly url: string;
  private readonly source: MediaSource;
  private buffer: SourceBuffer | undefined;
  private appended = 0;
  private file: Uint8Array = new Uint8Array(0);
  private done = false;
  private ended = false;
  failed = false;

  constructor(
    type: string,
    private readonly onFail: () => void,
    make: () => MediaSource = () => new MediaSource(),
    urlOf: (source: MediaSource) => string = (source) => URL.createObjectURL(source),
  ) {
    this.source = make();
    this.url = urlOf(this.source);
    this.source.addEventListener(
      "sourceopen",
      () => {
        try {
          this.buffer = this.source.addSourceBuffer(type);
        } catch {
          return this.fail();
        }
        this.buffer.addEventListener("updateend", () => this.next());
        this.buffer.addEventListener("error", () => this.fail());
        this.next();
      },
      { once: true },
    );
  }

  /** The file as far as it has come, and whether that is all of it. */
  give(file: Uint8Array, done: boolean): void {
    this.file = file;
    this.done = done;
    this.next();
  }

  private next(): void {
    const b = this.buffer;
    if (b === undefined || b.updating || this.failed || this.ended || this.source.readyState !== "open") return;
    if (this.appended < this.file.length) {
      const part = this.file.subarray(this.appended);
      this.appended = this.file.length;
      try {
        b.appendBuffer(part as Uint8Array<ArrayBuffer>);
      } catch {
        this.fail();
      }
      return;
    }
    if (this.done) {
      this.ended = true;
      this.source.endOfStream();
    }
  }

  private fail(): void {
    if (this.failed) return;
    this.failed = true;
    this.onFail();
  }
}

/**
 * The URL a <video> plays `video` (a WebM) from as it comes, for as long as the view shows it; undefined where Media
 * Source can't take it (the <video> then plays the whole file once it is here) or before its first piece.
 */
export function useWebmStream(video: VideoRead | undefined): string | undefined {
  // A feed for each recording, made once its first piece says what it is.
  const whole = video !== undefined && video.type === "video/webm" && video.file.length > 0 ? video.source : undefined;
  const head = whole === undefined ? undefined : video?.file;
  const [refused, setRefused] = useState<object | undefined>(undefined);
  const feed = useMemo(() => {
    if (whole === undefined || head === undefined || typeof MediaSource === "undefined") return undefined;
    const type = webmType(head);
    return type === undefined || !MediaSource.isTypeSupported(type) ? undefined : new WebmFeed(type, () => setRefused(whole));
    // Made once a recording, from its first piece; what comes after goes to it below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [whole]);
  useEffect(() => (feed === undefined ? undefined : () => URL.revokeObjectURL(feed.url)), [feed]);
  const current = refused !== undefined && refused === whole ? undefined : feed;
  useEffect(() => {
    if (current !== undefined && video !== undefined) current.give(video.file, video.done);
  }, [current, video]);
  return current?.url;
}

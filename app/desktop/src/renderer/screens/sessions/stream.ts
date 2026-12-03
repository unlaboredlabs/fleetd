// A recorded screen's video read from the hub as it is wanted, never whole before anything shows: its first piece alone
// (its first picture, for a screen's card and the replay's first frame), then the rest in order, a few pieces at a time,
// each written in place in one buffer of the file's size. What has come from the start is what plays (replay.ts): a
// replay starts on its first piece and plays on as the rest comes. A recording never changes, so what was read is kept
// for the last few, per hub; one opened again plays at once.
import { useEffect, useSyncExternalStore } from "react";
import type { Call } from "../../../shared/contracts";
import { fromBase64 } from "../../../shared/base64";
import { useDataLayer } from "../../src/data/react";
import type { BrowserSession } from "./model";

/** A piece the hub sends at most (contracts RECORDING_PART_BYTES). */
export const PIECE_BYTES = 512 * 1024;
/**
 * Pieces asked at once, each a round trip of its own to the workspace's store. Two read a phone's recording several
 * times faster than it plays, and leave a cloud whose read holds a database connection while its store answers most
 * of the few it keeps for people's requests.
 */
export const AT_ONCE = 2;
/** What is kept per hub of the recordings no view shows now, at most: a 6-minute phone screen is tens of MB. */
const KEPT_BYTES = 256 * 1024 * 1024;
const KEPT = 16;
/** Waits before a piece is asked again after a failed read (a dropped socket, a store that didn't answer): three tries in
 * all, then the read fails and the view offers to try again from that piece. */
export const RETRY_MS = [500, 1500];

export type VideoFile = "video" | "video_mp4";

/** What has come of a video so far. */
export interface VideoRead {
  /** The recording it is of: the same while it comes, its bytes moved or not (a replay is made once for it). */
  readonly source: object;
  readonly type: "video/mp4" | "video/webm";
  /** The file's bytes from its start, as far as they have come (a view of `whole`'s first `loaded`). */
  readonly file: Uint8Array;
  /** The whole file's size, once its first piece said it; 0 before. */
  readonly bytes: number;
  readonly done: boolean;
  readonly failed?: string;
  /** Once it failed: asks again from the pieces that failed, keeping what came. */
  readonly retry?: () => void;
}

const EMPTY = new Uint8Array(0);

/** A piece's bytes, decoded natively where the runtime can (a char at a time took 23-38 s for a 529 MB video); null for
 * text that isn't base64. */
const decode = (b64: string): Uint8Array | null => {
  const native = (Uint8Array as { fromBase64?: (text: string) => Uint8Array }).fromBase64;
  if (native === undefined) return fromBase64(b64);
  try {
    return native(b64);
  } catch {
    return null;
  }
};

/** A piece as the hub sends it. */
type Piece = { dataB64: string; bytes?: number; done: boolean };

/** One recording's video, read from `call` as it is wanted. */
export class VideoStream {
  /** Its bytes: the first piece alone for a card's poster, the file's size once the rest is asked. */
  private whole: Uint8Array = EMPTY;
  /** The file's size, from its first piece. */
  private total = 0;
  /** Each piece that came: its end, by its offset. */
  private readonly ends = new Map<number, number>();
  /** Offsets still to ask, in order. */
  private queue: number[] = [];
  /** Those asked and not answered yet. */
  private asked = 0;
  private loaded = 0;
  private head: Promise<void> | undefined;
  private all = false;
  /** Let go of: nothing more is asked. */
  private stopped = false;
  /** Pieces whose reads failed after their tries: asked first on a retry. */
  private missed: number[] = [];
  private snapshot: VideoRead;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly call: Call,
    private readonly sessionId: string,
    private readonly file: VideoFile,
    private readonly atOnce = AT_ONCE,
    private readonly wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  ) {
    this.snapshot = { source: this, type: file === "video_mp4" ? "video/mp4" : "video/webm", file: EMPTY, bytes: 0, done: false };
  }

  read = (): VideoRead => this.snapshot;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /** Its first piece (its size with it), asked once. */
  first(): Promise<void> {
    this.head ??= this.piece(0);
    return this.head;
  }

  /** The whole file, in order, `atOnce` pieces at a time, after its first. */
  rest(): void {
    if (this.all) return;
    this.all = true;
    void this.first().then(() => {
      if (this.total === 0) return;
      this.room();
      for (let at = this.ends.get(0) ?? 0; at < this.total; at += PIECE_BYTES) this.queue.push(at);
      this.pump();
    });
  }

  /** Whether a view shows it now. */
  watched(): boolean {
    return this.listeners.size > 0;
  }

  /** The bytes it holds. */
  size(): number {
    return this.whole.length;
  }

  /** No more is asked (it was let go of). */
  stop(): void {
    this.stopped = true;
    this.queue = [];
  }

  private gone(): boolean {
    return this.stopped;
  }

  /** After it failed: the pieces that failed asked again first, then the rest as before; what came is kept. */
  retry = (): void => {
    if (this.stopped || this.snapshot.failed === undefined) return;
    const { source, type, file, bytes, done } = this.snapshot;
    this.set({ source, type, file, bytes, done });
    if (this.total === 0) {
      // Its first piece never came: from the start again.
      const whole = this.all;
      this.missed = [];
      this.head = undefined;
      this.all = false;
      void this.first();
      if (whole) this.rest();
      return;
    }
    this.queue = [...this.missed.sort((x, y) => x - y), ...this.queue];
    this.missed = [];
    this.pump();
  };

  /** The buffer at the file's size, what came of it kept. */
  private room(): void {
    if (this.whole.length >= this.total) return;
    const whole = new Uint8Array(this.total);
    whole.set(this.whole);
    this.whole = whole;
    this.set({ ...this.snapshot, file: this.whole.subarray(0, this.loaded) });
  }

  private pump(): void {
    while (!this.stopped && this.snapshot.failed === undefined && this.asked < this.atOnce && this.queue.length > 0) {
      const at = this.queue.shift() as number;
      this.asked += 1;
      void this.piece(at).finally(() => {
        this.asked -= 1;
        this.pump();
      });
    }
  }

  /** A piece's answer, asked again after each of RETRY_MS while its read fails; the last failure's words if all did. */
  private async ask(offset: number): Promise<Piece | string> {
    for (let attempt = 0; ; attempt++) {
      let why: string;
      try {
        const got = await this.call("browser_recording_get", { sessionId: this.sessionId, file: this.file, offset });
        if (got.ok) {
          const out = got.output as Piece;
          return out;
        }
        why = got.error.message;
      } catch (e) {
        why = e instanceof Error ? e.message : String(e);
      }
      const ms = RETRY_MS[attempt];
      if (ms === undefined || this.gone()) return why;
      await this.wait(ms);
      if (this.gone()) return why;
    }
  }

  private async piece(offset: number): Promise<void> {
    if (this.stopped) return;
    const out = await this.ask(offset);
    // Let go of while it was read.
    if (this.gone()) return;
    if (typeof out === "string") return this.fail(offset, out);
    const data = decode(out.dataB64);
    if (data === null) return this.fail(offset, "The workspace sent a recording that isn't readable.");
    if (offset === 0) {
      // The file's size comes with its first piece (a hub that names none sends it whole in that piece). A card's poster
      // needs no more than that piece: the buffer takes the file's size once the rest is asked.
      this.total = Math.max(out.bytes ?? data.length, data.length);
      this.whole = new Uint8Array(this.all ? this.total : data.length);
    }
    const end = Math.min(this.total, offset + data.length);
    this.whole.set(data.subarray(0, end - offset), offset);
    this.ends.set(offset, end);
    if (data.length === 0 && end < this.total) return this.fail(offset, "The workspace's recording ended early.");
    // A piece shorter than asked (the store's own piece ended there): the rest of it next, before anything after it.
    if (offset !== 0 && end < Math.min(offset + PIECE_BYTES, this.total)) this.queue.unshift(end);
    while (this.ends.has(this.loaded)) {
      const to = this.ends.get(this.loaded) as number;
      if (to <= this.loaded) break;
      this.loaded = to;
    }
    this.set({ ...this.snapshot, file: this.whole.subarray(0, this.loaded), bytes: this.total, done: this.loaded >= this.total });
  }

  /** A piece that couldn't be read after its tries: nothing more is asked until a retry, what came still plays. */
  private fail(offset: number, why: string): void {
    this.missed.push(offset);
    this.set({ ...this.snapshot, failed: why, retry: this.retry });
  }

  private set(next: VideoRead): void {
    this.snapshot = next;
    for (const fn of this.listeners) fn();
  }
}

/** Each hub's kept streams, the newest used last. */
const kept = new WeakMap<Call, Map<string, VideoStream>>();

/**
 * The stream of `sessionId`'s video on `call`'s hub: the one kept, or a new one. Those no
 * view shows are let go of, the oldest first, past KEPT of them or KEPT_BYTES in all.
 */
export function streamOf(call: Call, sessionId: string, file: VideoFile): VideoStream {
  let streams = kept.get(call);
  if (streams === undefined) {
    streams = new Map();
    kept.set(call, streams);
  }
  const key = `${sessionId}/${file}`;
  const found = streams.get(key);
  streams.delete(key);
  if (found !== undefined) {
    // The newest used now (one that failed is asked again when a view opens it: useVideoRead).
    streams.set(key, found);
    return found;
  }
  const made = new VideoStream(call, sessionId, file);
  streams.set(key, made);
  let bytes = [...streams.values()].reduce((n, x) => n + x.size(), 0);
  for (const [k, old] of streams) {
    if (streams.size <= KEPT && bytes <= KEPT_BYTES) break;
    if (old === made || old.watched()) continue;
    old.stop();
    bytes -= old.size();
    streams.delete(k);
  }
  return made;
}

/** The file a recording's video is in: an MP4 (a phone's, a desktop's) before a browser's WebM. */
export const videoFileOf = (session: Pick<BrowserSession, "recording">): VideoFile | undefined => {
  const files = session.recording?.files;
  if (files?.includes("video_mp4") === true) return "video_mp4";
  if (files?.includes("video") === true) return "video";
  return undefined;
};

const NONE: VideoRead = { source: EMPTY, type: "video/mp4", file: EMPTY, bytes: 0, done: false };
const noop = () => () => undefined;

/**
 * A recorded session's video as it comes: its first piece at once, the rest too when `whole` (a replay), else only the
 * first (a card's picture). Undefined for one with no video.
 */
export function useVideoRead(session: Pick<BrowserSession, "id" | "recording">, whole: boolean, on = true): VideoRead | undefined {
  const { call } = useDataLayer();
  const file = on ? videoFileOf(session) : undefined;
  const stream = file === undefined ? undefined : streamOf(call, session.id, file);
  useEffect(() => {
    if (stream === undefined) return;
    // Opened again after it failed: asked again from the piece that failed.
    stream.read().retry?.();
    void stream.first();
    if (whole) stream.rest();
  }, [stream, whole]);
  const read = useSyncExternalStore(stream?.subscribe ?? noop, stream?.read ?? (() => NONE));
  return stream === undefined ? undefined : read;
}

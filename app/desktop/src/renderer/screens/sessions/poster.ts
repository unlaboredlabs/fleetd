// An ended screen's poster for its card: the first picture of its recording, decoded from the recording's first piece
// alone (stream.ts) and made small: an MP4's first keyframe by WebCodecs, a WebM's picture half a second in by a <video> of that
// piece (its index is at its end, so its start plays alone). The same piece starts its replay, so a Replay opened from the card draws at once.
// Made once per recording and kept for as long as the app runs (a recording never changes).
import { useEffect, useState } from "react";
import { useDataLayer } from "../../src/data/react";
import { chunkData, readMp4 } from "./mp4";
import type { BrowserSession } from "./model";
import { useVideoRead, videoFileOf } from "./stream";

/** A poster's longest side, in pixels: a card's picture at 2×. */
export const POSTER_SIDE = 240;

/** The first picture of an MP4's start (`file`: as much of it as has come), at most `side` a side, as a JPEG data URL;
 * undefined for one this app doesn't decode. */
export async function firstPicture(file: Uint8Array, side = POSTER_SIDE): Promise<string | undefined> {
  if (typeof VideoDecoder === "undefined") return undefined;
  const track = readMp4(file);
  const sample = track?.samples.find((s) => s.key);
  if (track === undefined || sample === undefined) return undefined;
  return await new Promise<string | undefined>((resolve) => {
    let settled = false;
    const finish = (url: string | undefined) => {
      if (settled) return;
      settled = true;
      resolve(url);
      try {
        decoder.close();
      } catch {
        // Closed already.
      }
    };
    const decoder = new VideoDecoder({
      output: (frame) => {
        const url = small(frame.displayWidth, frame.displayHeight, side, (c, w, h) => c.drawImage(frame, 0, 0, w, h));
        frame.close();
        finish(url);
      },
      error: () => finish(undefined),
    });
    try {
      decoder.configure({ codec: track.codec.replace(/^avc3\./, "avc1."), optimizeForLatency: true, ...(track.description ? { description: track.description } : {}) });
      decoder.decode(new EncodedVideoChunk({ type: "key", timestamp: Math.round(sample.pts * 1000), data: chunkData(file, track, sample) }));
      decoder.flush().then(
        () => finish(undefined),
        () => finish(undefined),
      );
    } catch {
      finish(undefined);
    }
  });
}

/** A canvas of `width` x `height` at most `side` a side, drawn by `draw`, as a JPEG data URL. */
function small(width: number, height: number, side: number, draw: (c: CanvasRenderingContext2D, w: number, h: number) => void): string {
  const scale = Math.min(1, side / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d");
  if (context !== null) draw(context, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.8);
}

let webm: boolean | undefined;
/** Whether a <video> here plays a browser's recording (VP9 in WebM). */
const playsWebm = (): boolean => (webm ??= typeof document !== "undefined" && document.createElement("video").canPlayType('video/webm; codecs="vp9"') !== "");

/** How long a WebM's first picture may take to decode before its card goes without. */
const WEBM_MS = 5_000;

/** Where in a WebM its poster is taken, in seconds: past a desktop's first dark frames as it starts, well inside a first piece. */
export const WEBM_POSTER_AT = 0.5;

/** One of `video`'s events, true once it fires, false on an error or after `ms`. */
const once = (video: HTMLVideoElement, name: string, ms: number): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    const timer = window.setTimeout(() => resolve(false), ms);
    video.addEventListener(name, () => (window.clearTimeout(timer), resolve(true)), { once: true });
    video.addEventListener("error", () => (window.clearTimeout(timer), resolve(false)), { once: true });
  });

/**
 * A picture of a WebM's start, as `firstPicture` makes an MP4's; undefined for one this app doesn't play. Drawn once a
 * seek into it lands: at `loadeddata` Chrome has no frame to draw yet, and the canvas comes out black.
 */
export async function firstWebmPicture(file: Uint8Array, side = POSTER_SIDE): Promise<string | undefined> {
  const url = URL.createObjectURL(new Blob([file as Uint8Array<ArrayBuffer>], { type: "video/webm" }));
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  try {
    const loaded = once(video, "loadeddata", WEBM_MS);
    video.src = url;
    if (!(await loaded) || video.videoWidth === 0) return undefined;
    const ranges = video.buffered;
    const end = ranges.length > 0 ? ranges.end(ranges.length - 1) : WEBM_POSTER_AT * 2;
    const seeked = once(video, "seeked", WEBM_MS);
    video.currentTime = Math.min(WEBM_POSTER_AT, end / 2);
    if (!(await seeked)) return undefined;
    return small(video.videoWidth, video.videoHeight, side, (c, w, h) => c.drawImage(video, 0, 0, w, h));
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

/** Each hub's posters, by session: a data URL, null for one that has none, or the promise of one being made. */
const made = new WeakMap<object, Map<string, string | null | Promise<void>>>();

/**
 * An ended screen's poster, for its card while `on` (it has no live picture to show): undefined until it is made, and
 * for a recording with no video or one this app doesn't decode.
 */
export function usePoster(x: Pick<BrowserSession, "id" | "recording"> | undefined, on: boolean): string | undefined {
  const { call } = useDataLayer();
  let posters = made.get(call);
  if (posters === undefined) {
    posters = new Map();
    made.set(call, posters);
  }
  const id = x?.id;
  const kept = id === undefined ? undefined : posters.get(id);
  const file = x === undefined ? undefined : videoFileOf(x);
  const decodes = file === "video_mp4" ? typeof VideoDecoder !== "undefined" : file === "video" && playsWebm();
  const wanted = on && x !== undefined && kept === undefined && decodes;
  const video = useVideoRead(x ?? { id: "" }, false, wanted);
  const [, setMade] = useState(0);
  const first = video !== undefined && video.file.length > 0 ? video.file : undefined;
  useEffect(() => {
    if (!wanted || first === undefined || id === undefined || posters.has(id)) return;
    posters.set(
      id,
      (file === "video" ? firstWebmPicture(first) : firstPicture(first)).then((url) => {
        posters.set(id, url ?? null);
        setMade((n) => n + 1);
      }),
    );
  }, [wanted, first, id, posters, file]);
  return on && typeof kept === "string" ? kept : undefined;
}

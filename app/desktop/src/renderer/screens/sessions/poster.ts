// An ended screen's poster for its card: the first picture of its recording, decoded from the recording's first piece
// alone (stream.ts) and made small. The same piece starts its replay, so a Replay opened from the card draws at once.
// Made once per recording and kept for as long as the app runs (a recording never changes).
import { useEffect, useState } from "react";
import { useDataLayer } from "../../src/data/react";
import { chunkData, readMp4 } from "./mp4";
import type { BrowserSession } from "./model";
import { useVideoRead } from "./stream";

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
        const scale = Math.min(1, side / Math.max(frame.displayWidth, frame.displayHeight));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(frame.displayWidth * scale));
        canvas.height = Math.max(1, Math.round(frame.displayHeight * scale));
        canvas.getContext("2d")?.drawImage(frame, 0, 0, canvas.width, canvas.height);
        frame.close();
        finish(canvas.toDataURL("image/jpeg", 0.8));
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

/** Each hub's posters, by session: a data URL, null for one that has none, or the promise of one being made. */
const made = new WeakMap<object, Map<string, string | null | Promise<void>>>();

/**
 * An ended screen's poster, for its card while `on` (it has no live picture to show): undefined until it is made, and
 * for a recording with no MP4 or none this app decodes.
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
  const wanted = on && x !== undefined && kept === undefined && x.recording?.files.includes("video_mp4") === true && typeof VideoDecoder !== "undefined";
  const video = useVideoRead(x ?? { id: "" }, false, wanted);
  const [, setMade] = useState(0);
  const first = video !== undefined && video.file.length > 0 ? video.file : undefined;
  useEffect(() => {
    if (!wanted || first === undefined || id === undefined || posters.has(id)) return;
    posters.set(
      id,
      firstPicture(first).then((url) => {
        posters.set(id, url ?? null);
        setMade((n) => n + 1);
      }),
    );
  }, [wanted, first, id, posters]);
  return on && typeof kept === "string" ? kept : undefined;
}

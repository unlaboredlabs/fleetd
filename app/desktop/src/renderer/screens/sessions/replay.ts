// A recording's MP4 played by the screen player (player.ts) into a canvas of its own: the replay's half of the one
// player the live view shares (video.ts draws into a Surface too). It plays as the file comes (stream.ts): its first
// picture once the first piece is here, playing on into the rest as it arrives. A WebM (a browser's recording) or an app
// without WebCodecs plays in a <video> once it is all here: `replay` is undefined for it.
import { useEffect, useMemo, useRef, useState } from "react";
import { readMp4 } from "./mp4";
import { Replay, Surface } from "./player";
import type { VideoRead } from "./stream";

/** How often the replay's time reaches React while it plays: the scrubber moves smoothly, the steps list keeps up. */
const TIME_EVERY_MS = 100;

export type ReplayState = {
  /** The canvas the recording draws into, and its picture's size. */
  readonly surface: Surface;
  readonly replay: Replay;
  /** The first picture's size, before any is drawn: the frame's shape from the start. */
  readonly size: { readonly width: number; readonly height: number };
};

/**
 * The replay of `video` (an MP4 this player reads, as far as it has come), its time to `onTime` as it plays, `onEnd` at
 * its end. Undefined until its first picture is here, and for a video it doesn't play (`fallback` is then true: a
 * <video> plays it). One whose frames this app can't decode falls back the same way, `failed` saying so in plain words.
 * `loadedMs`: how far it can play while the rest is still coming.
 */
export function useReplay(
  video: VideoRead | undefined,
  onTime: (ms: number) => void,
  onEnd: () => void,
): { state?: ReplayState; fallback: boolean; failed?: string; loadedMs?: number } {
  const plays = video !== undefined && video.type === "video/mp4" && typeof VideoDecoder !== "undefined";
  const file = video?.file;
  const complete = video?.done === true;
  // Read again as more comes: the samples so far (a fragment cut short ends them), or none yet (an MP4 whose index is
  // at its end reads once it is all here).
  const track = useMemo(() => {
    if (!plays || file === undefined || file.length === 0) return undefined;
    const read = readMp4(file);
    return read === undefined || read.samples.length === 0 ? undefined : read;
  }, [plays, file]);
  // The one buffer the file comes into: a replay is made once for it, then grows.
  const source = track === undefined ? undefined : file?.buffer;
  const hooks = useRef({ onTime, onEnd });
  useEffect(() => {
    hooks.current = { onTime, onEnd };
  });
  // What has come, for the replay made below: set first, as effects run in order.
  const latest = useRef({ file, track, complete });
  useEffect(() => {
    latest.current = { file, track, complete };
  });
  const surface = useMemo(() => new Surface(document.createElement("canvas")), []);
  const [state, setState] = useState<(ReplayState & { source: unknown }) | undefined>(undefined);
  // The video whose frames didn't decode here.
  const [broken, setBroken] = useState<{ source: unknown } | undefined>(undefined);
  useEffect(() => {
    const now = latest.current;
    if (source === undefined || now.file === undefined || now.track === undefined) return undefined;
    let last = 0;
    const replay = new Replay(
      now.file,
      now.track,
      surface,
      {
        onTime: (ms) => {
          const at = performance.now();
          if (at - last < TIME_EVERY_MS && replay.playing()) return;
          last = at;
          hooks.current.onTime(ms);
        },
        onEnd: () => hooks.current.onEnd(),
        onError: () => {
          replay.close();
          // Stopped: the basic player that takes over starts paused.
          hooks.current.onEnd();
          setBroken({ source });
        },
      },
      {},
      now.complete,
    );
    // Its first picture at once, as a paused player shows it.
    replay.seek(0);
    setState({ source, surface, replay, size: { width: now.track.width, height: now.track.height } });
    return () => replay.close();
  }, [source, surface]);
  const current = state !== undefined && state.source === source ? state : undefined;
  // More of it came: the replay plays on into it.
  useEffect(() => {
    if (current === undefined || file === undefined || track === undefined) return;
    current.replay.grow(file, track, complete);
  }, [current, file, track, complete]);
  if (source !== undefined && broken?.source === source) return { fallback: true, failed: "This app couldn’t decode its frames, so it plays in the basic player." };
  const fallback = !plays || (complete && track === undefined);
  return {
    ...(current === undefined ? {} : { state: current }),
    fallback,
    ...(complete || track === undefined ? {} : { loadedMs: track.endMs }),
  };
}

/** The size of the picture `surface` holds now, as each picture lands (`first` until one has). */
export function useSurfaceSize(surface: Surface | undefined, first?: { width: number; height: number }): { width: number; height: number } | undefined {
  const [size, setSize] = useState<{ width: number; height: number } | undefined>(undefined);
  useEffect(() => {
    if (surface === undefined) return undefined;
    return surface.onPicture(() => setSize((was) => (was?.width === surface.width && was.height === surface.height ? was : { width: surface.width, height: surface.height })));
  }, [surface]);
  return size ?? first;
}

// A live screen's H.264 (a frame's `h264B64`, contracts' BrowserFrame), decoded with WebCodecs onto the screen
// player's canvas (player.ts's Surface, the one a replay draws into too), which lies over the screen's last JPEG: the
// hub sends a JPEG first, then a keyframe and the frames made from it. Every H.264 frame is decoded, in order, from the
// store's list of those since the last keyframe (the picture takes only the newest; renders batch frames). Each decoded
// picture is drawn as it comes, outside React's render; the canvas shows once it has one newer than the JPEG. JPEGs
// are drawn into the canvas too, so it always holds the newest picture whichever way it came: a device frame that takes
// the surface (a 3D one's texture) never needs the <img>. A frame let go unread watches anew (a JPEG, then a keyframe);
// a decoder that fails watches without H.264, JPEG from then on.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BrowserFrame } from "../../../shared/contracts";
import { H264_CODEC, H264_CONFIG } from "../../../shared/h264";
import { frameBytesOf } from "../../../shared/hub";
import { useData, useDataLayer } from "../../src/data/react";
import { Surface } from "./player";
import { perfDecodeIn, perfDecodeOut, perfDrawn } from "./perf";

export const CODEC = H264_CODEC;

const bytes = (b64: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

/** Where an H.264 frame goes: into the decoder as a chunk, or nowhere while the decoder waits for a keyframe. */
export function chunkOf(frame: BrowserFrame, keyed: boolean): EncodedVideoChunkInit | undefined {
  if (frame.h264B64 === undefined || (!frame.key && !keyed)) return undefined;
  const data = frameBytesOf(frame) ?? bytes(frame.h264B64);
  return { type: frame.key ? "key" : "delta", timestamp: frame.seq * 1000, data };
}

/**
 * The frames of `frames` past `after` (the newest decoded), in order, and whether one was let go before the decoder had
 * it (`dropped`: the newest seq the store let go): a loss, unless the first new one is a keyframe.
 */
export function unread(frames: readonly BrowserFrame[], dropped: number, after: number): { fresh: BrowserFrame[]; lost: boolean } {
  const fresh = frames.filter((f) => f.seq > after);
  return { fresh, lost: dropped > after && fresh[0]?.key !== true };
}

/**
 * Decodes the watched session's H.264 onto `surface`'s canvas: whether it shows (it drew a picture newer than `under`,
 * the seq of the JPEG beneath, `picture`). `again` watches the screen anew; `jpeg` watches it without H.264.
 */
export function useVideo(
  sessionId: string,
  on: boolean,
  under: number | undefined,
  again: () => void,
  jpeg: () => void,
  picture?: BrowserFrame,
) {
  const layer = useDataLayer();
  const video = useData((st) => (on && st.browserVideo?.sessionId === sessionId ? st.browserVideo : undefined));
  const [taken, setTaken] = useState(false);
  const surface = useMemo(() => new Surface(document.createElement("canvas"), setTaken), []);
  const decoder = useRef<VideoDecoder | null>(null);
  const keyed = useRef(false);
  const decoded = useRef(-1);
  const linkRef = useRef<number | undefined>(undefined);
  const underRef = useRef(under);
  // The newest picture drawn, by its frame's seq, for the session it was drawn for.
  const [drawn, setDrawn] = useState<{ sessionId: string; seq: number } | undefined>(undefined);
  // The newest picture's seq on the canvas, H.264's or a JPEG's: an older one that decodes late isn't drawn over it.
  const onCanvas = useRef(-1);
  useEffect(() => {
    underRef.current = under;
    if (onCanvas.current > (under ?? 0)) {
      setDrawn((prev) =>
        prev !== undefined && prev.sessionId === sessionId && prev.seq > (under ?? 0)
          ? prev
          : { sessionId, seq: onCanvas.current },
      );
    }
  }, [sessionId, under]);
  const resetDecoder = useCallback(() => {
    if (decoder.current?.state !== "closed") decoder.current?.close();
    decoder.current = null;
    keyed.current = false;
    decoded.current = -1;
    onCanvas.current = -1;
    setDrawn(undefined);
  }, []);
  // Reset the decoder when switching sessions or unmounting; link changes (node relink or WebRTC takeover)
  // are handled inline in `decodeFrame` / `onScreenFrame` so a metadata-triggered store update for the same
  // link never tears down a live decoder.
  useEffect(() => {
    linkRef.current = undefined;
    return resetDecoder;
  }, [sessionId, resetDecoder]);
  // A JPEG newer than the canvas's picture, drawn into it once decoded (off the page's main work): only while the
  // canvas shows (its H.264 drew) or something takes its pictures (a 3D frame), never for a hidden canvas nobody
  // reads. JPEG and H.264 frames share one count, so while H.264 shows, the JPEG beneath is older than the canvas's
  // picture and never drawn over it; with none showing, a seq lower than the canvas's is a relinked node counting from
  // the start again.
  const jpegB64 = picture?.jpegB64;
  const jpegSeq = picture?.seq;
  const shows = drawn !== undefined && drawn.sessionId === sessionId && drawn.seq > (under ?? 0);
  const wanted = shows || taken;
  useEffect(() => {
    if (picture === undefined || jpegB64 === undefined || jpegSeq === undefined || !wanted || typeof createImageBitmap === "undefined") return undefined;
    if (!shows && jpegSeq < onCanvas.current) onCanvas.current = -1;
    if (jpegSeq <= onCanvas.current) return undefined;
    let live = true;
    const raw = frameBytesOf(picture) ?? bytes(jpegB64);
    void createImageBitmap(new Blob([raw], { type: "image/jpeg" })).then(
      (bitmap) => {
        if (live && jpegSeq > onCanvas.current) {
          onCanvas.current = jpegSeq;
          surface.draw(bitmap, bitmap.width, bitmap.height);
        }
        bitmap.close();
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [picture, jpegB64, jpegSeq, surface, wanted, shows]);

  const decodeFrame = useCallback(
    (frame: BrowserFrame) => {
      if (typeof VideoDecoder === "undefined" || frame.h264B64 === undefined) return;
      if (frame.link !== linkRef.current) {
        const hadLink = linkRef.current !== undefined;
        linkRef.current = frame.link;
        if (hadLink) resetDecoder();
      }
      if (frame.seq <= decoded.current) return;
      decoded.current = frame.seq;
      let d = decoder.current;
      if (d === null || d.state === "closed") {
        d = new VideoDecoder({
          output: (decodedPicture) => {
            const seq = decodedPicture.timestamp / 1000;
            perfDecodeOut(sessionId, seq);
            if (seq > onCanvas.current) {
              onCanvas.current = seq;
              surface.draw(decodedPicture, decodedPicture.displayWidth, decodedPicture.displayHeight);
              perfDrawn(sessionId, seq, decodedPicture.displayWidth, decodedPicture.displayHeight);
              // Only update React state when transitioning from JPEG/hidden to showing the H.264 canvas:
              // steady-state 60 fps decoding triggers zero React re-renders.
              setDrawn((prev) =>
                prev !== undefined && prev.sessionId === sessionId && prev.seq > (underRef.current ?? 0)
                  ? prev
                  : { sessionId, seq },
              );
            }
            decodedPicture.close();
          },
          // This app can't decode what comes: JPEG from now on. The canvas's H.264 picture goes stale, so it stops
          // showing, and the next JPEG draws whatever its seq (a relinked node counts from the start again).
          error: () => {
            keyed.current = false;
            decoder.current = null;
            onCanvas.current = -1;
            setDrawn(undefined);
            jpeg();
          },
        });
        d.configure(H264_CONFIG);
        decoder.current = d;
      }
      const chunk = chunkOf(frame, keyed.current);
      if (chunk === undefined) return;
      if (frame.key === true) keyed.current = true;
      try {
        perfDecodeIn(sessionId, frame.seq);
        d.decode(new EncodedVideoChunk(chunk));
      } catch {
        // A chunk the decoder refuses outright: start again at a keyframe.
        keyed.current = false;
        again();
      }
    },
    [sessionId, again, jpeg, surface, resetDecoder],
  );

  // Direct fast path: decode incoming H.264 frames synchronously on arrival without waiting for rAF or React.
  useEffect(() => {
    if (!on) return undefined;
    return layer.onScreenFrame((hubFrame) => {
      if (hubFrame.frame.sessionId !== sessionId) return;
      // If the node relinked (or switched to/from WebRTC) starting with a JPEG before H.264, reset the old canvas now.
      if (linkRef.current !== undefined && hubFrame.frame.link !== linkRef.current) {
        linkRef.current = hubFrame.frame.link;
        resetDecoder();
      }
      if (hubFrame.frame.jpegB64 !== undefined) underRef.current = hubFrame.frame.seq;
      decodeFrame(hubFrame.frame);
    });
  }, [layer, sessionId, on, decodeFrame, resetDecoder]);

  // Catch-up path: any frames buffered in the store before the direct listener attached (or pushed directly in tests).
  useEffect(() => {
    if (video === undefined || typeof VideoDecoder === "undefined") return;
    if (linkRef.current !== undefined && video.link !== linkRef.current) {
      linkRef.current = video.link;
      resetDecoder();
    }
    const { fresh, lost } = unread(video.frames, video.dropped, decoded.current);
    if (fresh.length === 0) return;
    if (lost) {
      keyed.current = false;
      again();
    }
    for (const frame of fresh) decodeFrame(frame);
  }, [video, again, decodeFrame, resetDecoder]);
  return { surface, on: shows };
}

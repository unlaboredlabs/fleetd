// A live session as the hub streams it (contracts app.rs, browser.rs): the window watches one session at a time
// (browser_watch, kept by main across reconnects) and shows its newest frame (browser_frame); a person takes it over
// and hands it back with browser_control; while it is theirs, their mouse, keys and pastes in the frame go to the page
// as browser_input, in the frame's own pixels (on the window's peer while one is open: rtc.ts). ⌘⇧↩ never does: the
// app's keymap catches it before the page's handlers.
// A browser that is theirs takes their address bar too: an address to go to, back, forward and reload.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent, type PointerEvent, type RefObject, type WheelEvent } from "react";
import type { BrowserFrame, BrowserInput, BrowserSession, BrowserSessionsOutput } from "../../../shared/contracts";
import type { DataLayer } from "../../src/data/queries";
import { useData, useDataLayer } from "../../src/data/react";
import { toast } from "../../ui";
import { screenMark } from "./timing";
import { RTC_FEATURE, sendInput, watchPeer } from "./rtc";

/** The newest JPEG of the last few sessions shown: a view that comes back shows its page at once, then live again (an
 * H.264 frame is no picture alone). */
const shown = new Map<string, BrowserFrame>();
const KEEP = 8;

/** The picture a live view left on: what its screen goes on showing once it has ended, until its recording is played. */
export interface LastPicture {
  readonly src: string;
  readonly width: number;
  readonly height: number;
  readonly url?: string | undefined;
}
const lasts = new Map<string, LastPicture>();

export const keepLast = (sessionId: string, picture: LastPicture): void => {
  lasts.delete(sessionId);
  lasts.set(sessionId, picture);
  for (const old of lasts.keys()) if (lasts.size > KEEP) lasts.delete(old);
};

/** The session's last picture here, read once the live view before this one has gone (its cleanup keeps it). */
export function useLastPicture(sessionId: string): LastPicture | undefined {
  const [last, setLast] = useState<LastPicture>();
  // Before the paint, so the picture never blinks away.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useLayoutEffect(() => setLast(lasts.get(sessionId)), [sessionId]);
  return last;
}

/**
 * The session's newest frame while this view shows it: the window watches it from mount to unmount. Until the first
 * live one comes, the last one this window showed of it, if any.
 */
export function useLiveFrame(sessionId: string, on: boolean, rtc = false): BrowserFrame | undefined {
  const layer = useDataLayer();
  const { hub } = layer;
  // Read here too, so a hub that comes to serve peers (or stops) starts the view's peer, or ends it.
  const peer = useData((st) => rtc && st.features.includes(RTC_FEATURE));
  useEffect(() => {
    if (!on) return undefined;
    screenMark("view", sessionId);
    // A wait said to a watch before this one is stale: the hub says it again for this one if the machine is still away.
    layer.store.setState((st) => (st.browserWaiting?.sessionId === sessionId ? { browserWaiting: undefined } : {}));
    void window.fleetd.hub.watch(hub, sessionId);
    screenMark("watch", sessionId);
    // Its peer alongside, where the hub and the screen's machine take one: the frames and input go straight to the
    // machine once it opens.
    const stopPeer = watchPeer(layer, sessionId, peer);
    return () => {
      stopPeer();
      void window.fleetd.hub.watch(hub, null);
    };
  }, [layer, hub, sessionId, on, peer]);
  const frame = useData((st) => (on && st.browserFrame?.sessionId === sessionId ? st.browserFrame : undefined));
  const first = frame !== undefined;
  useEffect(() => {
    if (first) screenMark("frame", sessionId);
  }, [first, sessionId]);
  useEffect(() => {
    if (frame?.jpegB64 === undefined) return;
    shown.delete(sessionId);
    shown.set(sessionId, frame);
    for (const old of shown.keys()) if (shown.size > KEEP) shown.delete(old);
  }, [frame, sessionId]);
  return frame ?? (on ? shown.get(sessionId) : undefined);
}

/** The picture under `frame`: itself when it is a JPEG, else the session's newest JPEG, which its H.264 draws over. */
export const pictureOf = (frame: BrowserFrame | undefined, sessionId: string): BrowserFrame | undefined =>
  frame?.jpegB64 !== undefined ? frame : shown.get(sessionId);

/**
 * Watches the session anew: `again` for a decoder that lost a frame (a JPEG of it, then an H.264 keyframe), `jpeg` for
 * one that can't decode at all (JPEG from then on, the hub told so).
 */
export function useWatchAgain(sessionId: string): { again: () => void; jpeg: () => void } {
  const { hub } = useDataLayer();
  const again = useCallback(() => {
    void window.fleetd.hub.watch(hub, null);
    void window.fleetd.hub.watch(hub, sessionId);
  }, [hub, sessionId]);
  const jpeg = useCallback(() => void window.fleetd.hub.watch(hub, sessionId, false), [hub, sessionId]);
  return { again, jpeg };
}

/**
 * Takes the session over (`human`) or hands it back (`agent`); the hub answers with the session as it now is, which
 * replaces it in the list at once (its browser.session event reads the list again anyway). A refusal shows as a
 * toast with the hub's reason, for the person to act on.
 */
export async function setControl(layer: DataLayer, sessionId: string, control: "human" | "agent"): Promise<boolean> {
  const outcome = await layer.call("browser_control", { sessionId, control });
  if (!outcome.ok) {
    const title = control === "human" ? "Couldn’t take over" : "Couldn’t hand back";
    toast({ title, description: outcome.error.message, key: `control:${sessionId}` });
    return false;
  }
  written(layer, outcome.output.session);
  return true;
}

/** A screen as the hub answered it after a change, written over the lists that have it. */
const written = (layer: DataLayer, now: BrowserSession): void => {
  layer.queryClient.setQueriesData<BrowserSessionsOutput>({ queryKey: ["call", "browser_sessions"] }, (old) =>
    old === undefined ? old : { ...old, sessions: old.sessions.map((s) => (s.sessionId === now.sessionId ? now : s)) },
  );
};

/**
 * Ask again, on a screen that ended before the person took it over: its agent is told to open a new one, get back to
 * the page and ask again (browser_ask_again). A refusal is a toast with the hub's reason; whether it went.
 */
export async function askAgain(layer: DataLayer, sessionId: string): Promise<boolean> {
  const outcome = await layer.call("browser_ask_again", { sessionId });
  if (!outcome.ok) {
    toast({ title: "Couldn’t ask again", description: outcome.error.message, key: `askAgain:${sessionId}` });
    return false;
  }
  written(layer, outcome.output.session);
  toast({ title: "Asked its agent again", description: "Its new browser asks you here when it’s ready.", key: `askAgain:${sessionId}` });
  return true;
}

/** Ask again, for a card's or a screen's button: `busy` while the hub answers. */
export function useAskAgain(x: { readonly id: string } | undefined): { readonly busy: boolean; readonly run: () => void } {
  const layer = useDataLayer();
  const [busy, setBusy] = useState(false);
  const run = () => {
    if (x === undefined) return;
    setBusy(true);
    void askAgain(layer, x.id).then(() => setBusy(false));
  };
  return { busy, run };
}

/** The hub feature that says it relays the address bar's inputs (navigate, back, forward, reload). */
export const NAVIGATE = "browser_navigate";

/** The address bar's controls for a page that is yours: go to an address, back, forward, reload. */
export interface PageNav {
  readonly go: (url: string) => void;
  readonly back: () => void;
  readonly forward: () => void;
  readonly reload: () => void;
}

/** What `typed` in the address bar goes to: as typed with its scheme, else https (http for this machine's own). */
export const addressOf = (typed: string): string | undefined => {
  const t = typed.trim();
  if (t === "" || /\s/u.test(t)) return undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(t)) return t;
  return /^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/iu.test(t) ? `http://${t}` : `https://${t}`;
};

/** The address bar's controls for `sessionId`, each sent as the person's input. */
export const pageNav = (hub: string, sessionId: string): PageNav => {
  const send = (input: BrowserInput) => sendInput(hub, sessionId, input);
  return {
    go: (url) => send({ kind: "navigate", url }),
    back: () => send({ kind: "back" }),
    forward: () => send({ kind: "forward" }),
    reload: () => send({ kind: "reload" }),
  };
};

/** CDP's modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8. */
export const modifiersOf = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number =>
  (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);

const BUTTONS = ["left", "middle", "right"] as const;

/** Where a point on the shown frame is in the frame's own pixels. */
export const framePoint = (clientX: number, clientY: number, box: { left: number; top: number; width: number; height: number }, frame: { width: number; height: number }) => ({
  x: Math.round(((clientX - box.left) / Math.max(1, box.width)) * frame.width),
  y: Math.round(((clientY - box.top) / Math.max(1, box.height)) * frame.height),
});

/** ⌘V on macOS, Ctrl+V elsewhere (Shift too, as a plain-text paste): a paste, not a key for the page. */
export const isPaste = (e: { key: string; code: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean }, platform: string): boolean => {
  const mod = platform === "darwin" ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  return mod && !e.altKey && (e.code === "KeyV" || e.key.toLowerCase() === "v");
};

/** A key as the page should get it; a printable one carries its text. */
export const keyInput = (e: { key: string; code: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }, action: "down" | "up"): BrowserInput => ({
  kind: "key",
  action,
  key: e.key,
  ...(e.code === "" ? {} : { code: e.code }),
  // A printable key types its character; with Ctrl or ⌘ it is a shortcut in the page, not text.
  ...(action === "down" && /^.$/u.test(e.key) && !e.ctrlKey && !e.metaKey ? { text: e.key } : {}),
  modifiers: modifiersOf(e),
});

/**
 * The handlers that send a person's input from the frame to the page while `enabled` (the page is theirs): presses,
 * releases and moves (one a frame), wheel, keys and pastes, each in the frame's pixels.
 */
export function useFrameInput(
  sessionId: string,
  frame: { width: number; height: number } | undefined,
  enabled: boolean,
  /** Where a viewport point falls on the picture when a 3D device shows it (DeviceStage), as fractions; else the element's box. */
  place?: RefObject<((clientX: number, clientY: number) => { x: number; y: number } | null) | null>,
) {
  const pending = useRef<BrowserInput | null>(null);
  const raf = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    if (raf.current !== undefined) cancelAnimationFrame(raf.current);
    raf.current = undefined;
    pending.current = null;
  }, [enabled, sessionId]);
  const { hub } = useDataLayer();
  if (!enabled || frame === undefined) return undefined;
  const send = (input: BrowserInput) => sendInput(hub, sessionId, input);
  const at = (e: PointerEvent<HTMLElement> | WheelEvent<HTMLElement>) => {
    const p = place?.current?.(e.clientX, e.clientY);
    return p === null || p === undefined ? framePoint(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect(), frame) : { x: Math.round(p.x * frame.width), y: Math.round(p.y * frame.height) };
  };
  const button = (n: number) => BUTTONS[n] ?? "none";
  return {
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      if (place?.current == null) e.currentTarget.setPointerCapture(e.pointerId);
      e.currentTarget.focus();
      send({ kind: "mouse", action: "pressed", ...at(e), button: button(e.button), clickCount: e.detail === 2 ? 2 : 1, modifiers: modifiersOf(e) });
    },
    onPointerUp: (e: PointerEvent<HTMLElement>) => {
      if (pending.current !== null) {
        send(pending.current);
        pending.current = null;
      }
      send({ kind: "mouse", action: "released", ...at(e), button: button(e.button), clickCount: e.detail === 2 ? 2 : 1, modifiers: modifiersOf(e) });
    },
    onPointerMove: (e: PointerEvent<HTMLElement>) => {
      // One move a frame at most: the newest replaces any not sent yet.
      pending.current = { kind: "mouse", action: "moved", ...at(e), button: (e.buttons & 1) === 1 ? "left" : "none", modifiers: modifiersOf(e) };
      raf.current ??= requestAnimationFrame(() => {
        raf.current = undefined;
        if (pending.current !== null) send(pending.current);
        pending.current = null;
      });
    },
    onWheel: (e: WheelEvent<HTMLElement>) => send({ kind: "mouse", action: "wheel", ...at(e), deltaX: e.deltaX, deltaY: e.deltaY, modifiers: modifiersOf(e) }),
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      // ⌘V (Ctrl+V) pastes: left alone, it becomes the paste event below, which sends this computer's clipboard. As a
      // key, it would paste the remote browser's own clipboard, which is empty.
      if (isPaste(e, window.fleetd.platform)) return;
      // The page has the keys: none of them moves focus or scrolls the app.
      e.preventDefault();
      send(keyInput(e, "down"));
    },
    onKeyUp: (e: KeyboardEvent<HTMLElement>) => {
      if (isPaste(e, window.fleetd.platform)) return;
      e.preventDefault();
      send(keyInput(e, "up"));
    },
    onPaste: (e: ClipboardEvent<HTMLElement>) => {
      const text = e.clipboardData.getData("text/plain");
      e.preventDefault();
      if (text !== "") send({ kind: "text", text: text.slice(0, 10_000) });
    },
    onContextMenu: (e: { preventDefault: () => void }) => e.preventDefault(),
  };
}

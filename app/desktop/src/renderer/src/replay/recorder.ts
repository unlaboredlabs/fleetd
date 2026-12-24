// Records one screen as a masked replay, in stretches: each starts with the whole page and ends when the window is
// hidden or nothing has been touched for a while; the next touch starts another. A chunk of its own with rrweb in it,
// which only a person who said yes loads (Replays.tsx).
import "posthog-js/dist/recorder.js";
import { REPLAY_EVENT_MAX } from "../../../shared/metricsGrant";
import { type AppCss, Cleaner, readCss } from "./clean";

/** A screen that may be recorded, as a replay's address names it. */
export type ReplayScreen = "chat" | "settings/general" | "factory" | "time";

const MARKER: Record<ReplayScreen, string> = {
  chat: '[data-screen="chat"]',
  "settings/general": '[data-screen="settings.general"]',
  factory: '[data-screen^="factory"]',
  time: '[data-screen^="time"]',
};
/** Pictures, frames and drawings as on the site, then whatever may lie over or beside a screen that isn't recorded. */
const BLOCKED = "img,picture,video,audio,canvas,svg,iframe,object,embed,[data-request],[data-vault-import],[data-screen-card],[data-screens-pill],[data-chat-hidden],#project-panel,[role='alertdialog']";
const DIALOG = "[role='dialog']";
/** Settings is a dialog over a screen of its own, which it hides. */
const SETTINGS = `[data-screen="shell"] > :not([data-sheet]),${DIALOG}:not([aria-label="Settings"])`;

const FLUSH_MS = 5_000;
const FLUSH_BYTES = 400_000;
const STILL_MS = 5 * 60_000;
/** PostHog's own limits: a replay ends after half an hour with no one there, and lasts a day at most. */
const AWAY_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

type Rrweb = { record: (options: Record<string, unknown>) => (() => void) | undefined };
const rrweb = () => (window as unknown as { __PosthogExtensions__?: { rrweb?: Rrweb } }).__PosthogExtensions__?.rrweb;

/** A version 7 UUID, whose first digits are its time, as PostHog wants a session's. */
const uuid7 = (): string => {
  const time = Date.now().toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${crypto.randomUUID().slice(15)}`;
};
const page = uuid7();
let session = { id: "", key: "", began: 0, touched: 0 };

const seen = new WeakMap<CSSStyleSheet, string>();
let css: AppCss & { readonly count: number } = { words: new Set(), attributes: new Map(), count: -1 };
/** The app's own stylesheets: a build's are all links. */
const appCss = (): AppCss => {
  const count = document.styleSheets.length;
  if (count !== css.count) {
    const sheets = [...document.styleSheets].filter((sheet) => sheet.ownerNode instanceof HTMLLinkElement);
    css = { count, ...readCss(sheets.map((sheet) => {
      const known = seen.get(sheet) ?? [...sheet.cssRules].map((rule) => rule.cssText).join("\n");
      seen.set(sheet, known);
      return known;
    })) };
  }
  return css;
};

interface Stretch {
  on: boolean;
  stop?: (() => void) | undefined;
}

export interface Recording {
  /** Ends it, sending what it still holds; `discard` drops that. */
  stop: (discard?: boolean) => void;
}

/** Records `screen` until it is stopped. `send` answers false when nothing more may go, which ends it too. */
export function recordScreen(screen: ReplayScreen, key: string, send: (part: { key: string; session: string; window: string; events: string[] }) => Promise<boolean>): Recording {
  let events: string[] = [];
  let bytes = 0;
  let stretch: Stretch | undefined;
  let ended = false;
  let touched = Date.now();
  let resuming = false;

  const flush = () => {
    if (events.length === 0) return;
    const part = { key, session: session.id, window: page, events };
    events = [];
    bytes = 0;
    void send(part).then((ok) => {
      if (!ok) stop(true);
    });
  };
  const pause = () => {
    if (stretch === undefined) return;
    stretch.on = false;
    stretch.stop?.();
    stretch = undefined;
    flush();
  };
  const begin = () => {
    resuming = false;
    if (ended || stretch !== undefined || document.hidden || document.querySelector(MARKER[screen]) === null) return;
    const now = Date.now();
    if (session.key !== key || now - session.touched > AWAY_MS || now - session.began > DAY_MS) session = { id: uuid7(), key, began: now, touched: now };
    session.touched = now;
    const mine: Stretch = { on: true };
    stretch = mine;
    const cleaner = new Cleaner(screen, appCss);
    mine.stop = rrweb()?.record({
      emit: (raw: unknown) => {
        if (!mine.on) return;
        // The screen is gone before its route is: nothing of what replaced it goes.
        if (document.querySelector(MARKER[screen]) === null) return queueMicrotask(pause);
        const event = cleaner.event(raw);
        if (event === undefined) return;
        const json = JSON.stringify(event);
        // Without one change the rest makes no sense, so the stretch ends there.
        if (json.length > REPLAY_EVENT_MAX) {
          mine.on = false;
          return queueMicrotask(pause);
        }
        if (bytes > 0 && bytes + json.length > FLUSH_BYTES) flush();
        events.push(json);
        bytes += json.length;
        if (bytes > FLUSH_BYTES) flush();
      },
      blockSelector: `${BLOCKED},${screen === "settings/general" ? SETTINGS : DIALOG}`,
      maskAllInputs: true, maskTextSelector: "*", slimDOMOptions: "all",
      inlineStylesheet: true, inlineImages: false, collectFonts: false, recordCanvas: false, recordCrossOriginIframes: false,
      sampling: { mousemove: 100, scroll: 150, input: "last" },
      // Its own failures never reach the app, nor the app's error reports.
      errorHandler: () => true,
    });
    if (!mine.on) mine.stop?.();
  };
  const resume = () => {
    if (ended || resuming || stretch !== undefined) return;
    resuming = true;
    if (typeof requestIdleCallback === "function") requestIdleCallback(begin, { timeout: 1_000 });
    else setTimeout(begin, 0);
  };
  const touch = () => {
    touched = Date.now();
    if (stretch === undefined) resume();
    else session.touched = touched;
  };
  const visible = () => (document.hidden ? pause() : resume());

  const TOUCHES = ["pointerdown", "keydown", "wheel", "pointermove"] as const;
  for (const kind of TOUCHES) window.addEventListener(kind, touch, { passive: true, capture: true });
  document.addEventListener("visibilitychange", visible);
  const timer = setInterval(() => (Date.now() - touched > STILL_MS ? pause() : flush()), FLUSH_MS);

  function stop(discard = false) {
    if (ended) return;
    ended = true;
    clearInterval(timer);
    for (const kind of TOUCHES) window.removeEventListener(kind, touch, { capture: true });
    document.removeEventListener("visibilitychange", visible);
    if (discard) events = [];
    pause();
  }
  begin();
  return { stop };
}

// A project's or agent's live screen on the phone, as plain logic: which screens a chat counts live (the mark in its
// bar, and the sheet of their pictures it opens) and which few it shows as a card in its thread (one asking for the person now), and what each says, who has control, where a touch on the shown frame lands in the frame's own pixels (through the pinch zoom),
// what a finger does to the page (a tap clicks, a drag scrolls, a touch held first presses and drags, as for a slider
// or a press-and-hold captcha), what typing sends, and how often a frame is drawn. The hub's browser_watch,
// browser_input and browser_control carry it (contracts browser.rs), as the desktop's live view does; nothing here
// touches React Native, so it is unit-tested. The geometry runs in gestures on the UI thread too: worklets.
import type { BrowserFrame, BrowserInput, BrowserSession } from "./desktop";

/** Who drives a screen now: its agent, the person, or the agent again from its next step. */
export type Control = "agent" | "human" | "handing_back";

/**
 * The screen's control as the hub lists it (browser_control's answer and each browser.session event keep it current),
 * else as its newest frame says it: a still page sends no new frame when its control changes.
 */
export const controlOf = (session: Pick<BrowserSession, "control"> | undefined, frame: Pick<BrowserFrame, "control"> | undefined): Control => {
  const c = session?.control ?? frame?.control;
  return c === "human" ? "human" : c === "handing_back" ? "handing_back" : "agent";
};

/** A screen as the phone shows it: in the bar's sheet, and in its chat while it asks for the person. */
export interface ScreenCard {
  readonly id: string;
  /** When it opened. */
  readonly at: string;
  /** It has ended. */
  readonly ended: boolean;
  /** Its task finished: when the hub ends it, unless the task is woken again. */
  readonly closesAt?: string;
  /** Its agent asked the person to take over, and waits: why, in its words. */
  readonly reason?: string;
  readonly purpose: string;
  readonly kind: "browser" | "android" | "ios" | "linux_desktop" | "mac";
  readonly model?: string;
  readonly control: Control;
  /** A person opened it themselves (New screen): theirs to drive, with no agent to hand it to. */
  readonly own: boolean;
  /**
   * It ended while its agent asked the person to take it over, before they did (its machine restarted, or it waited too
   * long): no Take Over, Ask Again instead, until the person asked its agent again.
   */
  readonly endedAsking?: { readonly askedAgain: boolean };
}

/** What a screen that ended before the person took it over says, and once they asked its agent again. */
export const ENDED_ASKING = "This browser session ended before you took over";
export const ASKED_AGAIN = "Its agent was asked to open a new one and ask you again";

const KINDS = new Set(["android", "ios", "linux_desktop", "mac"]);

export const cardOf = (s: BrowserSession): ScreenCard => ({
  id: s.sessionId,
  at: s.startedAt,
  ended: s.state !== "live",
  ...(s.closesAt === undefined ? {} : { closesAt: s.closesAt }),
  ...(s.takeoverReason === undefined || s.control !== "agent" ? {} : { reason: s.takeoverReason }),
  purpose: s.purpose,
  ...(s.model === undefined ? {} : { model: s.model }),
  kind: KINDS.has(s.kind ?? "") ? (s.kind as ScreenCard["kind"]) : "browser",
  control: controlOf(s, undefined),
  own: s.openedBy !== undefined,
  ...(s.endedAsking === undefined || s.state === "live" ? {} : { endedAsking: { askedAgain: s.endedAsking.askedAgain !== undefined } }),
});

/**
 * Whether a screen counts live in its chat: open, and its task still at work (a lead's has none), or a person in it
 * (theirs, taken over, or asked for). A finished task's screen stays open a while in case the task is woken again, until
 * the time the hub says (`closesAt`), yet nobody works in it: it is only in the list of the chat's screens.
 */
export const liveNow = (s: BrowserSession): boolean =>
  s.state === "live" && (s.closesAt === undefined || s.openedBy !== undefined || s.takeoverReason !== undefined || controlOf(s, undefined) !== "agent");

/**
 * Whether a screen has a card in its chat: only while its agent asks the person to take over (a captcha, a sign-in)
 * and waits, or it ended while it asked, before the person took it over, until they ask its agent again from the card.
 * Once the person took it, it was handed back or it ended otherwise, the card is gone, as every other screen's, old
 * ones too: the live ones are in the bar's mark and its sheet (screens/ScreenCards.tsx), the rest on its agent's page
 * and in the sheet.
 */
export const inChat = (s: BrowserSession): boolean =>
  s.state === "live" ? s.control === "agent" && s.takeoverReason !== undefined : s.endedAsking !== undefined && s.endedAsking.askedAgain === undefined;

/** A screen as a hub that keeps its ask sends it: `asked` (contracts BrowserSession) from its first request_takeover on. */
type MaybeAsked = BrowserSession & { readonly asked?: { readonly at: string; readonly reason: string } };

/** Where a screen's card stands in its thread: when its ask began (a new ask after a hand back begins anew; an older hub keeps no `asked`: when it opened). */
const chatAt = (s: BrowserSession): string => (s as MaybeAsked).asked?.at ?? s.startedAt;

/** One ask of one screen: a new ask of the same screen is another. */
export const askOf = (s: BrowserSession): string => `${s.sessionId} ${chatAt(s)}`;
const NO_ASKS: ReadonlySet<string> = new Set();

/**
 * The cards a chat's thread shows, where each stands (chatView.ts withScreens): those that ask, and those of `held`,
 * asks seen in this chat while it is open, whose cards stay where they were, so nothing around them moves.
 */
export const chatScreens = (sessions: readonly BrowserSession[] | undefined, held: ReadonlySet<string> = NO_ASKS): { readonly id: string; readonly at: string }[] =>
  (sessions ?? []).filter((s) => inChat(s) || held.has(askOf(s))).map((s) => ({ id: s.sessionId, at: chatAt(s) }));

/** The chats whose open screens include an agent's: read again as agents finish or are woken. */
export const screensOfAgents = (screens: Readonly<Record<string, readonly BrowserSession[]>>): string[] =>
  Object.keys(screens).filter((key) => screens[key]!.some((s) => s.state === "live" && s.taskId !== undefined));

const askingFirst = (a: ScreenCard, b: ScreenCard): number => Number(b.reason !== undefined) - Number(a.reason !== undefined);

/** The screens a chat counts live, the ones asking for you first. */
export const screenCards = (sessions: readonly BrowserSession[] | undefined): readonly ScreenCard[] =>
  (sessions ?? [])
    .filter(liveNow)
    .map(cardOf)
    .sort(askingFirst);

/** The screens still open whose task finished: the list's last section. */
export const finishedCards = (sessions: readonly BrowserSession[] | undefined): readonly ScreenCard[] =>
  (sessions ?? []).filter((s) => s.state === "live" && !liveNow(s)).map(cardOf);

/** The screens that ended, the newest first: the sheet's last section, each one's agent's page has them too. */
export const endedSessions = (sessions: readonly BrowserSession[] | undefined): BrowserSession[] =>
  (sessions ?? []).filter((s) => s.state !== "live").sort((a, b) => Date.parse(b.endedAt ?? b.startedAt) - Date.parse(a.endedAt ?? a.startedAt));

/** The widest a live screen's picture in the sheet grows: a narrow phone shows two a row, the iPhone Duo unfolded more. */
export const THUMB_MAX = 240;

/** How many pictures a row of the sheet holds at `width` points: at least two, more as they fit. */
export const thumbColumns = (width: number): number => (width <= 0 ? 0 : Math.max(2, Math.ceil(width / THUMB_MAX)));

/**
 * What a chat's bar says of its live screens (screens/ScreenCards.tsx ScreensLive), beside its title: "4 live", with a
 * warm dot while one asks for you (its card in the thread says why); a tap opens the sheet of their pictures. Undefined
 * with none.
 */
export interface Live {
  readonly count: number;
  /** How many ask for you now. */
  readonly asking: number;
  /** For VoiceOver: "4 live screens, 1 asking for you". */
  readonly label: string;
}

export const liveOf = (cards: readonly ScreenCard[]): Live | undefined => {
  const count = cards.length;
  if (count === 0) return undefined;
  const asking = cards.filter((c) => c.reason !== undefined).length;
  const live = `${String(count)} live ${count === 1 ? "screen" : "screens"}`;
  return { count, asking, label: asking === 0 ? live : `${live}, ${String(asking)} asking for you` };
};

/** What a screen is, in a word: "browser", "Android emulator"… */
export const KIND_WORD: Record<ScreenCard["kind"], string> = {
  browser: "browser",
  android: "Android emulator",
  ios: "iOS simulator",
  linux_desktop: "desktop",
  mac: "Agents' Mac screen",
};

/** A card's title: "Nova needs you" while it asks, else "Nova's browser". */
export const cardTitle = (card: ScreenCard, who: string): string => (card.reason !== undefined ? `${who} needs you` : card.own ? `Your ${KIND_WORD[card.kind]}` : `${who}'s ${KIND_WORD[card.kind]}`);

/** The live view's line under its title: who drives. */
export const controlLine = (control: Control, who: string, own: boolean): string =>
  control === "human" ? (own ? "Yours" : "You have control") : control === "handing_back" ? `Back to ${who} at its next step` : `${who} has control`;

/** A page's host for the bar, or "" when the frame says no URL. */
export const hostOf = (url: string | undefined): string => {
  if (url === undefined || url === "") return "";
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/iu.exec(url);
  return m?.[1]?.replace(/^www\./u, "").replace(/:\d+$/u, "") ?? "";
};

// ---- geometry: the frame fit in its box, zoomed and moved by a pinch ----

export interface Size {
  readonly width: number;
  readonly height: number;
}

/** How far in a pinch zooms. */
export const MAX_ZOOM = 4;

/** The zoom and offset (from the box's centre) a pinch made; zoom 1, offset 0: the frame fits the box whole. */
export interface View {
  readonly zoom: number;
  readonly x: number;
  readonly y: number;
}

/** Points per frame pixel at zoom 1: the whole frame fits the box. */
const fitScale = (box: Size, frame: Size): number => {
  "worklet";
  return Math.min(box.width / Math.max(1, frame.width), box.height / Math.max(1, frame.height));
};

/** The farthest the frame's centre moves from the box's, each way, at `zoom`: it never leaves a gap it could fill. */
const reachOf = (box: Size, frame: Size, zoom: number, fit: number): { x: number; y: number } => {
  "worklet";
  const s = fit * zoom;
  return { x: Math.max(0, (frame.width * s - box.width) / 2), y: Math.max(0, (frame.height * s - box.height) / 2) };
};

/** A view kept in bounds: zoom 1..MAX_ZOOM, the offset inside its reach. */
export const clampView = (box: Size, frame: Size, v: View, fit = fitScale(box, frame)): View => {
  "worklet";
  const zoom = Math.min(MAX_ZOOM, Math.max(1, v.zoom));
  const r = reachOf(box, frame, zoom, fit);
  // + 0: no -0 where it can't move.
  return { zoom, x: Math.min(r.x, Math.max(-r.x, v.x)) + 0, y: Math.min(r.y, Math.max(-r.y, v.y)) + 0 };
};

/**
 * Where a point in the box (from its top left) is in the frame's pixels, through the view; null off the frame (the
 * bars beside a frame narrower than the box). `fit`: the frame's points per pixel at rest when it is drawn smaller
 * than the box fits it (a phone's picture inside its device's bezel).
 */
export const toFrame = (p: { x: number; y: number }, box: Size, frame: Size, v: View, fit = fitScale(box, frame)): { x: number; y: number } | null => {
  const s = fit * v.zoom;
  const x = (p.x - box.width / 2 - v.x) / s + frame.width / 2;
  const y = (p.y - box.height / 2 - v.y) / s + frame.height / 2;
  if (x < 0 || y < 0 || x > frame.width || y > frame.height) return null;
  return { x: Math.round(x), y: Math.round(y) };
};

/** Frame pixels per point at this view: a finger's move in points, in the page's pixels. */
export const pixelsPerPoint = (box: Size, frame: Size, v: View, fit = fitScale(box, frame)): number => 1 / Math.max(1e-6, fit * v.zoom);

// ---- a finger on the page: tap, drag to scroll, hold to press and drag ----

/** Moving this far (points) before the hold makes a touch a scroll. */
export const SLOP = 8;
/** Held this long without moving, a touch presses: what follows drags with the button down. */
const HOLD_MS = 350;
/** A second tap this soon after the first lifted, and this near, is a double click. */
export const DOUBLE_MS = 300;
const DOUBLE_NEAR = 24;

type Point = { readonly x: number; readonly y: number };

/** Where a touch is, on screen (points in the box) and in the frame (null off it). */
export interface Touch {
  readonly at: Point;
  readonly frame: Point | null;
  readonly t: number;
}

export type Finger =
  | { readonly t: "idle"; readonly lastTap?: Touch }
  | { readonly t: "down"; readonly start: Touch; readonly lastTap?: Touch }
  | { readonly t: "scrolling"; readonly last: Point; readonly anchor: Point }
  | { readonly t: "holding"; readonly last: Point };

export const IDLE: Finger = { t: "idle" };

export interface Step {
  readonly finger: Finger;
  readonly send: readonly BrowserInput[];
}

const mouse = (action: "pressed" | "released" | "moved", at: Point, clickCount = 1): BrowserInput =>
  action === "moved" ? { kind: "mouse", action, x: at.x, y: at.y, button: "left" } : { kind: "mouse", action, x: at.x, y: at.y, button: "left", clickCount };

/** The pointer comes to a point first, button up, as a mouse does before it presses: a page's hover and focus follow it. */
const hover = (at: Point): BrowserInput => ({ kind: "mouse", action: "moved", x: at.x, y: at.y, button: "none" });

const near = (a: Point, b: Point, d: number): boolean => Math.hypot(a.x - b.x, a.y - b.y) <= d;

/** A finger lands. Off the frame, it does nothing. */
export const fingerDown = (f: Finger, touch: Touch): Step => {
  const lastTap = f.t === "idle" || f.t === "down" ? f.lastTap : undefined;
  return { finger: touch.frame === null ? { t: "idle" } : { t: "down", start: touch, ...(lastTap === undefined ? {} : { lastTap }) }, send: [] };
};

/**
 * The finger moved. Past the slop before the hold, it scrolls: the page moves with the finger (a wheel the other way,
 * in the frame's pixels, `scale` of them a point). Held, it drags with the button down.
 */
export const fingerMove = (f: Finger, touch: Touch, scale: number): Step => {
  if (f.t === "down") {
    if (near(touch.at, f.start.at, SLOP) || f.start.frame === null) return { finger: f, send: [] };
    return fingerMove({ t: "scrolling", last: f.start.at, anchor: f.start.frame }, touch, scale);
  }
  if (f.t === "scrolling") {
    const dx = (touch.at.x - f.last.x) * scale;
    const dy = (touch.at.y - f.last.y) * scale;
    const send: BrowserInput[] = dx === 0 && dy === 0 ? [] : [{ kind: "mouse", action: "wheel", x: f.anchor.x, y: f.anchor.y, deltaX: -dx, deltaY: -dy }];
    return { finger: { ...f, last: touch.at }, send };
  }
  if (f.t === "holding" && touch.frame !== null) return { finger: { t: "holding", last: touch.frame }, send: [mouse("moved", touch.frame)] };
  return { finger: f, send: [] };
};

/** The hold's time came with the finger still down and still: it presses where it landed. */
export const fingerHeld = (f: Finger): Step => {
  if (f.t !== "down" || f.start.frame === null) return { finger: f, send: [] };
  return { finger: { t: "holding", last: f.start.frame }, send: [hover(f.start.frame), mouse("pressed", f.start.frame)] };
};

/** The finger lifts: a tap clicks (twice, soon after another nearby), a hold releases, a scroll just ends. */
export const fingerUp = (f: Finger, touch: Touch): Step => {
  if (f.t === "holding") return { finger: IDLE, send: [mouse("released", touch.frame ?? f.last)] };
  if (f.t !== "down" || f.start.frame === null) return { finger: IDLE, send: [] };
  const at = f.start.frame;
  // From the first tap's lift to the second's touch.
  const double = f.lastTap !== undefined && f.start.t - f.lastTap.t <= DOUBLE_MS && near(f.start.at, f.lastTap.at, DOUBLE_NEAR);
  const n = double ? 2 : 1;
  return { finger: double ? IDLE : { t: "idle", lastTap: touch }, send: [hover(at), mouse("pressed", at, n), mouse("released", at, n)] };
};

/** The touch was taken away (a second finger came for a pinch, the view closed): a press held is let go. */
export const fingerCancel = (f: Finger): Step => (f.t === "holding" ? { finger: IDLE, send: [mouse("released", f.last)] } : { finger: IDLE, send: [] });

// ---- typing: the phone's keyboard into a hidden field, what changed in it sent to the page ----

const key = (k: string): BrowserInput[] => [
  { kind: "key", action: "down", key: k, code: k },
  { kind: "key", action: "up", key: k, code: k },
];

/** The keyboard's delete: the empty field changes nothing, so its key press says it. */
export const BACKSPACE: readonly BrowserInput[] = key("Backspace");

/** Return on the keyboard: Enter for the page. */
export const ENTER: readonly BrowserInput[] = key("Enter");

// A mark, a variation selector, a skin tone, an emoji tag or a keycap belongs to the character before it, and the
// character after a zero-width joiner to the one before the joiner: one delete takes them all.
const joinsBefore = (cp: number): boolean =>
  cp === 0x200d ||
  (cp >= 0x0300 && cp <= 0x036f) ||
  (cp >= 0x1ab0 && cp <= 0x1aff) ||
  (cp >= 0x1dc0 && cp <= 0x1dff) ||
  (cp >= 0x20d0 && cp <= 0x20ff) ||
  (cp >= 0xfe00 && cp <= 0xfe0f) ||
  (cp >= 0xfe20 && cp <= 0xfe2f) ||
  (cp >= 0x1f3fb && cp <= 0x1f3ff) ||
  (cp >= 0xe0020 && cp <= 0xe007f);
const flagHalf = (cp: number): boolean => cp >= 0x1f1e6 && cp <= 0x1f1ff;

/** The characters a delete takes one at a time: an emoji with its skin tone, a flag, a letter with its accent each one. */
export const characters = (text: string): string[] => {
  const out: string[] = [];
  let joined = false;
  let halves = 0;
  for (const c of text) {
    const cp = c.codePointAt(0) ?? 0;
    const pair = flagHalf(cp) && halves % 2 === 1;
    if (out.length > 0 && (joined || joinsBefore(cp) || pair)) out[out.length - 1] += c;
    else out.push(c);
    joined = cp === 0x200d;
    halves = flagHalf(cp) ? halves + 1 : 0;
  }
  return out;
};

/**
 * What the page needs for the hidden field going from `held` to `next`: a delete for each character gone since where
 * they differ, then what is new from there as text (up to the hub's 10,000 characters a text). A key adds one, a delete
 * takes one, and a paste, a dictated phrase, a suggestion picked or an autocorrection replaces only what it changed.
 */
export const typed = (held: string, next: string): BrowserInput[] => {
  const was = characters(held);
  const now = characters(next);
  let same = 0;
  while (same < was.length && same < now.length && was[same] === now[same]) same++;
  const out: BrowserInput[] = [];
  for (let i = same; i < was.length; i++) out.push(...BACKSPACE);
  const added = now.slice(same).join("").slice(0, 10_000);
  if (added !== "") out.push({ kind: "text", text: added });
  return out;
};

/**
 * The hidden field the keyboard types into, as the page should hear it. The field keeps what was typed: emptying it
 * from JavaScript as each change came didn't hold on iOS, so each change came with all before it ("h", "he", "hel")
 * and the page got "hhehel". Only the difference from what it held goes, and a delete with it empty goes as a key.
 */
export class KeyField {
  #held = "";

  /** The field's text is `next` now. */
  changed(next: string): BrowserInput[] {
    const out = typed(this.#held, next);
    this.#held = next;
    return out;
  }

  /** A key pressed, before the field changes: a delete in the empty field changes nothing, so it goes as a key. */
  pressed(key: string): readonly BrowserInput[] {
    return key === "Backspace" && this.#held === "" ? BACKSPACE : [];
  }

  /** A new, empty field (the keyboard was put away). */
  reset(): void {
    this.#held = "";
  }
}

// ---- frames: the newest drawn at most so often, the last one always ----

/** The most frames a second the phone draws: a page's screencast can send 25, more than a phone needs to follow it. */
export const MAX_FPS = 12;

/**
 * Paces the frames drawn: one at once, then at most one each `gapMs`, always the newest, and the last of a burst once
 * its gap is up (a page that stops changing shows how it ended). `later` and `cancel` are timers, faked in tests.
 */
export class FramePacer<T> {
  readonly #show: (frame: T) => void;
  readonly #gapMs: number;
  readonly #now: () => number;
  readonly #later: (run: () => void, ms: number) => unknown;
  readonly #cancel: (timer: unknown) => void;
  #shownAt = -Infinity;
  #pending: T | undefined;
  #timer: unknown;

  constructor(show: (frame: T) => void, options: { gapMs?: number; now?: () => number; later?: (run: () => void, ms: number) => unknown; cancel?: (timer: unknown) => void } = {}) {
    this.#show = show;
    this.#gapMs = options.gapMs ?? Math.round(1000 / MAX_FPS);
    this.#now = options.now ?? Date.now;
    this.#later = options.later ?? ((run, ms) => setTimeout(run, ms));
    this.#cancel = options.cancel ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  }

  offer(frame: T): void {
    const wait = this.#shownAt + this.#gapMs - this.#now();
    if (wait <= 0 && this.#timer === undefined) return this.#draw(frame);
    this.#pending = frame;
    this.#timer ??= this.#later(() => {
      this.#timer = undefined;
      const next = this.#pending;
      this.#pending = undefined;
      if (next !== undefined) this.#draw(next);
    }, Math.max(0, wait));
  }

  stop(): void {
    if (this.#timer !== undefined) this.#cancel(this.#timer);
    this.#timer = undefined;
    this.#pending = undefined;
  }

  #draw(frame: T): void {
    this.#shownAt = this.#now();
    this.#show(frame);
  }
}

// ---- New Screen: a screen of the person's own, for a project ----

/** The hub feature that says it opens people's screens (`screen_open`): without it, New Screen isn't offered. */
export const NEW_SCREEN = "screen_open";

/** A person's wait for a screen of their own (browser_sessions' `waits`, the hub's ScreenWait), as New Screen follows it. */
export interface Wait {
  readonly waitId: string;
  readonly stage?: string | undefined;
  readonly ahead?: number | undefined;
  readonly threadId?: string | undefined;
  readonly error?: string | undefined;
}

/**
 * Where a wait is, once its project's screens are read again: still waiting (its place in line), failed (why), or
 * opened (its screen, live and the person's: the one on the thread the wait named, else the newest opened since it
 * began).
 */
export const waitOutcome = (
  read: { readonly sessions: readonly BrowserSession[]; readonly waits?: readonly Wait[] | undefined },
  wait: Wait,
  since: string,
): { readonly t: "waiting"; readonly wait: Wait } | { readonly t: "failed"; readonly error: string } | { readonly t: "opened"; readonly sessionId: string } | { readonly t: "gone" } => {
  const now = read.waits?.find((w) => w.waitId === wait.waitId);
  if (now !== undefined) return now.stage === "failed" ? { t: "failed", error: now.error ?? "It didn't open." } : { t: "waiting", wait: now };
  const mine = read.sessions.filter((s) => s.state === "live" && s.openedBy !== undefined);
  const opened = wait.threadId === undefined ? mine.find((s) => s.startedAt >= since) : mine.find((s) => s.threadId === wait.threadId);
  return opened === undefined ? { t: "gone" } : { t: "opened", sessionId: opened.sessionId };
};

/** A wait in words, under New Screen's button. */
export const waitLine = (w: Wait, machine: string): string => {
  if (w.stage === "starting" || w.stage === "installing") return `Starting it on ${machine}…`;
  const ahead = w.ahead ?? 0;
  return ahead === 0 ? `${machine} has no room for another screen yet: you're next.` : `${machine} has no room for another screen yet: ${String(ahead)} ${ahead === 1 ? "person" : "people"} ahead of you.`;
};

// ---- the address bar: where a browser you drive goes ----

/**
 * A page's own moves, which a person driving a browser sends (contracts browser.rs BrowserInput, from #923): an address,
 * back, forward, reload. The node takes only http and https addresses.
 */
export type Navigation = { readonly kind: "navigate"; readonly url: string } | { readonly kind: "back" } | { readonly kind: "forward" } | { readonly kind: "reload" };

/** The `ready` feature that says the hub takes the page moves (contracts app.rs APP_FEATURES, from #923). */
export const NAVIGATE = "browser_navigate";

/**
 * Whether the address bar, Reload, Back and Forward are offered: on a hub that takes them (`served`), for a browser (a
 * device's screen has none), yours to drive, still running.
 */
export const addressable = (served: boolean, kind: ScreenCard["kind"] | undefined, control: Control, ended: boolean): boolean =>
  served && kind === "browser" && control === "human" && !ended;

/** Where a search goes when what was typed isn't an address. */
export const SEARCH = "https://www.google.com/search?q=";

/**
 * What the address bar sends for what was typed, as Safari reads it: an http(s) URL as it is; a host (`booking.com`,
 * `localhost:5173`, an IP) with https (http for a local one); anything else a search. Null for nothing, or for another
 * scheme (`javascript:`, `file:`), which the node refuses anyway.
 */
export const addressOf = (typedText: string): string | null => {
  const text = typedText.trim();
  if (text === "") return null;
  if (/^https?:\/\//iu.test(text)) return text.slice(0, 2048);
  // A scheme other than http(s): `javascript:…`, `file:…`, `about:…`. A host with a port (`localhost:5173`) isn't one.
  if (/^[a-z][a-z0-9+.-]*:(?!\d)/iu.test(text)) return null;
  if (!/\s/u.test(text) && /^(localhost|\d{1,3}(\.\d{1,3}){3}|[^\s/.]+(\.[^\s/.]+)+)(:\d+)?(\/.*)?$/iu.test(text)) {
    const local = /^(localhost|127\.|10\.|192\.168\.|100\.)/u.test(text);
    return `${local ? "http" : "https"}://${text}`.slice(0, 2048);
  }
  return `${SEARCH}${encodeURIComponent(text)}`.slice(0, 2048);
};

// ---- the finger on the JS thread ----

/** What a finger on the page needs, read when each touch happens (never kept from when the view first drew). */
export interface TouchDeps {
  /** Whether the page is the person's to drive now. */
  readonly yours: () => boolean;
  /** Where a point in the box is, on screen and in the frame, now. */
  readonly where: (x: number, y: number) => Touch;
  /** Frame pixels per point at the view's zoom now. */
  readonly scale: () => number;
  readonly send: (input: BrowserInput) => void;
  readonly later?: (run: () => void, ms: number) => unknown;
  readonly cancel?: (timer: unknown) => void;
}

/**
 * One finger on the page, as the live view's gesture hands it over: the finger's steps above, the hold's timer, and
 * whether the touch is the page's at all, decided as it lands from what `yours` says then. The gesture's own callbacks
 * run on the UI thread, where a value they captured stays as it was when the view first drew (the page not yet
 * yours), so they decide nothing: they only hand each touch here.
 */
export class PageTouches {
  readonly #deps: TouchDeps;
  #finger: Finger = IDLE;
  #hold: unknown;
  /** This touch went to a second finger (a pinch), or was never the page's. */
  #off = false;
  #mine = false;

  constructor(deps: TouchDeps) {
    this.#deps = deps;
  }

  down(x: number, y: number): void {
    this.#off = false;
    this.#mine = this.#deps.yours();
    this.#clearHold();
    if (!this.#mine) return;
    this.#apply(fingerDown(this.#finger, this.#deps.where(x, y)));
    this.#hold = (this.#deps.later ?? ((run, ms) => setTimeout(run, ms)))(() => {
      this.#hold = undefined;
      this.#apply(fingerHeld(this.#finger));
    }, HOLD_MS);
  }

  move(x: number, y: number, pointers: number): void {
    if (this.#off || !this.#mine) return;
    // A second finger: it's a pinch, not a touch on the page.
    if (pointers > 1) {
      this.#off = true;
      this.#clearHold();
      return this.#apply(fingerCancel(this.#finger));
    }
    const before = this.#finger.t;
    this.#apply(fingerMove(this.#finger, this.#deps.where(x, y), this.#deps.scale()));
    if (before === "down" && (this.#finger as Finger).t === "scrolling") this.#clearHold();
  }

  /**
   * A second finger landed: it's a pinch, not a touch on the page. The one-finger gesture then ends without an update
   * that says so, and its lift must not click.
   */
  pinch(): void {
    if (!this.#mine || this.#off) return;
    this.#off = true;
    this.#clearHold();
    this.#apply(fingerCancel(this.#finger));
  }

  /**
   * The finger lifted. A quick tap never moves far enough to start the gesture, which then ends as "cancelled": that
   * is a tap all the same, so only a second finger (pinch) cancels a touch here.
   */
  up(x: number, y: number): void {
    this.#clearHold();
    if (!this.#mine) return;
    this.#mine = false;
    this.#apply(this.#off ? fingerCancel(this.#finger) : fingerUp(this.#finger, this.#deps.where(x, y)));
  }

  /** The page stopped being the person's (handed back, ended) or the view closed: a press held is let go. */
  release(): void {
    this.#clearHold();
    this.#mine = false;
    this.#apply(fingerCancel(this.#finger));
  }

  #apply(step: Step): void {
    this.#finger = step.finger;
    for (const input of step.send) this.#deps.send(input);
  }

  #clearHold(): void {
    if (this.#hold !== undefined) (this.#deps.cancel ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.#hold);
    this.#hold = undefined;
  }
}

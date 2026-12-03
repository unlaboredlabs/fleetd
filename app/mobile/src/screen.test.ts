import { describe, expect, it } from "vitest";
import { withScreens, threadRows } from "./chatView";
import type { BrowserInput, BrowserSession, ChatItem } from "./desktop";
import {
  addressable,
  addressOf,
  BACKSPACE,
  cardOf,
  cardTitle,
  characters,
  chatScreens,
  endedSessions,
  clampView,
  controlLine,
  controlOf,
  DOUBLE_MS,
  ENTER,
  fingerCancel,
  fingerDown,
  fingerHeld,
  fingerMove,
  finishedCards,
  fingerUp,
  FramePacer,
  hostOf,
  IDLE,
  KeyField,
  MAX_ZOOM,
  PageTouches,
  pixelsPerPoint,
  screensOfAgents,
  screenCards,
  SEARCH,
  SLOP,
  liveOf,
  thumbColumns,
  toFrame,
  waitLine,
  waitOutcome,
  type Finger,
  type Touch,
} from "./screen";

const AT = "2026-10-31T10:00:00.000Z";

const screen = (sessionId: string, extra: Partial<BrowserSession> = {}): BrowserSession => ({
  sessionId,
  projectRef: { machineId: "devbox", projectId: "inbox" },
  threadId: "th-1",
  purpose: "Book the hotel",
  state: "live",
  control: "agent",
  startedAt: AT,
  ...extra,
});

describe("a chat's screen cards", () => {
  it("show its live screens, the one asking for you first, and say what each is", () => {
    const cards = screenCards([
      screen("B1", { kind: "android" }),
      screen("B2", { takeoverReason: "Solve the captcha on booking.com" }),
      screen("B3", { state: "recorded" }),
    ]);
    expect(cards.map((c) => c.id)).toEqual(["B2", "B1"]);
    expect(cardTitle(cards[0]!, "Nova")).toBe("Nova needs you");
    expect(cards[0]!.reason).toBe("Solve the captcha on booking.com");
    expect(cardTitle(cards[1]!, "Nova")).toBe("Nova's Android emulator");
    expect(screenCards(undefined)).toEqual([]);
  });

  it("stop asking once a person has control, and name a person's own screen as theirs", () => {
    const [taken] = screenCards([screen("B2", { takeoverReason: "Solve the captcha", control: "human" })]);
    expect(taken!.reason).toBeUndefined();
    expect(taken!.control).toBe("human");
    const [own] = screenCards([screen("B4", { openedBy: { personId: "p1", name: "Ann" } as NonNullable<BrowserSession["openedBy"]> })]);
    expect(cardTitle(own!, "Nova")).toBe("Your browser");
  });
});

describe("which screens a chat counts live", () => {
  it("leaves out a finished task's screen, still open, unless a person is in it, and lists it apart", () => {
    const CLOSES = "2026-10-31T10:30:00.000Z";
    const sessions = [
      screen("B1", { taskId: "T1" }),
      screen("B2", { taskId: "T3", closesAt: CLOSES }),
      screen("B4"),
      screen("B5", { taskId: "T3", closesAt: CLOSES, control: "human" }),
      screen("B6", { taskId: "T3", closesAt: CLOSES, takeoverReason: "Sign in" }),
      screen("B7", { taskId: "T1", state: "recorded" }),
    ];
    expect(screenCards(sessions).map((c) => c.id)).toEqual(["B6", "B1", "B4", "B5"]);
    expect(finishedCards(sessions).map((c) => [c.id, c.closesAt])).toEqual([["B2", CLOSES]]);
  });

  it("reads again the chats with an agent's open screen as agents finish or are woken", () => {
    expect(screensOfAgents({ a: [screen("B1", { taskId: "T1" })], b: [screen("B2")], c: [screen("B3", { taskId: "T2", state: "recorded" })] })).toEqual(["a"]);
  });
});

describe("which screens a chat's thread shows", () => {
  /** A newer hub's screen that asked for the person (contracts BrowserSession `asked`), kept for its life. */
  const asked = (sessionId: string, at: string, extra: Partial<BrowserSession> = {}): BrowserSession => ({ ...screen(sessionId, extra), asked: { at, reason: "Solve the captcha" } }) as BrowserSession;
  const message = (id: string, at: string): ChatItem => ({ id, author: "lead", kind: "message", text: id, at, attachments: [], state: "sent" });
  const rows = threadRows([message("a", "2026-10-31T09:00:00.000Z"), message("b", "2026-10-31T11:00:00.000Z")], undefined, undefined, { timeZone: "UTC" });
  const names = (sessions: BrowserSession[]) => withScreens(rows, chatScreens(sessions), false).map((r) => (r.t === "item" ? r.id : r.t === "screen" ? r.sessionId : r.t));

  it("has no card for an agent's screen, live, its task finished, or ended, old ones too", () => {
    const sessions = [
      screen("B1", { kind: "ios" }),
      screen("B2", { closesAt: "2026-10-31T12:00:00.000Z", taskId: "T1" }),
      screen("B3", { state: "recorded", endedAt: "2026-10-31T10:30:00.000Z" }),
      screen("B4", { control: "human" }),
    ];
    expect(chatScreens(sessions)).toEqual([]);
    expect(names(sessions)).toEqual(["day", "a", "b"]);
  });

  it("has one card for a screen asking for you now, between the messages where it asked", () => {
    const sessions = [screen("B1"), asked("B2", "2026-10-31T10:30:00.000Z", { takeoverReason: "Solve the captcha" }), screen("B3", { state: "recorded" })];
    expect(names(sessions)).toEqual(["day", "a", "B2", "b"]);
  });

  it("drops the card once the person took it over, it was handed back, or it ended", () => {
    const at = "2026-10-31T10:30:00.000Z";
    for (const extra of [{ control: "human" }, { control: "handing_back" }, { state: "recorded" }, { state: "lost" }] as const) {
      expect(names([asked("B2", at, { takeoverReason: "Solve the captcha", ...extra })])).toEqual(["day", "a", "b"]);
    }
    // Asked once, back at work: no card either.
    expect(names([asked("B2", at)])).toEqual(["day", "a", "b"]);
  });

  it("on an older hub, which keeps no ask, stands the card where the screen opened", () => {
    expect(chatScreens([screen("B1", { takeoverReason: "Sign in to booking.com" })])).toEqual([{ id: "B1", at: AT }]);
    expect(chatScreens([screen("B1", { takeoverReason: "Sign in to booking.com", state: "recorded" })])).toEqual([]);
  });
});

describe("the sheet of a chat's screens", () => {
  it("lists the ended ones newest first", () => {
    const sessions = [screen("B1", { state: "recorded", endedAt: "2026-10-31T10:10:00.000Z" }), screen("B2"), screen("B3", { state: "lost", endedAt: "2026-10-31T10:20:00.000Z" })];
    expect(endedSessions(sessions).map((s) => s.sessionId)).toEqual(["B3", "B1"]);
  });

  it("shows two pictures a row on a narrow phone, more on a wide one", () => {
    expect(thumbColumns(0)).toBe(0);
    expect(thumbColumns(358)).toBe(2);
    expect(thumbColumns(780)).toBe(4);
  });
});

describe("what a chat's bar says of its live screens", () => {
  it("is nothing with none, else how many are live", () => {
    expect(liveOf([])).toBeUndefined();
    expect(liveOf(screenCards([screen("B1")]))).toEqual({ count: 1, asking: 0, label: "1 live screen" });
    expect(liveOf(screenCards([screen("B1"), screen("B2", { kind: "ios" }), screen("B3"), screen("B4")]))).toEqual({ count: 4, asking: 0, label: "4 live screens" });
  });

  it("says how many ask for you, not who or why: their cards in the thread say that", () => {
    const live = liveOf(screenCards([screen("B1"), screen("B2", { takeoverReason: "Solve the captcha" }), screen("B3"), screen("B4", { takeoverReason: "Sign in", control: "human" })]));
    expect(live).toEqual({ count: 4, asking: 1, label: "4 live screens, 1 asking for you" });
  });
});

describe("who has control", () => {
  it("is what the hub lists, else what the newest frame says: a still page's last frame may be from before", () => {
    expect(controlOf({ control: "human" }, { control: "agent" })).toBe("human");
    expect(controlOf(undefined, { control: "human" })).toBe("human");
    expect(controlOf({ control: "handing_back" }, undefined)).toBe("handing_back");
    // A newer hub's word for it reads as the agent's.
    expect(controlOf({ control: "robot" }, undefined)).toBe("agent");
    expect(controlLine("human", "Nova", false)).toBe("You have control");
    expect(controlLine("agent", "Nova", false)).toBe("Nova has control");
    expect(controlLine("handing_back", "Nova", false)).toBe("Back to Nova at its next step");
  });

  it("names the page's site", () => {
    expect(hostOf("https://www.booking.com/hotel/x?y=1")).toBe("booking.com");
    expect(hostOf("http://127.0.0.1:5173/")).toBe("127.0.0.1");
    expect(hostOf(undefined)).toBe("");
    expect(hostOf("about:blank")).toBe("");
  });
});

// A phone's 390 × 600 box showing a 1280 × 800 page: it fits the width, 0.3046875 points a pixel, 243.75 points tall.
const box = { width: 390, height: 600 };
const frame = { width: 1280, height: 800 };
const rest = { zoom: 1, x: 0, y: 0 };

describe("where a touch lands on the page", () => {
  it("is the frame's own pixel under the finger, through the zoom and the pan", () => {
    expect(toFrame({ x: 195, y: 300 }, box, frame, rest)).toEqual({ x: 640, y: 400 });
    expect(toFrame({ x: 0, y: 300 - 243.75 / 2 }, box, frame, rest)).toEqual({ x: 0, y: 0 });
    // Zoomed in twice about the centre and moved right by 100 points: the centre of the box is 164 pixels left of the page's.
    expect(toFrame({ x: 195, y: 300 }, box, frame, { zoom: 2, x: 100, y: 0 })).toEqual({ x: 476, y: 400 });
    // The bars above and below the page aren't on it.
    expect(toFrame({ x: 195, y: 10 }, box, frame, rest)).toBeNull();
    expect(pixelsPerPoint(box, frame, { zoom: 2, x: 0, y: 0 })).toBeCloseTo(1280 / 390 / 2);
  });

  it("is the picture's pixel inside a device's bezel, the picture drawn smaller than the box would fit it", () => {
    // An iPhone in its frame: the 1206 × 2622 picture drawn 300 points wide in the middle of the box (W859).
    const phone = { width: 1206, height: 2622 };
    const fit = 300 / 1206;
    expect(toFrame({ x: 195, y: 300 }, box, phone, rest, fit)).toEqual({ x: 603, y: 1311 });
    expect(toFrame({ x: 195 - 150, y: 300 - (2622 * fit) / 2 }, box, phone, rest, fit)).toEqual({ x: 0, y: 0 });
    // The bezel beside the picture isn't on it.
    expect(toFrame({ x: 195 - 160, y: 300 }, box, phone, rest, fit)).toBeNull();
    expect(pixelsPerPoint(box, phone, rest, fit)).toBeCloseTo(1206 / 300);
  });

  it("keeps the zoom in 1…MAX_ZOOM and the page over the box", () => {
    expect(clampView(box, frame, { zoom: 9, x: 0, y: 0 }).zoom).toBe(MAX_ZOOM);
    expect(clampView(box, frame, { zoom: 0.5, x: 40, y: 40 })).toEqual({ zoom: 1, x: 0, y: 0 });
    // At 2×, 780 points wide: it moves 195 each way, and still can't move up or down (487.5 tall in 600).
    expect(clampView(box, frame, { zoom: 2, x: 500, y: 50 })).toEqual({ zoom: 2, x: 195, y: 0 });
  });
});

const at = (x: number, y: number, t = 0, frameAt: { x: number; y: number } | null = { x: x * 4, y: y * 4 }): Touch => ({ at: { x, y }, frame: frameAt, t });

/** Runs a finger's steps, returning what each sent and where it ended. */
const run = (steps: ((f: Finger) => { finger: Finger; send: readonly unknown[] })[], from: Finger = IDLE) => {
  let finger = from;
  const sent: unknown[] = [];
  for (const step of steps) {
    const out = step(finger);
    finger = out.finger;
    sent.push(...out.send);
  }
  return { finger, sent };
};

describe("a finger on a page you took over", () => {
  it("clicks where it tapped, and double-clicks on a second tap soon and near", () => {
    const one = run([(f) => fingerDown(f, at(10, 20)), (f) => fingerMove(f, at(12, 21, 50), 4), (f) => fingerUp(f, at(12, 21, 90))]);
    // The pointer comes to the point first, as a mouse does: a page's hover and focus follow it.
    expect(one.sent).toEqual([
      { kind: "mouse", action: "moved", x: 40, y: 80, button: "none" },
      { kind: "mouse", action: "pressed", x: 40, y: 80, button: "left", clickCount: 1 },
      { kind: "mouse", action: "released", x: 40, y: 80, button: "left", clickCount: 1 },
    ]);
    const two = run([(f) => fingerDown(f, at(11, 20, 90 + DOUBLE_MS - 10)), (f) => fingerUp(f, at(11, 20, 90 + DOUBLE_MS + 40))], one.finger);
    expect(two.sent).toMatchObject([{ action: "moved" }, { action: "pressed", clickCount: 2 }, { action: "released", clickCount: 2 }]);
    // Too late: two single clicks.
    const late = run([(f) => fingerDown(f, at(11, 20, 1000)), (f) => fingerUp(f, at(11, 20, 1050))], one.finger);
    expect(late.sent).toMatchObject([{ action: "moved" }, { clickCount: 1 }, { clickCount: 1 }]);
  });

  it("scrolls the page with the finger once it moves past the slop, and clicks nothing", () => {
    const { sent, finger } = run([(f) => fingerDown(f, at(100, 300)), (f) => fingerMove(f, at(100, 300 - SLOP - 2, 30), 3), (f) => fingerMove(f, at(100, 250, 60), 3), (f) => fingerUp(f, at(100, 250, 90))]);
    // Dragged up 10 points then 40 more: the page scrolls down that far in its pixels, the wheel at where it began.
    expect(sent).toEqual([
      { kind: "mouse", action: "wheel", x: 400, y: 1200, deltaX: -0, deltaY: 30 },
      { kind: "mouse", action: "wheel", x: 400, y: 1200, deltaX: -0, deltaY: 120 },
    ]);
    expect(finger).toEqual(IDLE);
  });

  it("held still a moment, presses, drags with the button down, and lets go where it lifts", () => {
    const { sent } = run([(f) => fingerDown(f, at(10, 10)), fingerHeld, (f) => fingerMove(f, at(60, 10, 500), 4), (f) => fingerUp(f, at(60, 10, 600))]);
    expect(sent).toEqual([
      { kind: "mouse", action: "moved", x: 40, y: 40, button: "none" },
      { kind: "mouse", action: "pressed", x: 40, y: 40, button: "left", clickCount: 1 },
      { kind: "mouse", action: "moved", x: 240, y: 40, button: "left" },
      { kind: "mouse", action: "released", x: 240, y: 40, button: "left", clickCount: 1 },
    ]);
    // A hold whose finger already scrolled presses nothing.
    expect(run([(f) => fingerDown(f, at(10, 10)), (f) => fingerMove(f, at(10, 60, 50), 4), fingerHeld]).sent).toMatchObject([{ action: "wheel" }]);
  });

  it("lets go of a press when a pinch takes the touch, and does nothing off the page", () => {
    expect(run([(f) => fingerDown(f, at(10, 10)), fingerHeld, fingerCancel]).sent.at(-1)).toMatchObject({ action: "released", x: 40, y: 40 });
    expect(run([(f) => fingerDown(f, at(10, 10)), fingerCancel]).sent).toEqual([]);
    expect(run([(f) => fingerDown(f, at(1, 1, 0, null)), fingerHeld, (f) => fingerUp(f, at(1, 1, 50, null))]).sent).toEqual([]);
  });
});

describe("typing on the page", () => {
  // The page's text field: text goes in at its end, a delete takes the character before it.
  const page = (inputs: readonly BrowserInput[], text = ""): string => {
    for (const i of inputs) {
      if (i.kind === "text") text += i.text;
      else if (i.kind === "key" && i.key === "Backspace" && i.action === "down") text = characters(text).slice(0, -1).join("");
    }
    return text;
  };
  // The keyboard into the hidden field as iOS does it: each key press, then the field's whole text after it.
  const type = (field: KeyField, steps: readonly (readonly [key: string, text: string])[]): BrowserInput[] =>
    steps.flatMap(([key, text]) => [...field.pressed(key), ...field.changed(text)]);

  it("sends a word typed one key at a time once, not each key with all before it", () => {
    const field = new KeyField();
    const sent = type(field, [["h", "h"], ["e", "he"], ["l", "hel"], ["l", "hell"], ["o", "hello"]]);
    expect(sent).toEqual(["h", "e", "l", "l", "o"].map((text) => ({ kind: "text", text })));
    expect(page(sent)).toBe("hello");
  });

  it("sends a delete as one, in the field and once it's empty", () => {
    const field = new KeyField();
    const sent = type(field, [["h", "h"], ["e", "he"], ["l", "hel"], ["Backspace", "he"], ["y", "hey"]]);
    expect(page(sent)).toBe("hey");
    expect(sent.filter((i) => i.kind === "key" && i.action === "down")).toHaveLength(1);
    // The field emptied, a delete still takes one off the page: before the keyboard came up, it had "Hi ".
    expect(page(type(field, [["Backspace", "he"], ["Backspace", "h"], ["Backspace", ""], ["Backspace", ""]]), "Hi hey")).toBe("Hi");
    field.reset();
    expect(page(type(field, [["Backspace", ""]]), "Hi")).toBe("H");
  });

  it("replaces only what an autocorrection, a suggestion or dictation changed", () => {
    const field = new KeyField();
    // Autocorrect turns "teh" into "the" as the space goes in.
    const corrected = type(field, [["t", "t"], ["e", "te"], ["h", "teh"], [" ", "the "]]);
    expect(page(corrected)).toBe("the ");
    expect(corrected.slice(3)).toEqual([...BACKSPACE, ...BACKSPACE, { kind: "text", text: "he " }]);
    // A suggestion picked finishes the word; dictation rewrites its phrase as it hears more.
    expect(page(type(field, [["c", "the c"], ["", "the cat "]]), page(corrected))).toBe("the cat ");
    expect(page(type(field, [["", "the cat sad"], ["", "the cat sat."]]), "the cat ")).toBe("the cat sat.");
  });

  it("sends a paste, emoji and accents whole, and deletes them a character at a time", () => {
    const field = new KeyField();
    const pasted = type(field, [["", "olá, João"]]);
    expect(pasted).toEqual([{ kind: "text", text: "olá, João" }]);
    const text = page(pasted);
    // An emoji with its skin tone, a family, a flag: each one character, deleted with one delete.
    const emoji = type(field, [["", "olá, João👍🏽"], ["", "olá, João👍🏽👨‍👩‍👧"], ["", "olá, João👍🏽👨‍👩‍👧🇧🇷"]]);
    expect(page(emoji, text)).toBe("olá, João👍🏽👨‍👩‍👧🇧🇷");
    const deleted = type(field, [["Backspace", "olá, João👍🏽👨‍👩‍👧"], ["Backspace", "olá, João👍🏽"], ["Backspace", "olá, João"], ["Backspace", "olá, Joã"]]);
    expect(deleted.filter((i) => i.kind === "key" && i.action === "down")).toHaveLength(4);
    expect(page(deleted, page(emoji, text))).toBe("olá, Joã");
    // An emoji swapped for another (its tone changed): one delete, never half of one.
    expect(type(field, [["", "olá, Joã👍"], ["", "olá, Joã👍🏿"]]).slice(-3)).toEqual([...BACKSPACE, { kind: "text", text: "👍🏿" }]);
    expect(characters("e\u0301👨‍👩‍👧🇵🇹🇧🇷1️⃣")).toEqual(["e\u0301", "👨‍👩‍👧", "🇵🇹", "🇧🇷", "1️⃣"]);
  });

  it("caps a text at the hub's 10,000 characters, and sends delete and return as keys", () => {
    expect(new KeyField().changed("x".repeat(20_000))[0]).toMatchObject({ text: "x".repeat(10_000) });
    expect(new KeyField().changed("")).toEqual([]);
    expect(BACKSPACE).toEqual([
      { kind: "key", action: "down", key: "Backspace", code: "Backspace" },
      { kind: "key", action: "up", key: "Backspace", code: "Backspace" },
    ]);
    expect(ENTER.map((k) => k.kind === "key" && k.key)).toEqual(["Enter", "Enter"]);
  });
});

describe("drawing frames", () => {
  it("draws the first at once, then the newest at most each gap, and always the last of a burst", () => {
    let now = 0;
    const timers: { run: () => void; at: number }[] = [];
    const drawn: number[] = [];
    const pacer = new FramePacer<number>((f) => drawn.push(f), { gapMs: 100, now: () => now, later: (run, ms) => timers.push({ run, at: now + ms }), cancel: () => undefined });
    pacer.offer(1);
    now = 20;
    pacer.offer(2);
    now = 40;
    pacer.offer(3);
    expect(drawn).toEqual([1]);
    expect(timers).toHaveLength(1);
    now = timers[0]!.at;
    timers.shift()!.run();
    // Frame 2 never drew: 3 came first.
    expect(drawn).toEqual([1, 3]);
    now = 400;
    pacer.offer(4);
    expect(drawn).toEqual([1, 3, 4]);
    pacer.offer(5);
    pacer.stop();
    expect(drawn).toEqual([1, 3, 4]);
  });
});

describe("a screen of your own on its way", () => {
  it("waits in line, then opens the screen on the thread its wait named, or says why it failed", () => {
    const wait = { waitId: "w1", stage: "waiting", ahead: 1 };
    expect(waitOutcome({ sessions: [], waits: [{ ...wait, ahead: 0 }] }, wait, AT)).toEqual({ t: "waiting", wait: { ...wait, ahead: 0 } });
    expect(waitLine({ ...wait, ahead: 2 }, "devbox")).toBe("Waiting for a slot on devbox: 2 people ahead of you.");
    expect(waitLine({ ...wait, stage: "starting" }, "devbox")).toBe("Starting it on devbox…");
    const mine = screen("B9", { openedBy: { personId: "p1", name: "Ann" } as NonNullable<BrowserSession["openedBy"]>, threadId: "th-9" });
    expect(waitOutcome({ sessions: [screen("B1"), mine], waits: [] }, { ...wait, threadId: "th-9" }, AT)).toEqual({ t: "opened", sessionId: "B9" });
    // An agent's screen is never the one it waited for.
    expect(waitOutcome({ sessions: [screen("B1")] }, wait, AT)).toEqual({ t: "gone" });
    expect(waitOutcome({ sessions: [], waits: [{ ...wait, stage: "failed", error: "The machine went offline." }] }, wait, AT)).toEqual({ t: "failed", error: "The machine went offline." });
  });
});

describe("the address bar", () => {
  it("is a browser's, while it's yours and running, on a hub that takes page moves", () => {
    expect(addressable(true, "browser", "human", false)).toBe(true);
    expect(addressable(true, "browser", "agent", false)).toBe(false);
    expect(addressable(true, "ios", "human", false)).toBe(false);
    expect(addressable(true, "browser", "human", true)).toBe(false);
    expect(addressable(true, undefined, "human", false)).toBe(false);
    // A hub without the page moves (#923) would refuse them: no bar at all.
    expect(addressable(false, "browser", "human", false)).toBe(false);
  });

  it("goes where Safari would: a URL as typed, a host over https (http for a local one), anything else a search", () => {
    expect(addressOf("https://www.booking.com/hotel?x=1")).toBe("https://www.booking.com/hotel?x=1");
    expect(addressOf("  booking.com ")).toBe("https://booking.com");
    expect(addressOf("booking.com/hotel/x")).toBe("https://booking.com/hotel/x");
    expect(addressOf("localhost:5173")).toBe("http://localhost:5173");
    expect(addressOf("192.168.1.10/admin")).toBe("http://192.168.1.10/admin");
    expect(addressOf("hotels in lisbon")).toBe(`${SEARCH}hotels%20in%20lisbon`);
    expect(addressOf("captcha")).toBe(`${SEARCH}captcha`);
    // Nothing, and the schemes the node refuses.
    expect(addressOf("   ")).toBeNull();
    expect(addressOf("javascript:alert(1)")).toBeNull();
    expect(addressOf("file:///etc/hosts")).toBeNull();
    expect(addressOf("x".repeat(3000))!.length).toBe(2048);
  });
});

describe("the finger on the JS thread", () => {
  it("reads whether the page is yours as each touch lands, holds and lets go", () => {
    let yours = false;
    const sent: unknown[] = [];
    const timers: (() => void)[] = [];
    const touches = new PageTouches({
      yours: () => yours,
      where: (x, y) => at(x, y),
      scale: () => 4,
      send: (i) => sent.push(i),
      later: (run) => timers.push(run),
      cancel: () => undefined,
    });
    touches.down(10, 10);
    touches.up(10, 10);
    expect(sent).toEqual([]);
    yours = true;
    touches.down(10, 10);
    touches.up(10, 10);
    expect(sent).toMatchObject([{ action: "moved" }, { action: "pressed" }, { action: "released" }]);
    // Held: pressed by the timer, then let go when the page stops being yours.
    touches.down(30, 30);
    timers.at(-1)!();
    touches.release();
    expect(sent.slice(3)).toMatchObject([{ action: "moved", x: 120 }, { action: "pressed", x: 120 }, { action: "released", x: 120 }]);
    // A second finger: a pinch, nothing for the page, whether an update counted it or only its touch did.
    touches.down(10, 10);
    touches.move(40, 40, 2);
    touches.up(40, 40);
    expect(sent).toHaveLength(6);
    touches.down(10, 10);
    touches.pinch();
    touches.up(10, 10);
    expect(sent).toHaveLength(6);
    // A pinch while a press is held lets it go, and its lift clicks nothing more.
    touches.down(30, 30);
    timers.at(-1)!();
    touches.pinch();
    touches.up(30, 30);
    expect(sent.slice(6)).toMatchObject([{ action: "moved" }, { action: "pressed" }, { action: "released" }]);
    expect(sent).toHaveLength(9);
  });
});

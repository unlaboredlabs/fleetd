import { describe, expect, it } from "vitest";
import type { ChatItem } from "../../src/data/chat";
import type { BrowserSession, SessionState } from "../sessions/model";
import { chatRows, type Row } from "./model";
import type { BrowserSession as HubSession } from "../../../shared/contracts";
import { cardView, DOWNLOADS_KEPT_MS, liveScreens, unsent } from "./screens";
import { chatScreens, withScreens } from "./screenRows";

const at = (d: number, h: number, m = 0) => new Date(Date.UTC(2026, 9, d, h, m)).toISOString();
const NOW = Date.parse(at(19, 18));
const item = (id: string, author: ChatItem["author"], time: string): ChatItem => ({ id, author, kind: "message", text: `text ${id}`, at: time, attachments: [], state: "sent" });
const rows = (items: ChatItem[], hasOlder = false) => chatRows({ items, hasOlder, loadingOlder: false, nowMs: NOW, timeZone: "UTC" });
const keys = (r: readonly Row[]) => r.map((x) => x.key);

const session = (id: string, state: SessionState, more: Partial<BrowserSession> = {}): BrowserSession => ({
  id,
  projectRef: { machineId: "devbox", projectId: "grokdemo" },
  agent: { laneId: "lead:devbox/grokdemo", title: "Lead", role: "lead" },
  purpose: "Read Wikipedia's Web browser intro",
  state,
  startedAt: at(19, 9),
  actions: [],
  ...more,
});

describe("a screen's card in the chat", () => {
  const items = [item("a", "human", at(18, 9)), item("b", "lead", at(19, 9)), item("c", "lead", at(19, 10))];

  it("stands where the screen opened: after the last message before it, above the day line over the next", () => {
    const out = withScreens(rows(items), [{ id: "s1", at: at(18, 12) }], { hasOlder: false, newer: false });
    expect(keys(out)).toEqual(["top", expect.stringMatching(/^day:/u), "a", "screen:s1", expect.stringMatching(/^day:/u), "b", "c"]);
  });

  it("stands at the end while the lead browses, after the newest message", () => {
    const out = withScreens(rows(items), [{ id: "s2", at: at(19, 11) }, { id: "s1", at: at(19, 9, 30) }], { hasOlder: false, newer: false });
    expect(keys(out).slice(-4)).toEqual(["b", "screen:s1", "c", "screen:s2"]);
  });

  it("waits for its page when it opened before the oldest message loaded, and older pages exist", () => {
    const early = [{ id: "s0", at: at(17, 9) }];
    expect(keys(withScreens(rows(items, true), early, { hasOlder: true, newer: false }))).not.toContain("screen:s0");
    expect(keys(withScreens(rows(items), early, { hasOlder: false, newer: false }))).toContain("screen:s0");
  });

  it("in a window far back, leaves what opened after its last row to the next page", () => {
    const out = withScreens(rows(items), [{ id: "s3", at: at(19, 11) }], { hasOlder: false, newer: true });
    expect(keys(out)).not.toContain("screen:s3");
  });

  it("shows a screen listed twice once, so no two rows share a key", () => {
    const twice = [{ id: "s1", at: at(19, 9, 30) }, { id: "s1", at: at(19, 9, 30) }];
    expect(keys(withScreens(rows(items), twice, { hasOlder: false, newer: false })).filter((k) => k === "screen:s1")).toHaveLength(1);
  });

  it("keeps the same rows when the bot has no screens", () => {
    const r = rows(items);
    expect(withScreens(r, [], { hasOlder: false, newer: false })).toBe(r);
  });
});

describe("what a screen's card says", () => {
  it("names the lead's screen by the bot, and says what it does now, with Watch", () => {
    const card = cardView(session("s", "running", { now: "Reading Web browser – Wikipedia" }), "grokdemo", NOW);
    expect(card).toMatchObject({ title: "grokdemo’s browser", state: "live", line: "Reading Web browser – Wikipedia", action: "watch", asking: false });
  });

  it("while it asks: that it needs you, why, and Take over", () => {
    const card = cardView(session("s", "asking", { handoff: { reason: "Scroll it to the bottom, then hand it back.", at: 0 } }), "grokdemo", NOW);
    expect(card).toMatchObject({ title: "grokdemo’s browser", state: "needs you", tone: "warning", line: "Scroll it to the bottom, then hand it back.", action: "takeOver" });
  });

  it("names an agent's screen by its agent, and yours as yours", () => {
    expect(cardView(session("s", "running", { agent: { laneId: "T9", title: "Checkout QA", role: "qa" } }), "grokdemo", NOW).title).toBe("Browser · Checkout QA");
    expect(cardView(session("s", "yours", { openedBy: "Ada", kind: "android" }), "grokdemo", NOW)).toMatchObject({ title: "Your Android emulator", state: "you’re in control" });
  });

  it("once ended: how long it ran, what it was for, and Replay; none while it saves or once its recording is gone", () => {
    const ended = session("s", "ended", { endedAt: at(19, 9, 2) });
    expect(cardView(ended, "grokdemo", NOW)).toMatchObject({ state: "Ended · 2:00", line: "Read Wikipedia's Web browser intro", action: "replay" });
    expect(cardView({ ...ended, state: "saving" }, "grokdemo", NOW)).toMatchObject({ line: "Saving the recording", action: "none" });
    expect(cardView({ ...ended, state: "lost", note: "The machine went away." }, "grokdemo", NOW)).toMatchObject({ state: "Recording lost", tone: "danger", action: "none" });
  });
});

describe("an ended screen's downloads", () => {
  const files = [{ name: "dummy.pdf" }, { name: "report.csv" }];
  const ended = { endedAt: at(19, 9) };

  it("offers the ones the chat doesn't have since the screen opened, by name", () => {
    expect(unsent(files, ["report.csv"], ended, Date.parse(at(19, 10)))).toEqual([{ name: "dummy.pdf" }]);
    expect(unsent(files, [], ended, Date.parse(at(19, 10)))).toEqual(files);
  });

  it("knows one the chat has under the hub's safe form of its name, with an extension it added", () => {
    const named = [{ name: "dummy (2).pdf" }, { name: "notes" }, { name: "report.csv" }];
    expect(unsent(named, ["dummy _2_.pdf", "notes.txt"], ended, Date.parse(at(19, 10)))).toEqual([{ name: "report.csv" }]);
  });

  it("offers none once its machine no longer keeps them, a day after it ended", () => {
    expect(unsent(files, [], ended, Date.parse(at(19, 9)) + DOWNLOADS_KEPT_MS)).toEqual([]);
  });
});

describe("which screens the chat shows", () => {
  const hub = (sessionId: string, more: Partial<HubSession> = {}): HubSession => ({
    sessionId,
    projectRef: { machineId: "devbox", projectId: "grokdemo" },
    threadId: "t1",
    purpose: "check the page",
    state: "live",
    control: "agent",
    startedAt: at(19, 9),
    ...more,
  });

  it("only those asking for you now, where they first asked; none at work, taken over, handed back or ended", () => {
    const rows = [
      hub("s-work"),
      hub("s-done", { state: "recorded", endedAt: at(19, 10) }),
      hub("s-asked-ended", { state: "recorded", control: "human", endedAt: at(19, 10), asked: { at: at(19, 9, 20), reason: "sign in" } }),
      hub("s-taken", { control: "human", asked: { at: at(19, 9, 30), reason: "sign in" } }),
      hub("s-back", { control: "handing_back", asked: { at: at(19, 9, 30), reason: "sign in" } }),
      hub("s-asks", { takeoverReason: "a captcha", asked: { at: at(19, 9, 40), reason: "a captcha" } }),
    ];
    expect(chatScreens(rows)).toEqual([{ id: "s-asks", at: at(19, 9, 40) }]);
  });

  it("from a hub that doesn't say when it asked, one asking now, where it opened", () => {
    expect(chatScreens([hub("s-old", { takeoverReason: "a captcha" }), hub("s-taken", { control: "human", takeoverReason: "x" })])).toEqual([{ id: "s-old", at: at(19, 9) }]);
  });

  it("the pill's strip: the live ones, asking first, then as they opened", () => {
    const list = [
      session("b", "running", { startedAt: at(19, 10) }),
      session("a", "running", { startedAt: at(19, 9) }),
      session("gone", "ended"),
      session("ask", "asking", { startedAt: at(19, 11) }),
    ];
    expect(liveScreens(list).map((x) => x.id)).toEqual(["ask", "a", "b"]);
  });
});

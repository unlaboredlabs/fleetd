// What the line above the composer says the lead waits on you for, and where Show goes.
import { describe, expect, it } from "vitest";
import type { ChatItem } from "../../src/data/chat";
import type { ChatMessage } from "../../../shared/contracts";
import { waitingOn } from "./attentionModel";

const at = (d: number, h: number, m = 0) => new Date(Date.UTC(2026, 9, d, h, m)).toISOString();
const NOW = Date.parse(at(19, 18));
const item = (id: string, author: ChatItem["author"], text: string, time = at(19, 9, 2), over: Partial<ChatItem> = {}): ChatItem => ({
  id,
  author,
  kind: "message",
  text,
  at: time,
  attachments: [],
  state: "sent",
  ...over,
});
const inline = (id: string, kind: "secret" | "gated", state: string): ChatItem =>
  item(id, "lead", "", at(19, 9, 5), {
    kind,
    message: { item: kind === "secret" ? { kind: "secret_request", state } : { kind: "command_approval", state } } as unknown as ChatMessage,
  });
const LOADED = { older: false };
const QUESTIONS = "Two calls before I ship it:\n\n1. **Copy link**: public or image only? Rec: public.\n2. **Headline**: literal or prorated? Rec: literal.";

describe("what the lead waits on", () => {
  it("shows only the request beside an informational bubble, even with no question mark", () => {
    const example = "Should we ship today?";
    for (const [words, reply] of [["Send a date.", "ask"], ["Which day works?", undefined]] as const) {
      const text = `${example}\n\n${words}`;
      const parts = [{ start: 0, end: example.length, reply: "info" }, { start: example.length + 2, end: text.length, reply }];
      const message = item("q", "lead", text, undefined, { message: { parts } as ChatMessage });
      expect(waitingOn([message], LOADED, NOW, "UTC")).toEqual({
        what: "1 question, asked at 09:02", targets: [{ id: "q", part: "1" }], question: "q",
      });
      expect(waitingOn([message, item("a", "human", "Tuesday")], LOADED, NOW)).toBeUndefined();
    }
  });

  it("targets a direct question before supporting context, not a later list of examples", () => {
    const question = "Can you confirm which domain to use?";
    const text = `${question}\n\nI need your answer before I can publish.`;
    const parts = [{ start: 0, end: question.length }, { start: question.length + 2, end: text.length }];
    const decision = item("q", "lead", text, undefined, { message: { parts } as ChatMessage });
    const example = "The dashboard answers these questions:\n\n1. Are we shipping faster?\n2. How much are we shipping?\n\nThe chart shows both.";
    const update = item("u", "lead", example, undefined, { message: { parts: [{ start: 0, end: example.length, reply: "info" }] } as ChatMessage });
    expect(waitingOn([decision, update], LOADED, NOW, "UTC")).toEqual({
      what: "1 question, asked at 09:02", targets: [{ id: "q", part: "0" }], question: "q",
    });
  });

  it("doesn't target an update's examples, even when an earlier question is still open", () => {
    const intro = "I’ll redesign Factory around three questions: **Are we shipping faster? How much are we shipping? What’s slowing us down?**";
    const text = `${intro}\n\n- Order-to-merge trend.\n\nOne prominent trend chart.`;
    const end = text.indexOf("One prominent");
    const parts = [{ start: 0, end: intro.length }, { start: intro.length + 2, end: end - 2 }, { start: end, end: text.length }].map((part) => ({ ...part, reply: "info" as const }));
    const update = item("u", "lead", text, undefined, { message: { parts } as ChatMessage });
    expect(waitingOn([update], LOADED, NOW)).toBeUndefined();
    expect(waitingOn([item("q", "lead", QUESTIONS), update], LOADED, NOW, "UTC")).toEqual({
      what: "2 questions, asked at 09:02", targets: [{ id: "q", part: "0" }], question: "q",
    });
  });

  it("counts a new bot's first message, three tasks then one ask, as one question", () => {
    const first =
      "What’s next?\n\n1. Lay out the module. Medium.\n2. Add CI. Small.\n3. Write the quick start. Small.\n\n" +
      '```fleetd-block\n{"v":1,"kind":"ask","question":"Start on one?","options":["Do #1","Do #2","Do #3"]}\n```';
    // As the hub splits it: its words, the list, the block.
    const list = first.indexOf("1."), fence = first.indexOf("```");
    const parts = [{ start: 0, end: list }, { start: list, end: fence }, { start: fence, end: first.length, block: { v: 1, kind: "ask", question: "Start on one?", options: ["Do #1", "Do #2", "Do #3"] } }];
    const split = item("i", "lead", first, at(19, 9, 2), { message: { parts } as unknown as ChatMessage });
    expect(waitingOn([split], LOADED, NOW, "UTC")).toEqual({ what: "1 question, asked at 09:02", targets: [{ id: "i", part: "2" }], question: "i" });
  });

  it("puts an open approval or secret first, and goes to each in turn from the oldest", () => {
    const items = [item("b", "lead", QUESTIONS), inline("g1", "gated", "open"), inline("s1", "secret", "open"), inline("g2", "gated", "open"), inline("g0", "gated", "ran")];
    expect(waitingOn(items, LOADED, NOW, "UTC")).toEqual({ what: "2 commands to approve, 1 secret to enter", targets: [{ id: "g1" }, { id: "s1" }, { id: "g2" }] });
    expect(waitingOn([inline("s1", "secret", "stored"), inline("g1", "gated", "open")], LOADED, NOW, "UTC")).toEqual({ what: "1 command to approve", targets: [{ id: "g1" }] });
    // A secure input to enter says so.
    const typed = item("s2", "lead", "", at(19, 9, 8), {
      kind: "secret",
      message: { item: { kind: "secret_request", state: "open", secureInput: { label: "Passport number" } } } as unknown as ChatMessage,
    });
    expect(waitingOn([typed], LOADED, NOW, "UTC")?.what).toBe("1 secure input to enter");
    // A sign-in form says it is one.
    const signIn = item("s3", "lead", "", at(19, 9, 8), {
      kind: "secret",
      message: { item: { kind: "secret_request", state: "open", secureInput: { label: "Sign in to Shop", signIn: { fields: ["username", "password"] } } } } as unknown as ChatMessage,
    });
    expect(waitingOn([signIn, typed], LOADED, NOW, "UTC")?.what).toBe("1 sign-in to fill in, 1 secure input to enter");
  });

  it("counts an open approval or secret on a page not loaded, from the hub's list, and goes there too", () => {
    const open = [
      { messageId: "m3", kind: "command_approval" },
      { messageId: "s1", kind: "secret_request" },
      { messageId: "g1", kind: "command_approval" },
    ] as const;
    // You've written since, and the newest page asks nothing: m3 still waits, and Show goes to it first.
    const items = [inline("s1", "secret", "stored"), item("h", "human", "ship it"), item("b", "lead", "Done. Over to you."), inline("g1", "gated", "open")];
    expect(waitingOn(items, { older: true, open }, NOW, "UTC")).toEqual({ what: "2 commands to approve", targets: [{ id: "m3" }, { id: "g1" }] });
    // A kind from a newer hub is left out; an empty list is none.
    expect(waitingOn([item("b", "lead", "Done.")], { older: false, open: [{ messageId: "m9", kind: "something_new" }] }, NOW, "UTC")).toBeUndefined();
    expect(waitingOn([item("b", "lead", "Done.")], { older: false, open: [] }, NOW, "UTC")).toBeUndefined();
  });

  it("leaves out what waits on a teammate: their question, their card, loaded or not", () => {
    const dana = { personId: "p_dana", name: "Dana" };
    const forDana = { for: dana } as unknown as ChatMessage;
    const question = item("b", "lead", "Resize or lazy-load?", at(19, 9, 2), { message: forDana });
    const card = inline("c", "gated", "open");
    const theirs = { ...card, message: { ...card.message, for: dana } as ChatMessage };
    expect(waitingOn([item("a", "human", "search is slow"), question, theirs], LOADED, NOW, "UTC", "p_sam")).toBeUndefined();
    expect(waitingOn([item("a", "human", "search is slow"), question], { older: false, open: [{ messageId: "m9", kind: "command_approval", for: "p_dana" }] }, NOW, "UTC", "p_sam")).toBeUndefined();
    expect(waitingOn([item("a", "human", "search is slow"), question, theirs], LOADED, NOW, "UTC", "p_dana")?.what).toBe("1 command to approve");
    expect(waitingOn([item("a", "human", "search is slow"), question], LOADED, NOW, "UTC", "p_dana")?.what).toBe("1 question, asked at 09:02");
  });

  it("a memory line held for an admin waits on that admin only, loaded or not", () => {
    const open = [
      { messageId: "m7", kind: "memory_hold", for: "p_ada" },
      { messageId: "m7", kind: "memory_hold", for: "p_ola" },
    ];
    expect(waitingOn([], { older: false, open }, NOW, "UTC", "p_ada")).toEqual({ what: "1 memory line to keep or not", targets: [{ id: "m7" }] });
    expect(waitingOn([], { older: false, open }, NOW, "UTC", "p_bea")).toBeUndefined();
  });
});

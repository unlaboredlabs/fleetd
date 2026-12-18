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
  it("retires an opening question overtaken by the first request, not questions about the result", () => {
    const stored = (seq: number, author: "lead" | "human", text: string, extra: Partial<ChatMessage> = {}) => {
      const messageId = `m${seq}`;
      const projectRef = { machineId: "devbox", projectId: "notes" };
      return item(messageId, author, text, undefined, { message: { messageId, projectRef, author, seq, state: "final", text, createdAt: at(19, 9), ...extra } });
    };
    const first = stored(1, "human", "Write a haiku.");
    const hello = stored(2, "lead", "What shall we work on?", { addressed: [] });
    const closed = { workstreamId: "W1", agents: 1, ms: 1000, since: at(19, 9), until: at(19, 9, 1) };
    const done = stored(3, "lead", "The haiku", { addressed: [], closed });
    expect(waitingOn([first, hello], LOADED, NOW)?.question).toBe("m2");
    expect(waitingOn([first, hello, done], LOADED, NOW)).toBeUndefined();
    expect(waitingOn([first, hello, stored(3, "lead", "The haiku")], LOADED, NOW)).toBeUndefined();
    expect(waitingOn([first, stored(2, "lead", "Which title?"), done], LOADED, NOW)?.question).toBe("m2");
    expect(waitingOn([first, hello, done, item("m4", "lead", "Publish it?")], LOADED, NOW)?.question).toBe("m4");
  });

  it("keeps unanswered parts of a question after a targeted reply", () => {
    const parts = [{ start: 0, end: 4 }, { start: 5, end: 10 }];
    const question = item("q", "lead", "Red? Blue?", undefined, { message: { parts } as ChatMessage });
    const reply = item("r", "human", "Yes", undefined, { message: { replyTo: { messageId: "q", part: 1 } } as ChatMessage });
    expect(waitingOn([question, reply], LOADED, NOW, "UTC")?.targets).toEqual([{ id: "q", part: "0" }]);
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
});

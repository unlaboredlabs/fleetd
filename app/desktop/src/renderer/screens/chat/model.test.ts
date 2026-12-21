import { describe, expect, it } from "vitest";
import type { ChatItem } from "../../src/data/chat";
import type { ChatMessage } from "../../src/data/chat-contract";
import { chatRows, dayLabel, prepareRows } from "./model";

const at = (d: number, h: number, m = 0) => new Date(Date.UTC(2026, 9, d, h, m)).toISOString();
const NOW = Date.parse(at(19, 18));
const item = (id: string, author: ChatItem["author"], time: string, over: Partial<ChatItem> = {}): ChatItem => ({
  id,
  author,
  kind: "message",
  text: `text ${id}`,
  at: time,
  attachments: [],
  state: "sent",
  ...over,
});
const rows = (items: ChatItem[], over: Partial<Parameters<typeof chatRows>[0]> = {}) =>
  chatRows({ items, hasOlder: false, loadingOlder: false, nowMs: NOW, timeZone: "UTC", ...over });

describe("the chat's rows", () => {
  it("keeps a streaming reply aligned with edits, day boundaries and the finished turn", () => {
    const sent = item("sent", "human", at(19, 9));
    const stream = item("reply", "lead", at(19, 10), { state: "streaming" });
    const input = { items: [sent, stream], hasOlder: false, loadingOlder: false, nowMs: NOW, timeZone: "UTC" };
    const start = prepareRows(undefined, input);
    const reply = { ...stream, text: "One more word" };
    const delta = { ...input, items: [sent, reply], nowMs: NOW + 100 };
    const next = prepareRows(start, delta);
    expect(next.rows).toEqual(chatRows(delta));
    expect(next.rows.at(-2)).toBe(start.rows.at(-2));
    for (const changed of [
      { ...delta, items: [{ ...sent, text: "edited" }, reply] },
      { ...delta, nowMs: Date.parse(at(20, 1)) },
      { ...delta, loadingOlder: true },
      { ...delta, items: [sent, { ...reply, state: "sent" as const }], worked: { since: Date.parse(at(19, 9)), until: NOW } },
    ]) expect(prepareRows(next, changed).rows).toEqual(chatRows(changed));
  });

  it.each(["separate messages", "one message"])("marks only the addressed one of two identical asks in %s answered", (placement) => {
    const block = { v: 1, kind: "ask" as const, question: "Which?", options: ["Red", "Blue"] };
    const ask = (id: string, count: number) => {
      const size = block.question.length;
      const parts = Array.from({ length: count }, (_, index) => ({ start: index * size, end: (index + 1) * size, block }));
      return item(id, "lead", at(19, 9), { text: block.question.repeat(count), message: { messageId: id, parts } as ChatMessage });
    };
    const separate = placement === "separate messages";
    const asks = separate ? [ask("a", 1), ask("b", 1)] : [ask("b", 2)];
    const replyTo = { messageId: "b", part: separate ? 0 : 1 };
    const untargeted = rows([...asks, item("c", "human", at(19, 10), { text: "Red" })]);
    expect(untargeted.flatMap((row) => row.kind === "message" ? Object.values(row.answered ?? {}) : [])).toEqual(["Answered", "Answered"]);
    for (const reply of [{ replyTo }, { message: { replyTo } as ChatMessage }]) {
      const result = rows([...asks, item("c", "human", at(19, 10), { text: "Red", ...reply })]);
      const answered = result.flatMap((row) => row.kind === "message" && row.answered ? [[row.item.id, row.answered]] : []);
      expect(answered).toEqual([["b", { [replyTo.part]: "You answered: Red" }]]);
    }
  });

  it("caches dayLabel accurately across midnight rollovers, year boundaries and time zones", () => {
    const beforeMidnight = Date.parse("2026-10-19T23:59:30.000Z");
    const afterMidnight = Date.parse("2026-10-20T00:00:30.000Z");
    const eventIso = "2026-10-19T12:00:00.000Z";
    expect(dayLabel(eventIso, beforeMidnight, "UTC")).toBe("Today");
    // Crossing UTC midnight rolls the same event from Today to Yesterday without stale cache.
    expect(dayLabel(eventIso, afterMidnight, "UTC")).toBe("Yesterday");
    // In America/Los_Angeles (UTC-7), 2026-10-20T00:00:30Z is still 2026-10-19 17:00 local -> Today.
    expect(dayLabel(eventIso, afterMidnight, "America/Los_Angeles")).toBe("Today");
    // Same year omits year; previous year includes year.
    expect(dayLabel("2026-09-01T12:00:00.000Z", afterMidnight, "UTC")).not.toContain("2026");
    expect(dayLabel("2025-09-01T12:00:00.000Z", afterMidnight, "UTC")).toContain("2025");
  });
});

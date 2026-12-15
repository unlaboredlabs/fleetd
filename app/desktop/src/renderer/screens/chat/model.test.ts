import { describe, expect, it } from "vitest";
import type { ChatItem } from "../../src/data/chat";
import type { ChatMessage } from "../../src/data/chat-contract";
import { chatRows } from "./model";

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
});

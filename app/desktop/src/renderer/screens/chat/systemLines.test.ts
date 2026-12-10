import { describe, expect, it } from "vitest";
import type { ChatItem } from "../../src/data/chat";
import type { ChatMessage } from "../../src/data/chat-contract";
import { chatRows, type Row } from "./model";
import { foldRuns, relayRun } from "./systemLines";

const at = (m: number) => new Date(Date.UTC(2026, 11, 10, 17, m)).toISOString();
const item = (id: string, author: ChatItem["author"], m: number, message?: Partial<ChatMessage>): ChatItem => ({
  id,
  author,
  kind: "message",
  text: `text ${id}`,
  at: at(m),
  attachments: [],
  state: "sent",
  ...(message === undefined ? {} : { message: { messageId: id, author, text: "", seq: m, createdAt: at(m), state: "final", ...message } as ChatMessage }),
});
/** A text with another bot: received from it, or this bot's copy of one sent to it. */
const from = (id: string, bot: string, m: number) => item(id, "agent", m, { by: bot, lead: { handle: `h-${id}` } });
const to = (id: string, bot: string, m: number) => item(id, "agent", m, { by: "lead", lead: { handle: `h-${id}`, to: bot } });

/** Each drawn row: a message by its id, a group of texts with one bot as "bot: ids". */
const drawn = (items: ChatItem[]): string[] =>
  foldRuns(chatRows({ items, hasOlder: false, loadingOlder: false, nowMs: Date.parse(at(59)), timeZone: "UTC" }))
    .flatMap((r: Row) => (r.kind === "message" ? [r.item.id] : r.kind === "fold" ? [`${relayRun(r) ?? "lines"}: ${r.rows.map((x) => ("item" in x ? x.item.id : x.key)).join(" ")}`] : []));

describe("texts with another bot", () => {
  it("back to back with the same bot, sent or received, show as one line; anything between breaks it", () => {
    expect(
      drawn([
        item("a", "lead", 1),
        from("b", "Engineering", 2),
        to("c", "Engineering", 3),
        to("d", "Engineering", 4),
        to("e", "Design", 5),
        from("f", "Engineering", 6),
        item("g", "lead", 7),
        from("h", "Engineering", 8),
        from("i", "Engineering", 9),
      ]),
    ).toEqual(["a", "Engineering: b c d", "e", "f", "g", "Engineering: h i"]);
  });
});

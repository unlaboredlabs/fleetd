import { describe, expect, it } from "vitest";
import type { ChatItem } from "../../src/data/chat";
import { chatRows, type Row } from "./model";
import { withScreens } from "./screenRows";

const at = (d: number, h: number, m = 0) => new Date(Date.UTC(2026, 9, d, h, m)).toISOString();
const NOW = Date.parse(at(19, 18));
const item = (id: string, author: ChatItem["author"], time: string): ChatItem => ({ id, author, kind: "message", text: `text ${id}`, at: time, attachments: [], state: "sent" });
const rows = (items: ChatItem[], hasOlder = false) => chatRows({ items, hasOlder, loadingOlder: false, nowMs: NOW, timeZone: "UTC" });
const keys = (r: readonly Row[]) => r.map((x) => x.key);

describe("a screen's card in the chat", () => {
  const items = [item("a", "human", at(18, 9)), item("b", "lead", at(19, 9)), item("c", "lead", at(19, 10))];

  it("shows a screen listed twice once, so no two rows share a key", () => {
    const twice = [{ id: "s1", at: at(19, 9, 30) }, { id: "s1", at: at(19, 9, 30) }];
    expect(keys(withScreens(rows(items), twice, { hasOlder: false, newer: false })).filter((k) => k === "screen:s1")).toHaveLength(1);
  });
});

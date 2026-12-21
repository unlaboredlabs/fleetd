import { describe, expect, it } from "vitest";
import type { ChatItem } from "../../src/data/chat";
import { chatRows, prepareRows, type Row } from "./model";
import { withScreens } from "./screenRows";
import { foldRuns } from "./systemLines";

const at = (d: number, h: number, m = 0) => new Date(Date.UTC(2026, 9, d, h, m)).toISOString();
const NOW = Date.parse(at(19, 18));
const item = (id: string, author: ChatItem["author"], time: string): ChatItem => ({ id, author, kind: "message", text: `text ${id}`, at: time, attachments: [], state: "sent" });
const rows = (items: ChatItem[], hasOlder = false) => chatRows({ items, hasOlder, loadingOlder: false, nowMs: NOW, timeZone: "UTC" });
const keys = (r: readonly Row[]) => r.map((x) => x.key);

describe("a screen's card in the chat", () => {
  const items = [item("a", "human", at(18, 9)), item("b", "lead", at(19, 9)), item("c", "lead", at(19, 10))];

  it("streams into the message before a card and repositions the card when its ask changes", () => {
    const stream = { ...item("reply", "lead", at(19, 11)), state: "streaming" as const };
    const displayAt = (time: string) => (raw: readonly Row[]) => foldRuns(withScreens(raw, [{ id: "live", at: time }], { hasOlder: false, newer: false }));
    const input = { items: [...items, stream], hasOlder: false, loadingOlder: false, nowMs: NOW, display: displayAt(at(19, 12)) };
    const start = prepareRows(undefined, input);
    const delta = { ...input, items: [...items, { ...stream, text: "Another word" }] };
    const next = prepareRows(start, delta);
    expect(next.rows).toEqual(input.display(chatRows(delta)));
    expect(next.rows.at(-1)).toBe(start.rows.at(-1));
    const changed = { ...delta, display: displayAt(at(19, 9, 30)) };
    expect(prepareRows(next, changed).rows).toEqual(changed.display(chatRows(changed)));
  });

  it("shows a screen listed twice once, so no two rows share a key", () => {
    const twice = [{ id: "s1", at: at(19, 9, 30) }, { id: "s1", at: at(19, 9, 30) }];
    expect(keys(withScreens(rows(items), twice, { hasOlder: false, newer: false })).filter((k) => k === "screen:s1")).toHaveLength(1);
  });
});

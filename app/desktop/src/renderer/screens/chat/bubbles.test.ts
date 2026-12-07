import { describe, expect, it } from "vitest";
import type { ChatBlock, ChatMessage } from "../../../shared/contracts";
import type { ChatItem } from "../../src/data/chat";
import { bubblesOf, replyOf, replyText } from "./bubbles";

const AT = "2026-10-19T09:00:00.000Z";
const item = (id: string, author: ChatItem["author"], text: string, over: Partial<ChatItem> = {}): ChatItem => ({
  id,
  author,
  kind: "message",
  text,
  at: AT,
  attachments: [],
  state: "sent",
  ...over,
});
const split = (text: string, parts: ChatMessage["parts"]): ChatItem => item("m", "lead", text, { message: { parts } as ChatMessage });
const chart: ChatBlock = { v: 1, kind: "chart", chart: "line", title: "Build time", x: ["Mon", "Tue"], series: [{ name: "main", values: [4, 3] }] };

describe("a message's bubbles", () => {

  it("show a block from a newer schema, or one missing what it draws from, as its text", () => {
    const newer = { ...chart, v: 2 } as ChatBlock;
    const broken = { ...chart, series: [{ name: "main", values: [1] }] } as ChatBlock;
    const unknown = { v: 1, kind: "poll" } as unknown as ChatBlock;
    for (const block of [newer, broken, unknown]) {
      expect(bubblesOf(split("```fleetd-block\n{}\n```", [{ start: 0, end: 22, block }]))).toEqual([{ kind: "text", key: "0", text: "```fleetd-block\n{}\n```" }]);
    }
  });
});

describe("a reply", () => {

  it("travels as a quote line, a blank line and your words, and reads back the same", () => {
    const text = replyText("Merge the dates PR first?", "yes, then discounts");
    expect(text).toBe("> Merge the dates PR first?\n\nyes, then discounts");
    expect(replyOf(text)).toEqual({ quote: "Merge the dates PR first?", body: "yes, then discounts" });
    // A message that merely starts with a quote block is not a reply.
    expect(replyOf("> one\n> two\n\nok")).toBeUndefined();
    expect(replyOf("> one")).toBeUndefined();
  });
});

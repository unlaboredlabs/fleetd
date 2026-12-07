import { describe, expect, it } from "vitest";
import { type ChatMessage } from "./desktop";
import { answersOf, bubbles, previewOf, replyOf, replyText } from "./chatView";

const message = (text: string, parts?: ChatMessage["parts"]): ChatMessage => ({
  messageId: "m1",
  projectRef: { machineId: "m", projectId: "p" },
  seq: 1,
  author: "lead",
  text,
  state: "final",
  createdAt: "2026-10-28T10:00:00Z",
  ...(parts === undefined ? {} : { parts }),
});


describe("replies", () => {

  it("writes a reply as the desktop app does, and reads it back", () => {
    const text = replyText("Ship it today?", "Yes, after lunch.");
    expect(text).toBe("> Ship it today?\n\nYes, after lunch.");
    expect(replyOf(text)).toEqual({ quote: "Ship it today?", body: "Yes, after lunch." });
    expect(replyOf("> just a quote")).toBeUndefined();
    expect(replyText("", "Plain")).toBe("Plain");
  });
});

describe("answersOf", () => {

  it("is none without one, or with one a newer hub sent half of", () => {
    expect(answersOf(message("Done."), 0)).toBeUndefined();
    expect(answersOf(undefined, 0)).toBeUndefined();
    expect(answersOf({ ...message("Done."), answers: { messageId: "h7", quote: " " } } as ChatMessage, 0)).toBeUndefined();
    expect(answersOf({ ...message("Done."), answers: { messageId: 7 } } as unknown as ChatMessage, 0)).toBeUndefined();
  });
});

describe("a lead's block", () => {
  const fence = (v: unknown) => `\`\`\`fleetd-block\n${JSON.stringify(v)}\n\`\`\``;
  const table = { v: 1, kind: "table", columns: ["", "Before", "After"], rows: [["Tests", "4,120", "3,870"]] };

  it("draws a table with a blank corner header as a table", () => {
    const text = fence(table);
    expect(bubbles({ text, message: message(text, [{ start: 0, end: text.length, block: table } as never]) })).toEqual([
      { kind: "table", title: undefined, columns: ["", "Before", "After"], rows: [["Tests", "4,120", "3,870"]] },
    ]);
  });

  it("shows one that broke a rule as its words, and the chip only when its JSON doesn't parse", () => {
    const text = fence({ ...table, rows: [["Tests", "4,120"]] });
    const item = { text, message: message(text, [{ start: 0, end: text.length }]), author: "lead" as const };
    expect(bubbles(item)).toEqual([{ kind: "text", text }]);
    expect(previewOf(item)).toBe("Before · After Tests · 4,120");
    const broken = '```fleetd-block\n{"v":1,\n```';
    expect(bubbles({ text: broken, message: message(broken, [{ start: 0, end: broken.length }]) })).toEqual([{ kind: "block", text: "Couldn't show this" }]);
  });
});

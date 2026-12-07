import { describe, expect, it } from "vitest";
import { type ChatMessage } from "./desktop";
import { answersOf, replyOf, replyText } from "./chatView";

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

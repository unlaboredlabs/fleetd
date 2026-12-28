import { describe, expect, it } from "vitest";
import type { ChatItem, ChatMessage } from "../../desktop";
import { answerOf, answersIn, askKey, sameMap, splitAsk, withoutAnswers } from "./chat";

const message = (messageId: string, over: Partial<ChatMessage>): ChatMessage => ({ messageId, seq: 1, author: "human", kind: "message", state: "final", text: "", ...over }) as ChatMessage;
const item = (m: ChatMessage): ChatItem => ({ id: m.messageId, author: m.author, text: m.text, at: "2026-12-28T12:00:00Z", state: "final", message: m }) as unknown as ChatItem;

describe("a chat with the inbox on", () => {
  const asks = item(message("a", { author: "lead", text: "Both prices are ready. Which one?" }));
  const answer = item(message("b", { inbox: true, text: "> Which one?\n\n€29", replyTo: { messageId: "a", part: 0 }, person: { personId: "p2", name: "Mia" } as NonNullable<ChatMessage["person"]> }));
  const plain = item(message("c", { text: "Thanks" }));

  it("holds an answer in its question's card, never as a message of its own", () => {
    expect(withoutAnswers([asks, answer, plain])).toEqual([asks, plain]);
    const found = answersIn([asks, answer, plain]).get(askKey("a", 0))!;
    expect(answerOf(found, "p1")).toEqual({ text: "€29", files: 0, who: "Mia" });
    expect(answerOf(found, "p2").who).toBeUndefined();
  });

  it("keeps an answer's files in the thread, and the list itself where nothing was answered", () => {
    const file = item(message("d", { inbox: true, text: "See this", replyTo: { messageId: "a", part: 0 }, attachments: [{ attachmentId: "f" }] as unknown as NonNullable<ChatMessage["attachments"]> }));
    expect(withoutAnswers([asks, file]).map((i) => i.text)).toEqual([asks.text, ""]);
    const quiet = [asks, plain];
    expect(withoutAnswers(quiet)).toBe(quiet);
  });

  it("splits a bubble where its question begins, and leaves it whole where it isn't its end", () => {
    expect(splitAsk("Both prices are ready. Which one?", "Which one?")).toEqual({ rest: "Both prices are ready.", whole: false });
    expect(splitAsk("Which one?", "Which one?")).toEqual({ rest: "", whole: false });
    expect(splitAsk("Which one? Tell me.", "Which one?")).toEqual({ rest: "Which one? Tell me.", whole: true });
  });

  it("draws bubbles again only for a question that changed", () => {
    const was = new Map([["a", 1]]);
    expect(sameMap(was, new Map([["a", 1]]))).toBe(was);
    expect(sameMap(was, new Map([["a", 2]]))).not.toBe(was);
  });
});

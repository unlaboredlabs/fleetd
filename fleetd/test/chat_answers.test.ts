// A lead bubble that answers several of the person's messages opens with each one's id, `[m1] [m2]`: the hub hides every
// id, never only the first, and quotes the first it may.
import { expect, test } from "bun:test";
import type { ChatAnswers, ChatMessage } from "../src/shared/contracts.ts";
import { answerIds, markAnswers } from "../src/hub/chat/answers.ts";

const lead = (text: string, parts?: ChatMessage["parts"]): ChatMessage =>
  ({ messageId: "m9", projectRef: { machineId: "mc", projectId: "p" }, seq: 9, author: "lead", text, state: "final", createdAt: "2026-12-11T10:00:00Z", ...(parts ? { parts } : {}) }) as ChatMessage;
const quotes: Record<string, ChatAnswers> = { m1: { messageId: "m1", quote: "is the stock count right?" }, m2: { messageId: "m2", quote: "and the reorder level?" } };

test("a bubble opening with two ids shows neither, and quotes the first", () => {
  const m = lead("[m1] [m2] Both are fixed now.");
  expect(answerIds(m)).toEqual(["m1", "m2"]);
  markAnswers(m, (id) => quotes[id]);
  expect(m.text).toBe("Both are fixed now.");
  expect(m.answers).toEqual(quotes.m1);
});

test("an id the hub may not quote still goes, and the next one is quoted", () => {
  const m = lead("[m1][m2], Both are fixed now.");
  markAnswers(m, (id) => (id === "m1" ? undefined : quotes[id]));
  expect(m.text).toBe("Both are fixed now.");
  expect(m.answers).toEqual(quotes.m2);
});

test("each bubble of a split message loses all its ids", () => {
  const bubbles = ["On it.", "[m1] [m2] Both fixed.", "[m2] Reorder level is 5."];
  const text = bubbles.join("\n\n");
  const m = lead(
    text,
    bubbles.map((b) => ({ start: text.indexOf(b), end: text.indexOf(b) + b.length })),
  );
  markAnswers(m, (id) => quotes[id]);
  expect(m.text).toBe("On it.\n\nBoth fixed.\n\nReorder level is 5.");
  expect(m.parts?.map((p) => m.text.slice(p.start, p.end))).toEqual(["On it.", "Both fixed.", "Reorder level is 5."]);
  expect(m.parts?.map((p) => p.answers?.messageId)).toEqual([undefined, "m1", "m2"]);
  expect(m.text).not.toMatch(/\[m\d+\]/);
});

test("an id later in the words stays as written", () => {
  const m = lead("[m1] See [m2] for that.");
  markAnswers(m, (id) => quotes[id]);
  expect(m.text).toBe("See [m2] for that.");
});

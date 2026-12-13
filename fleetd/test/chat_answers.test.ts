// A lead bubble that answers several of the person's messages opens with each one's id, `[m1] [m2]`: the hub hides every
// id, never only the first, and quotes the first it may.
import { expect, test } from "bun:test";
import type { ChatAnswers, ChatMessage } from "../src/shared/contracts.ts";
import { addressedIds, answerIds, markAnswers } from "../src/hub/chat/answers.ts";
import { leadText, replyWords } from "../src/hub/chat/history.ts";
import { chat } from "../src/hub/chat/index.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

const lead = (text: string, parts?: ChatMessage["parts"]): ChatMessage =>
  ({ messageId: "m9", projectRef: { machineId: "mc", projectId: "p" }, seq: 9, author: "lead", text, state: "final", createdAt: "2026-12-11T10:00:00Z", ...(parts ? { parts } : {}) }) as ChatMessage;
const quotes: Record<string, ChatAnswers> = { m1: { messageId: "m1", quote: "is the stock count right?" }, m2: { messageId: "m2", quote: "and the reorder level?" } };

test("reply intent neither supplies nor hides the ids of the messages answered", () => {
  expect(addressedIds(lead("[reply:info] Update."))).toBeUndefined();
  for (const prefix of ["[reply:info] [m1]", "[m1] [reply:info]"]) {
    const message = lead(`${prefix} Update.`);
    expect(addressedIds(message)).toEqual(["m1"]);
    expect(replyWords(message.text)).toBe(replyWords("[reply:info] Update."));
    markAnswers(message, (id) => quotes[id]);
    expect(message.text).toBe("Update.");
    expect(message.parts).toEqual([{ start: 0, end: 7, answers: quotes.m1, reply: "info" }]);
  }
});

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

test("ids a line apart, or a bubble's indent before them, all go too", () => {
  const lines = lead("[m1]\n[m2] Both fixed.");
  markAnswers(lines, (id) => quotes[id]);
  expect(lines.text).toBe("Both fixed.");
  expect(lines.answers).toEqual(quotes.m1);
  const text = "On it.\n\n [m1] [m2] Both fixed.";
  const indented = lead(text, [
    { start: 0, end: 6 },
    { start: 8, end: text.length },
  ]);
  markAnswers(indented, (id) => quotes[id]);
  expect(indented.parts?.map((p) => indented.text.slice(p.start, p.end))).toEqual(["On it.", "Both fixed."]);
  expect(indented.parts?.[1]?.answers).toEqual(quotes.m1);
});

test("the hub's chat shows no id in a new reply, nor in one an older hub saved with the second id left in", () => {
  const { hub, done } = testHub();
  try {
    const c = chat(hub);
    for (const text of ["Stock?", "Reorder?", "Price?"]) c.add(PROJECT, { author: "human", text });
    for (const text of ["[m1]\n[m2] Both fixed.", "On it.\n\n [m1] [m2] Both fixed."]) c.add(PROJECT, { author: "lead", text: leadText(text) });
    // What the hub before this fix saved for "[m1] [m3] Both fixed.": the second id left, and m1's quote.
    const old = c.add(PROJECT, { author: "lead", text: "Both fixed." }).message;
    const legacy = { ...old, text: "[m3] Both fixed.", answers: { messageId: "m1", quote: "Stock?" } };
    hub.db.conn.query("UPDATE chat_messages SET data = ?1 WHERE seq = ?2").run(JSON.stringify(legacy), old.seq);
    const read = c.page(PROJECT, undefined, undefined, 10).messages.slice(3);
    expect(read.map((m) => m.text)).toEqual(["Both fixed.", "On it.\n\nBoth fixed.", "Both fixed."]);
    expect(read.map((m) => m.answers?.messageId ?? m.parts?.find((p) => p.answers)?.answers?.messageId)).toEqual(["m1", "m1", "m1"]);
  } finally {
    done();
  }
});

test("a reply an older hub saved reads as the same reply posted now: a comma left before an id, or the quote it skipped", () => {
  const { hub, done } = testHub();
  try {
    const c = chat(hub);
    for (const text of ["Stock?", "Reorder?"]) c.add(PROJECT, { author: "human", text });
    // What the hub before this fix saved for "[m1], [m2] Both fixed." and "[m2] [m1] Both fixed.", m2 the latest ask.
    const saved = [
      { text: ", [m2] Both fixed.", answers: { messageId: "m1", quote: "Stock?" } },
      { text: "[m1] Both fixed." },
    ];
    for (const s of saved) {
      const old = c.add(PROJECT, { author: "lead", text: "Both fixed." }).message;
      hub.db.conn.query("UPDATE chat_messages SET data = ?1 WHERE seq = ?2").run(JSON.stringify({ ...old, ...s }), old.seq);
    }
    for (const text of ["[m1], [m2] Both fixed.", "[m2] [m1] Both fixed."]) c.add(PROJECT, { author: "lead", text: leadText(text) });
    const read = c.page(PROJECT, undefined, undefined, 10).messages.slice(2);
    expect(read.map((m) => [m.text, m.answers?.quote])).toEqual(Array(4).fill(["Both fixed.", "Stock?"]));
  } finally {
    done();
  }
});

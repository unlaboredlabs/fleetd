// A lead bubble that answers one of the person's messages (chat/answers.ts): the `[m12]` marker is read and always
// stripped, and the answer is kept only when the message answered isn't the person's latest before the reply.
import { expect, test } from "bun:test";
import { chat } from "../src/hub/chat/index.ts";
import { ANSWER_QUOTE_MAX, answerFor, answerIds, answerMarker, answerQuote, answerShown, firstName, markAnswers } from "../src/hub/chat/answers.ts";
import { setChatTags } from "../src/hub/project_lead/store.ts";
import type { ChatMessage } from "../src/shared/contracts.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

const msg = (m: Partial<ChatMessage>) =>
  ({ messageId: "m1", projectRef: PROJECT, seq: 1, author: "human", text: "", createdAt: "2026-11-29T10:00:00Z", ...m }) as ChatMessage;

test("the marker opens a bubble, alone or after its order's [W12], and nowhere else", () => {
  expect(answerMarker("[m12] Done, it's merged.")).toEqual({ at: 0, cut: 6, messageId: "m12" });
  expect(answerMarker("[W3] [m12] Done.")).toEqual({ at: 5, cut: 6, messageId: "m12" });
  expect(answerMarker("[m12][W3] Done.")).toEqual({ at: 0, cut: 5, messageId: "m12" });
  expect(answerMarker("Done [m12].")).toBeUndefined();
  expect(answerMarker("[m0] Done.")).toBeUndefined();
  expect(answerMarker("[M12] Done.")).toBeUndefined();
  expect(answerMarker("[W3] Done.")).toBeUndefined();
});

test("the quote is the message's first line of words, past the quote of a bubble it replied to, cut between words", () => {
  expect(answerQuote(msg({ text: "\n  fix the   login page\nand the footer" }))).toBe("fix the login page");
  expect(answerQuote(msg({ text: "> Want me to merge it?\n\nyes, and bump the pin" }))).toBe("yes, and bump the pin");
  expect(answerQuote(msg({ text: "", attachments: [{ attachmentId: "F1", bytes: 1, mime: "image/png", name: "shot.png" }] }))).toBe("shot.png");
  const long = answerQuote(msg({ text: "word ".repeat(40) }));
  expect(long.endsWith("word…")).toBe(true);
  expect([...long].length).toBeLessThanOrEqual(ANSWER_QUOTE_MAX);
});

test("a quote shows only for a person's earlier message of the same chat that isn't their latest before the reply", () => {
  const reply = msg({ messageId: "m9", author: "lead", seq: 9 });
  const asked = msg({ messageId: "m5", seq: 5 });
  expect(answerShown(reply, asked, 7)).toBe(true);
  expect(answerShown(reply, asked, 5)).toBe(false);
  expect(answerShown(reply, msg({ seq: 10 }), 7)).toBe(false);
  expect(answerShown(reply, { ...asked, author: "lead" }, 7)).toBe(false);
  expect(answerShown(reply, { ...asked, projectRef: { machineId: PROJECT.machineId, projectId: "other" } }, 7)).toBe(false);
  expect(answerShown(reply, { ...asked, history: { kind: "steer" } as unknown as ChatMessage["history"] }, 7)).toBe(false);
  expect(answerShown(reply, undefined, 7)).toBe(false);
  expect(answerFor(reply, { ...asked, text: "merge it" }, 7)).toEqual({ messageId: "m5", quote: "merge it" });
  expect(answerFor(reply, asked, 5)).toBeUndefined();
  // Its writer's first name, only with more than one person in the chat.
  const dana = { ...asked, text: "merge it", person: { personId: "p_dddddddd", name: "  Dana  Park " } };
  expect(answerFor(reply, dana, 7)).toEqual({ messageId: "m5", quote: "merge it" });
  expect(answerFor(reply, dana, 7, true)).toEqual({ by: "Dana", messageId: "m5", quote: "merge it" });
  expect(answerFor(reply, { ...asked, text: "merge it" }, 7, true)).toEqual({ messageId: "m5", quote: "merge it" });
  expect(firstName(" ")).toBeUndefined();
});

test("markers are stripped from every bubble, offsets kept, and each found answer lands on its bubble", () => {
  const text = "[m3] Merged.\n\n[W4] [m5] In review.\n\nAnything else?";
  const m = msg({ author: "lead", text, parts: [{ start: 0, end: 12 }, { start: 14, end: 34 }, { start: 36, end: 50 }] });
  expect(answerIds(m)).toEqual(["m3", "m5"]);
  markAnswers(m, (id) => (id === "m3" ? { messageId: "m3", quote: "merge it" } : undefined));
  expect(m.text).toBe("Merged.\n\n[W4] In review.\n\nAnything else?");
  expect(m.parts?.map((p) => m.text.slice(p.start, p.end))).toEqual(["Merged.", "[W4] In review.", "Anything else?"]);
  expect(m.parts?.[0]?.answers).toEqual({ messageId: "m3", quote: "merge it" });
  expect(m.parts?.[1]?.answers).toBeUndefined();
  const one = msg({ author: "lead", text: "[m3] Merged." });
  markAnswers(one, () => ({ messageId: "m3", quote: "merge it" }));
  expect(one).toMatchObject({ text: "Merged.", answers: { messageId: "m3", quote: "merge it" } });
  expect(one.parts).toBeUndefined();
});

test("in the hub: a burst of asks answered at once quotes each but the latest, streamed or not, tags kept", () => {
  const { hub, done } = testHub();
  try {
    setChatTags(hub.db.conn, PROJECT, true);
    hub.db.conn.run("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (4, ?1, ?2, 'open', ?3)", [
      PROJECT.machineId,
      PROJECT.projectId,
      JSON.stringify({ workstreamId: "W4", projectRef: PROJECT, title: "Price filter", state: "open" }),
    ]);
    const say = (text: string) => chat(hub).add(PROJECT, { author: "human", text, request: text }).message;
    const a = say("fix the login page");
    const b = say("> Ship it?\n\nyes, ship the filter");
    const c = say("and what's the CI status");
    const text = `[${a.messageId}] Login's fixed.\n\n[W4] [${b.messageId}] Filter shipped.\n\n[${c.messageId}] CI is green.`;
    const reply = chat(hub).add(PROJECT, { author: "lead", text, source: "lead:1" }).message;
    expect(reply.text).toBe("Login's fixed.\n\nFilter shipped.\n\nCI is green.");
    expect(reply.parts?.map((p) => p.answers)).toEqual([
      { messageId: a.messageId, quote: "fix the login page" },
      { messageId: b.messageId, quote: "yes, ship the filter" },
      undefined,
    ]);
    expect(reply.parts?.[1]?.about?.workstreamId).toBe("W4");
    expect(chat(hub).byId(reply.messageId)?.parts?.[0]?.answers?.messageId).toBe(a.messageId);

    // Streamed, and of one bubble: answering the latest shows nothing, an earlier one shows, a lead's id never does.
    const latest = chat(hub).add(PROJECT, { author: "lead", text: "", streaming: true, source: "lead:2" }).message;
    expect(chat(hub).finish(latest, `[${c.messageId}] CI is green.`)).toMatchObject({ text: "CI is green." });
    expect(chat(hub).byId(latest.messageId)?.answers).toBeUndefined();
    const earlier = chat(hub).add(PROJECT, { author: "lead", text: "", streaming: true, source: "lead:3" }).message;
    expect(chat(hub).finish(earlier, `[${a.messageId}] Login's fixed.`).answers).toEqual({ messageId: a.messageId, quote: "fix the login page" });
    const self = chat(hub).add(PROJECT, { author: "lead", text: `[${reply.messageId}] Again.`, source: "lead:4" }).message;
    expect(self.text).toBe("Again.");
    expect(self.answers).toBeUndefined();
    // Nobody else's message is touched: a person's own "[m3]" stays as written.
    expect(say(`[${a.messageId}] typo`).text).toBe(`[${a.messageId}] typo`);
  } finally {
    done();
  }
});

test("in the hub: a quote names its writer by first name once a second person has written in the chat", () => {
  const { hub, done } = testHub();
  try {
    const DANA = { personId: "p_dddddddd", name: "Dana Park" };
    const SAM = { personId: "p_ssssssss", name: "Sam Rivera" };
    const say = (text: string, person: typeof DANA) => chat(hub).add(PROJECT, { author: "human", text, request: text, person }).message;
    const a = say("is the dates PR merged?", DANA);
    say("and the CI bump?", DANA);
    const alone = chat(hub).add(PROJECT, { author: "lead", text: `[${a.messageId}] Merged.`, source: "lead:1" }).message;
    expect(alone.answers).toEqual({ messageId: a.messageId, quote: "is the dates PR merged?" });
    say("what about discounts?", SAM);
    const two = chat(hub).add(PROJECT, { author: "lead", text: `[${a.messageId}] Merged.`, source: "lead:2" }).message;
    expect(two.answers).toEqual({ by: "Dana", messageId: a.messageId, quote: "is the dates PR merged?" });
  } finally {
    done();
  }
});

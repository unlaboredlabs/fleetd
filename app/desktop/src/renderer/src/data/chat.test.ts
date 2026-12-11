import { describe, expect, it } from "vitest";
import { afterCall, applyDelta, applyHistory, chatItems, emptyChat, heldChat, mergeLive, mergeMessages, settleSends, toResend, upsertSend, type ChatSend } from "./chat";
import type { ChatHistoryOutput, ChatMessage } from "./chat-contract";

const ref = { machineId: "devbox", projectId: "storefront" };
const msg = (seq: number, patch: Partial<ChatMessage> = {}): ChatMessage => ({
  messageId: `m${seq}`,
  projectRef: ref,
  seq,
  author: "lead",
  state: "final",
  text: `message ${seq}`,
  createdAt: `2026-10-19T10:00:${String(seq % 60).padStart(2, "0")}.000Z`,
  ...patch,
});
const page = (messages: ChatMessage[], moreBefore = false): ChatHistoryOutput => ({
  messages,
  moreBefore,
  moreAfter: false,
  state: { projectRef: ref, needsYou: false, leadWorking: false, lastSeq: messages.at(-1)?.seq ?? 0 },
});
const row = (id: string, patch: Partial<ChatSend> = {}): ChatSend => ({
  clientRequestId: id,
  text: "ship it",
  attachments: [],
  at: "2026-10-19T10:01:00.000Z",
  state: { t: "sending" },
  ...patch,
});
const delta = (messageId: string, offset: number, append: string) => ({ projectRef: ref, messageId, seq: 1, offset, append });
/** When a delta arrives, on the hub's clock. */
const NOW = Date.parse("2026-10-19T10:02:00.000Z");

describe("chat messages", () => {
  it("merge by id in seq order, from any source in any order, and an older copy never wins", () => {
    let chat = applyHistory(emptyChat, page([msg(2), msg(3)], true), "latest");
    const edited = msg(3, { text: "fixed", updatedAt: "2026-10-19T11:00:00.000Z" });
    chat = mergeMessages(chat, [edited, msg(1)]);
    chat = mergeMessages(chat, [msg(3)]);
    expect(chat.messages.map((m) => [m.seq, m.text])).toEqual([
      [1, "message 1"],
      [2, "message 2"],
      [3, "fixed"],
    ]);
  });

  it("pages back past CHAT_KEEP to the very first message, never evicting the newest; live messages still land", () => {
    const run = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
    let chat = applyHistory(emptyChat, page(run(1001, 3000), true), "latest");
    while (chat.hasOlder) {
      const oldest = chat.messages[0]?.seq ?? 0;
      const from = Math.max(1, oldest - 50);
      chat = applyHistory(chat, page(run(from, oldest - 1), from > 1), "older");
    }
    expect([chat.messages[0]?.seq, chat.messages.at(-1)?.seq, chat.messages.length]).toEqual([1, 3000, 3000]);
    // The window paged back to is kept; a live message lands at the end, the oldest giving way.
    chat = mergeLive(chat, msg(3001));
    expect([chat.messages[0]?.seq, chat.messages.at(-1)?.seq, chat.messages.length, chat.hasOlder]).toEqual([2, 3001, 3000, true]);
  });

  it("a reconnect's latest page keeps the older pages it joins up with, and starts over one it doesn't", () => {
    const run = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
    let chat = applyHistory(emptyChat, page(run(51, 100), true), "latest");
    chat = applyHistory({ ...chat, loadingOlder: true }, page(run(1, 50), true), "older");
    const held = heldChat(chat);
    if (held === undefined) throw new Error("not held");
    // Two came while the link was down: the page reaches back past what it held.
    const joined = applyHistory(held, page([...run(53, 100), msg(73, { text: "edited", updatedAt: "2026-10-19T12:00:00.000Z" }), ...run(101, 102)].sort((a, b) => a.seq - b.seq), true), "latest");
    expect(joined.messages.map((m) => m.seq)).toEqual(run(1, 102).map((m) => m.seq));
    expect(joined.messages.find((m) => m.seq === 73)?.text).toBe("edited");
    expect([joined.hasOlder, joined.cached, joined.loaded]).toEqual([true, false, true]);
    // Too much came: the page doesn't reach what it held, so it starts over.
    const apart = applyHistory(held, page(run(200, 249), true), "latest");
    expect(apart.messages.map((m) => m.seq)).toEqual(run(200, 249).map((m) => m.seq));
    expect(apart.hasOlder).toBe(true);
    // A page with nothing before it is the whole chat: what it held from before is gone from the hub.
    const whole = applyHistory(held, page(run(53, 102)), "latest");
    expect([whole.messages[0]?.seq, whole.hasOlder]).toEqual([53, false]);
  });

  it("streams by offset: a repeat or overlap adds only what's new, a jump past the end is a gap, the final ends it", () => {
    let chat = applyHistory(emptyChat, page([msg(1, { state: "streaming", text: "" })]), "latest");
    chat = applyDelta(chat, delta("m1", 0, "Hel"), NOW);
    chat = applyDelta(chat, delta("m1", 3, "lo"), NOW);
    chat = applyDelta(chat, delta("m1", 3, "lo"), NOW);
    chat = applyDelta(chat, delta("m1", 4, "o, wo"), NOW);
    expect(chatItems(chat, []).map((i) => [i.text, i.state])).toEqual([["Hello, wo", "streaming"]]);
    expect(applyDelta(chat, delta("m1", 20, "x"), NOW).gap).toBe(true);
    chat = mergeMessages(chat, [msg(1, { text: "Hello, world", updatedAt: "2026-10-19T10:00:05.000Z" })]);
    expect(chatItems(chat, []).map((i) => [i.text, i.state])).toEqual([["Hello, world", "sent"]]);
    expect(applyDelta(chat, delta("m1", 12, "!"), NOW)).toBe(chat);
  });
});

describe("the person's sends", () => {
  it("a cut-off is never 'not sent'; a timeout is unanswered; a refusal fails; no hub queues it", () => {
    expect(afterCall(row("c1"), { ok: false, error: { code: "disconnected", message: "" } })?.state).toEqual({ t: "reconnecting" });
    expect(afterCall(row("c1"), { ok: false, error: { code: "timeout", message: "" } })?.state).toEqual({ t: "unanswered" });
    expect(afterCall(row("c1"), { ok: false, error: { code: "invalid", message: "too long" } })?.state.t).toBe("failed");
    expect(afterCall(row("c1"), { ok: false, error: { code: "offline", message: "" } })?.state).toEqual({ t: "queued" });
    expect(afterCall(row("c1", { reached: true }), { ok: false, error: { code: "offline", message: "" } })?.state).toEqual({ t: "reconnecting" });
    expect(afterCall(row("c1"), { ok: true, message: msg(5, { author: "human" }) })).toBeUndefined();
  });

  it("a resend keeps its place and remembers it may have reached the hub; only cut-off rows resend", () => {
    let rows = upsertSend([], row("c1"));
    rows = upsertSend(rows, row("c2"));
    rows = upsertSend(rows, { ...row("c1"), state: { t: "reconnecting" }, reached: true });
    rows = upsertSend(rows, row("c1"));
    expect(rows.map((r) => [r.clientRequestId, r.reached === true])).toEqual([
      ["c1", true],
      ["c2", false],
    ]);
    const failed = row("c3", { state: { t: "failed", error: { code: "invalid", message: "x" } } });
    expect(toResend([...rows, failed, row("c4", { state: { t: "unanswered" } })]).map((r) => r.clientRequestId)).toEqual(["c4"]);
  });

  it("the hub's echo settles its row, whichever comes first; a failed row never settles away", () => {
    const failed = row("c2", { state: { t: "failed", error: { code: "invalid", message: "x" } } });
    // The hub keeps a clientRequestId after the key that sent it.
    const echoes = [msg(9, { author: "human", clientRequestId: "key_7f3qa2m4:c1" }), msg(10, { author: "human", clientRequestId: "key_7f3qa2m4:c2" })];
    const rows = settleSends([row("c1"), failed], echoes);
    expect(rows.map((r) => r.clientRequestId)).toEqual(["c2"]);
    // The hub's copy is your send under the id it went with; the failed row it also has isn't a second one.
    const both = chatItems(mergeMessages(emptyChat, echoes), rows);
    expect(both.map((i) => [i.id, i.clientRequestId])).toEqual([
      ["m9", "c1"],
      ["m10", "c2"],
    ]);
    const items = chatItems(emptyChat, [row("c3", { state: { t: "reconnecting" } }), failed]);
    expect(items.map((i) => [i.id, i.author, i.state])).toEqual([
      ["c3", "human", "reconnecting"],
      ["c2", "human", "failed"],
    ]);
  });

  it("draw a resend of your unanswered message after a failed turn as the one bubble, and anything else as its own", () => {
    // The hub keeps the one message and asks the lead again (its chat/resend.ts).
    const chat = mergeMessages(emptyChat, [msg(1), msg(2, { author: "human", text: "ship it" })]);
    const ids = (sends: ChatSend[], retrying: boolean) => chatItems(chat, sends, retrying).map((i) => i.id);
    expect(ids([row("c1"), row("c2", { text: "and the docs" })], true)).toEqual(["m1", "m2", "c2"]);
    // No failure: a send is its own bubble until the hub says otherwise.
    expect(ids([row("c1")], false)).toEqual(["m1", "m2", "c1"]);
    // Answered since: a new ask.
    const answered = mergeMessages(chat, [msg(3)]);
    expect(chatItems(answered, [row("c1")], true).map((i) => i.id)).toEqual(["m1", "m2", "m3", "c1"]);
  });
});

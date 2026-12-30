import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatMessage, InboxItem } from "./desktop";
import { asBack, backOf, beforeOf, Inbox, inboxOf, keptInbox, noInbox, parseInbox, type InboxRefusal, type InboxState } from "./inbox";

const item = (id: string, more: Partial<InboxItem> = {}): InboxItem => ({ id, kind: "question", at: "2026-12-28T10:00:00Z", text: `${id}?`, messageId: `m_${id}`, part: 0, ...more }) as InboxItem;
const message = (seq: number, author: "human" | "lead", text: string): ChatMessage => ({ messageId: `m_${String(seq)}`, seq, author, text, at: "2026-12-28T10:00:00Z" }) as unknown as ChatMessage;

/** A hub that holds answers as the real one does: once per request id, until they went. */
const hub = (items: InboxItem[]) => {
  const answers: Array<{ id: string; clientRequestId: string }> = [];
  const calls: Array<[string, Record<string, unknown>]> = [];
  let up = true;
  /** The link goes after the hub took the call, before its answer. */
  let cut = false;
  let state: InboxState = { ...noInbox, offered: true, on: true };
  const refused: InboxRefusal[] = [];
  let n = 0;
  const call = async (tool: string, input: Record<string, unknown>) => {
    calls.push([tool, input]);
    await Promise.resolve();
    if (!up) return { ok: false, error: { code: "offline", message: "No connection." } };
    if (tool === "inbox_list") return { ok: true, output: { items: items.map((i) => ({ ...i })) } };
    if (tool === "inbox_set") return { ok: true, output: { on: input.on } };
    if (tool === "chat_history") return { ok: true, output: { messages: [], hasOlder: false, hasNewer: false } };
    const at = items.findIndex((i) => i.id === input.id);
    if (tool === "inbox_undo") {
      if (at < 0) return { ok: false, error: { code: "conflict", reason: "sent", message: "It went already." } };
      const { held, ...rest } = items[at]!;
      if (held?.clientRequestId !== input.clientRequestId) return { ok: false, error: { code: "conflict", reason: "sent", message: "Already sent." } };
      items[at] = rest;
      return { ok: true, output: held?.text === undefined ? {} : { text: held.text } };
    }
    const before = answers.find((a) => a.clientRequestId === input.clientRequestId);
    if (before === undefined) {
      if (at < 0 || items[at]!.held !== undefined) return { ok: false, error: { code: "conflict", reason: "answered", message: "Answered already." } };
      answers.push(input as never);
      items[at] = { ...items[at]!, held: { clientRequestId: input.clientRequestId as string, ...(input.dismiss === true ? { dismiss: true } : { text: input.text as string }), until: "2026-12-28T10:00:07Z" } };
    }
    if (cut) return { ok: false, error: { code: "disconnected", message: "The connection was lost." } };
    return { ok: true, output: { held: items.find((i) => i.id === input.id)?.held } };
  };
  const inbox = new Inbox({
    call: call as never,
    get: () => state,
    set: (next) => void (state = next),
    live: () => up,
    messages: () => [],
    newId: () => `r${String((n += 1))}`,
    zone: () => ({}),
    onRefused: (_, what) => void refused.push(what),
  });
  return { inbox, answers, calls, refused, items, get state() { return state; }, set state(s) { state = s; }, link: (next: boolean) => void (up = next), cut: (next: boolean) => void (cut = next) };
};
const states = (h: { state: InboxState }) => inboxOf(h.state, "shop").map((e) => `${e.id} ${e.state}`);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());
const settle = () => vi.advanceTimersByTimeAsync(0);

it("shows an answer at once, holds it, and says it went when the hub's list has left it out", async () => {
  const h = hub([item("a"), item("b")]);
  await h.inbox.read("shop");
  h.inbox.answer("shop", "a", { text: "Yes" });
  expect(states(h)).toEqual(["a held", "b waiting"]);
  await settle();
  h.items.shift();
  await vi.advanceTimersByTimeAsync(8_000);
  expect(states(h)).toEqual(["b waiting", "a answered"]);
  expect(inboxOf(h.state, "shop")[1]?.answer?.text).toBe("Yes");
});

it("keeps an answer given with no link, on disk too, and sends it once under one id", async () => {
  const h = hub([item("a")]);
  await h.inbox.read("shop");
  h.link(false);
  h.inbox.answer("shop", "a", { text: "Yes" });
  await settle();
  expect(h.answers).toEqual([]);
  // The app was closed and opened again.
  h.state = parseInbox(JSON.parse(JSON.stringify(keptInbox(h.state))))!;
  expect(states(h)).toEqual(["a held"]);
  h.link(true);
  h.cut(true);
  h.inbox.live(["shop"]);
  await settle();
  h.cut(false);
  h.inbox.live(["shop"]);
  await settle();
  expect(h.answers).toHaveLength(1);
  expect(h.calls.filter(([t]) => t === "inbox_answer").map(([, i]) => i.clientRequestId)).toEqual(["r1", "r1"]);
  expect(h.refused).toEqual([]);
});

it("takes an answer back: before it left the phone, on its way and once held", async () => {
  const h = hub([item("a")]);
  await h.inbox.read("shop");
  h.link(false);
  h.inbox.answer("shop", "a", { text: "One" });
  await settle();
  expect(h.inbox.undo("shop", "a")).toBe("One");
  h.link(true);
  h.inbox.answer("shop", "a", { text: "Two" });
  expect(h.inbox.undo("shop", "a")).toBe("Two");
  expect(states(h)).toEqual(["a waiting"]);
  await settle();
  expect(h.items[0]?.held).toBeUndefined();
  h.inbox.answer("shop", "a", { text: "Three" });
  await settle();
  expect(h.inbox.undo("shop", "a")).toBe("Three");
  await settle();
  expect(states(h)).toEqual(["a waiting"]);
  expect(h.items[0]?.held).toBeUndefined();
});

it("says so when Undo comes too late, or another device's answer stands", async () => {
  const h = hub([item("a"), item("b")]);
  await h.inbox.read("shop");
  h.inbox.answer("shop", "a", { text: "Yes" });
  await settle();
  h.items.shift();
  h.inbox.undo("shop", "a");
  await settle();
  expect(h.refused).toEqual([{ t: "sent", id: "a" }]);
  expect(states(h)).toEqual(["b waiting", "a answered"]);
  h.items[0] = item("b", { held: { text: "No", until: "2026-12-28T10:00:07Z" } });
  h.inbox.answer("shop", "b", { text: "Yes" });
  await settle();
  expect(h.refused[1]).toMatchObject({ t: "answered", op: { id: "b" } });
  expect(inboxOf(h.state, "shop")[0]?.answer?.text).toBe("No");
});

it("does nothing at all while the switch is off, or the hub knows no inbox", async () => {
  const h = hub([item("a")]);
  h.state = { ...noInbox, offered: true };
  h.inbox.live(["shop"]);
  h.inbox.event({ type: "chat.message", data: { projectRef: { name: "shop" }, state: "complete" } } as never, "shop");
  await h.inbox.read("shop");
  expect(h.calls).toEqual([]);
  h.inbox.said({ on: true }, "shop");
  await settle();
  expect(states(h)).toEqual(["a waiting"]);
  h.inbox.said({ offered: false }, "shop");
  expect(h.state).toEqual(noInbox);
});

it("shows the few messages before a question, and what was asked back about it", () => {
  const chat = [...Array.from({ length: 9 }, (_, i) => message(i + 1, "lead", `n${String(i + 1)}`)), message(10, "human", asBack("Which price?", "Which ones?")), message(11, "lead", "Two."), message(12, "human", "Go on"), message(13, "lead", "Sure")];
  expect(beforeOf(chat, "m_9")?.map((m) => m.text)).toEqual(["n3", "n4", "n5", "n6", "n7", "n8", "n9"]);
  expect(backOf(chat, "Which price?").map((m) => m.seq)).toEqual([10, 11]);
});

it("takes back only the exact hold shown to its owner, never a teammate's", async () => {
  const until = "2026-12-28T10:00:07Z";
  const h = hub([item("a", { held: { until, clientRequestId: "desktop", text: "My words" } }), item("b", { held: { until } })]);
  await h.inbox.read("shop");
  expect(inboxOf(h.state, "shop")[1]?.undoId).toBeUndefined();
  h.inbox.undo("shop", "b");
  expect(h.inbox.undo("shop", "a")).toBe("My words");
  await settle();
  expect(h.calls.filter(([tool]) => tool === "inbox_undo")).toEqual([["inbox_undo", expect.objectContaining({ id: "a", clientRequestId: "desktop" })]]);
  expect(states(h)).toEqual(["a waiting", "b held"]);
});

it("serializes an immediate correction after Undo, even across a lost response and restart", async () => {
  const h = hub([item("a")]);
  await h.inbox.read("shop");
  h.cut(true);
  h.inbox.answer("shop", "a", { text: "One" });
  await settle();
  h.link(false);
  expect(h.inbox.undo("shop", "a")).toBe("One");
  h.inbox.answer("shop", "a", { text: "Two" });
  h.state = parseInbox(JSON.parse(JSON.stringify(keptInbox(h.state))))!;
  h.cut(false);
  h.link(true);
  h.inbox.live(["shop"]);
  await settle();
  expect(h.items[0]?.held).toMatchObject({ text: "Two", clientRequestId: "r2" });
  expect(h.refused).toEqual([]);
});

it("drops a stale local hold when a second device replaces it", async () => {
  const h = hub([item("a")]);
  await h.inbox.read("shop");
  h.inbox.answer("shop", "a", { text: "First" });
  await settle();
  h.items[0] = item("a", { held: { text: "Second", clientRequestId: "other", until: "2026-12-28T10:00:07Z" } });
  await h.inbox.read("shop");
  expect(inboxOf(h.state, "shop")[0]).toMatchObject({ undoId: "other", answer: { text: "Second" } });
});

it("keeps a correction if the first answer never reached the hub before Undo", async () => {
  const h = hub([item("a")]);
  await h.inbox.read("shop");
  h.inbox.answer("shop", "a", { text: "One" });
  h.link(false);
  await settle();
  h.inbox.undo("shop", "a");
  h.inbox.answer("shop", "a", { text: "Two" });
  h.link(true);
  h.inbox.live(["shop"]);
  await settle();
  expect(h.items[0]?.held).toMatchObject({ text: "Two", clientRequestId: "r2" });
  expect(h.refused).toEqual([]);
});

it("keeps follow-ups separate even when two questions have identical words", () => {
  const follow = (id: string) => ({ ...message(1, "human", asBack("Which?", "What price?")), clientRequestId: id });
  const a = follow("device:follow-m1.0-first");
  const b = follow("follow-m2.0-second");
  expect(backOf([a, message(2, "lead", "€10"), b, message(4, "lead", "€20")], "Which?", "follow-m1.0-").map((m) => m.text)).toEqual([a.text, "€10"]);
});

it("keeps unrelated bot updates out of a follow-up, and finds its explicit reply after another message", () => {
  const follow = message(1, "human", asBack("Which?", "What price?"));
  const messages = [
    follow,
    { ...message(2, "lead", "The build finished"), addressed: [] },
    { ...message(3, "lead", "Tomorrow"), addressed: ["m_7"] },
    message(4, "human", "Go on"),
    { ...message(5, "lead", "€10"), addressed: [follow.messageId] },
  ];
  expect(backOf(messages, "Which?").map((m) => m.seq)).toEqual([1, 5]);
});

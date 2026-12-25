import { describe, expect, it } from "vitest";
import { applyDelta, applyHistory, chatItems, emptyChat, mergeMessages, settleSends, type ChatSend } from "./chat";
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
  it("keeps hidden messages hidden and updates waiting and pending rows while streaming", () => {
    const messages = [msg(1, { author: "system" }), msg(2, { author: "human" })] as const;
    const stream = { at: messages[0].createdAt, text: "hello" };
    const chat = { ...emptyChat, messages, streams: { m1: stream, m3: stream } };
    const first = chatItems(chat, []);
    const next = chatItems({ ...chat, leadWaiting: { m2: "offline" }, streams: { ...chat.streams, m3: { ...stream, text: "hello!" } } }, [row("c4")]);
    expect(first.map((item) => item.text)).toEqual(["message 2", "hello"]);
    expect(next.map((item) => [item.id, item.text, item.leadWaiting])).toEqual([
      ["m2", "message 2", "offline"],
      ["m3", "hello!", undefined],
      ["c4", "ship it", undefined],
    ]);
  });

  it("keeps the line saying who stopped the bot, beside the other system lines it hides", () => {
    const chat = applyHistory(emptyChat, page([msg(1, { author: "human" }), msg(2, { author: "system", text: "Max stopped it", stop: true }), msg(3, { author: "system" })]), "latest");
    expect(chatItems(chat, []).map((i) => [i.kind, i.text])).toEqual([["message", "message 1"], ["event", "Max stopped it"]]);
  });

  it("keeps a request answered in the open chat in its place, and leaves one that had ended out", () => {
    const ask = (seq: number, state: string, patch: Partial<ChatMessage> = {}) =>
      msg(seq, { text: "", item: { kind: "command_approval", requestId: `Q${seq}`, machineId: "devbox", state } as unknown as NonNullable<ChatMessage["item"]>, ...patch });
    const later = { updatedAt: "2026-10-19T10:05:00.000Z" };
    const chat = mergeMessages(applyHistory(emptyChat, page([ask(1, "denied"), ask(2, "open"), msg(3)]), "latest"), [ask(2, "denied", later)]);
    expect(chatItems(chat, []).map((i) => i.id)).toEqual(["m2", "m3"]);
    expect(chatItems(applyHistory(emptyChat, page([ask(2, "denied", later), msg(3)]), "latest"), []).map((i) => i.id)).toEqual(["m3"]);
  });

  it("keeps what a request asked for when the hub sends its answer bare, as it does for a long one", () => {
    const later = { updatedAt: "2026-10-19T10:05:00.000Z", text: "" };
    const base = { kind: "command_approval", requestId: "Q1", machineId: "devbox" };
    const permission = { toolName: "Bash", summary: "make deploy", input: { command: "make deploy\nmake check" } };
    const items = [{ ref: "op://Work/Stripe", kind: "login", title: "Stripe" }];
    const open = [
      msg(1, { text: "", item: { ...base, state: "open", note: "not run: the node was offline", permission } as unknown as NonNullable<ChatMessage["item"]> }),
      msg(2, { text: "", item: { kind: "secret_request", requestId: "Q2", name: "KEY", sink: "env:shop", text: "To publish the release", state: "open" } as unknown as NonNullable<ChatMessage["item"]> }),
      msg(3, { text: "", vaultImport: { proposalId: "V1", scope: "hub", state: "open", why: "For the shop", items } as unknown as NonNullable<ChatMessage["vaultImport"]> }),
    ];
    const chat = mergeMessages(applyHistory(emptyChat, page(open), "latest"), [
      msg(1, { ...later, item: { ...base, state: "denied" } as unknown as NonNullable<ChatMessage["item"]> }),
      msg(2, { ...later, item: { kind: "secret_request", requestId: "Q2", name: "KEY", sink: "env:shop", text: "", state: "withdrawn" } as unknown as NonNullable<ChatMessage["item"]> }),
      msg(3, { ...later, vaultImport: { proposalId: "V1", scope: "hub", state: "dismissed", why: "", items: [] } as unknown as NonNullable<ChatMessage["vaultImport"]> }),
    ]);
    expect(chatItems(chat, []).map((i) => i.id)).toEqual(["m1", "m2", "m3"]);
    expect(chat.messages.map((m) => m.item ?? m.vaultImport)).toEqual([
      { ...base, state: "denied", permission },
      { kind: "secret_request", requestId: "Q2", name: "KEY", sink: "env:shop", text: "To publish the release", state: "withdrawn" },
      { proposalId: "V1", scope: "hub", state: "dismissed", why: "For the shop", items },
    ]);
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
});

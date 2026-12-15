import { afterEach, describe, expect, it, vi } from "vitest";
import type { HubError, HubFrame } from "../../../shared/hub";
import { CHAT_PAGE } from "./chat";
import type { ChatMessage } from "./chat-contract";
import { live, snapshot } from "./fixtures.test-util";
import { createDataLayer, type Batch, type HubApi } from "./queries";
import { selectChat } from "./selectors";

type Answer = { ok: true; output: unknown } | { ok: false; error: HubError };

const fakeHub = () => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const calls: { tool: string; input: Record<string, unknown>; answer: (a: Answer) => void }[] = [];
  const chats: unknown[] = [];
  const hub: HubApi = {
    call: (tool, input) =>
      new Promise((resolve) => calls.push({ tool, input: input as Record<string, unknown>, answer: resolve })),
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    chat: (project) => {
      chats.push(project);
      return Promise.resolve();
    },
    focus: () => Promise.resolve(),
  };
  const of = (tool: string) => calls.filter((c) => c.tool === tool);
  return { hub, send: (f: HubFrame) => listener(f), calls, of, chats };
};

const KEY = "devbox/storefront";
const ref = { machineId: "devbox", projectId: "storefront" };
const msg = (seq: number, patch: Partial<ChatMessage> = {}): ChatMessage => ({
  messageId: `m${seq}`,
  projectRef: ref,
  seq,
  author: "lead",
  state: "final",
  text: `message ${seq}`,
  createdAt: "2026-10-19T10:00:00.000Z",
  ...patch,
});
const chatEvent = (seq: number, type: string, data: unknown): HubFrame => ({
  t: "event",
  event: { seq, at: "2026-10-19T10:00:00.000Z", type, summary: type, data },
});
const page = (messages: ChatMessage[], { moreBefore = false, needsYou = false } = {}): Answer => ({
  ok: true,
  output: { messages, moreBefore, moreAfter: false, state: { projectRef: ref, needsYou, leadWorking: false, lastSeq: messages.at(-1)?.seq ?? 0 } },
});
const delta = (messageId: string, offset: number, append: string, seq = 3): HubFrame => ({
  t: "chat_delta",
  delta: { projectRef: ref, messageId, seq, offset, append },
});
const messageEvent = (seq: number, m: ChatMessage, carry = true): HubFrame =>
  chatEvent(seq, "chat.message", {
    projectRef: ref,
    messageId: m.messageId,
    seq: m.seq,
    author: m.author,
    state: m.state,
    ...(carry ? { message: m } : {}),
  });
const err = (code: string): Answer => ({ ok: false, error: { code, message: code } });

const connected = async (batch?: Batch, initial = [msg(1), msg(2)]) => {
  const fake = fakeHub();
  const layer = createDataLayer(fake.hub, Date.now, undefined, batch);
  layer.start();
  fake.send(live());
  fake.send(snapshot(1));
  layer.chat.open(KEY);
  await Promise.resolve();
  fake.of("chat_history")[0]?.answer(page(initial, { moreBefore: true, needsYou: true }));
  await vi.waitFor(() => expect(selectChat(KEY)(layer.store.getState())).toBeDefined());
  return { fake, layer };
};

const items = (layer: Awaited<ReturnType<typeof connected>>["layer"]) =>
  selectChat(KEY)(layer.store.getState())?.items.map((i) => [i.id, i.state]);

afterEach(() => vi.useRealTimers());

describe("chat history", () => {
  it.each(["latest compact", "window compact", "window embedded"])("updates a dismissed ask in the visible chat: %s", async (mode) => {
    const part = { start: 0, end: 4, block: { v: 1, kind: "ask" as const, question: "How big?" } };
    const ask = msg(3, { parts: [part] });
    const far = mode.startsWith("window");
    const { fake, layer } = await connected(undefined, [far ? msg(153) : ask]);
    if (far) {
      const jump = layer.chat.jump(KEY, ask.messageId);
      fake.of("chat_history").at(-1)?.answer({ ok: true, output: { messages: [ask], moreBefore: true, moreAfter: true } });
      await jump;
    }
    const changed = { ...ask, updatedAt: "2026-10-19T10:01:00.000Z", parts: [{ ...part, dismissed: true }] };
    const embedded = mode.endsWith("embedded");
    fake.send(messageEvent(2, changed, embedded));
    if (!embedded) {
      await Promise.resolve();
      const read = fake.of("chat_history").at(-1);
      expect(read?.input).toMatchObject({ after: 2, limit: 1 });
      read?.answer(page([changed]));
    }
    await vi.waitFor(() => expect(selectChat(KEY)(layer.store.getState())?.items.at(-1)?.message?.parts?.[0]?.dismissed).toBe(true));
    if (far) expect(layer.store.getState().chats[KEY]?.messages.map((message) => message.seq)).toEqual([153]);
  });

  it("a message the hub takes while the chat is held shows in it, not nowhere", async () => {
    const { fake, layer } = await connected();
    fake.send({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } });
    fake.send(live());
    fake.send(snapshot(5));
    const out = layer.chat.send(KEY, { text: "ship it" }, "c1");
    const mine = msg(3, { author: "human", text: "ship it", clientRequestId: "c1" });
    fake.of("chat_send")[0]?.answer({ ok: true, output: { message: mine } });
    expect(await out).toBe("sent");
    expect(selectChat(KEY)(layer.store.getState())?.held).toBe(true);
    expect(items(layer)).toEqual([["m1", "sent"], ["m2", "sent"], ["m3", "sent"]]);
  });

  it("subscribes to the open chat's stream; deltas merge without duplicates; a gap reads the latest page again", async () => {
    const { fake, layer } = await connected();
    expect(fake.chats).toEqual([ref]);
    fake.send(messageEvent(2, msg(3, { state: "streaming", text: "" })));
    fake.send(delta("m3", 0, "Looking"));
    fake.send(delta("m3", 0, "Looking"));
    expect(selectChat(KEY)(layer.store.getState())?.items.at(-1)).toMatchObject({ id: "m3", text: "Looking", state: "streaming" });
    fake.send(delta("m3", 50, "!"));
    await Promise.resolve();
    expect(fake.of("chat_history")).toHaveLength(2);
    fake.of("chat_history")[1]?.answer(page([msg(2), msg(3, { text: "Looking at it now", updatedAt: "2026-10-19T10:01:00.000Z" })]));
    await vi.waitFor(() => expect(items(layer)).toEqual([["m1", "sent"], ["m2", "sent"], ["m3", "sent"]]));
    layer.chat.close();
    expect(fake.chats).toEqual([ref, null]);
  });

  it("a reply that lands final while the latest page loads isn't lost to the page's older streaming copy", async () => {
    const { fake, layer } = await connected();
    fake.send({ t: "state", state: { phase: "retrying", hub: "devbox:4790", reason: "closed", retryAt: 1 } });
    fake.send(live());
    fake.send(snapshot(5));
    await Promise.resolve();
    const full = "Reading the proposal and the current app code.";
    // The hub read the page just before the reply finished, and the final event overtook the answer.
    fake.send(messageEvent(6, msg(3, { text: full, updatedAt: "2026-10-19T10:02:00.000Z" })));
    fake.of("chat_history")[1]?.answer(page([msg(2), msg(3, { state: "streaming", text: "Reading the", updatedAt: "2026-10-19T10:01:00.000Z" })]));
    await vi.waitFor(() => expect(items(layer)).toEqual([["m2", "sent"], ["m3", "sent"]]));
    expect(selectChat(KEY)(layer.store.getState())?.items.at(-1)?.text).toBe(full);
  });

  it("a held chat read again after a drop keeps a reply that lands final meanwhile, over the page's older copy", async () => {
    const { fake, layer } = await connected();
    fake.send(messageEvent(2, msg(3, { state: "streaming", text: "" })));
    fake.send(delta("m3", 0, "Reading"));
    fake.send({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } });
    fake.send(live());
    fake.send(snapshot(5));
    await Promise.resolve();
    const full = "Reading the proposal and the current app code.";
    fake.send(messageEvent(6, msg(3, { text: full, updatedAt: "2026-10-19T10:02:00.000Z" })));
    // Held until the page lands: what it shows is still the copy from before the drop.
    expect(selectChat(KEY)(layer.store.getState())).toMatchObject({ held: true });
    fake.of("chat_history")[1]?.answer(page([msg(2), msg(3, { state: "streaming", text: "Reading the", updatedAt: "2026-10-19T10:01:00.000Z" })]));
    await vi.waitFor(() => expect(selectChat(KEY)(layer.store.getState())?.held).toBe(false));
    expect(items(layer)).toEqual([["m2", "sent"], ["m3", "sent"]]);
    expect(selectChat(KEY)(layer.store.getState())?.items.at(-1)?.text).toBe(full);
  });
});

describe("sending", () => {

  it("a timeout retries once in the call, then waits as unanswered and goes again on reconnect, same id", async () => {
    const { fake, layer } = await connected();
    const out = layer.chat.send(KEY, { text: "do it" }, "c1");
    fake.of("chat_send")[0]?.answer(err("timeout"));
    await vi.waitFor(() => expect(fake.of("chat_send")).toHaveLength(2));
    fake.of("chat_send")[1]?.answer(err("timeout"));
    expect(await out).toBe("pending");
    expect(items(layer)?.at(-1)).toEqual(["c1", "unanswered"]);
    fake.send({ t: "state", state: { phase: "connecting", hub: "devbox:4710", attempt: 1 } });
    fake.send(live());
    fake.send(snapshot(9));
    await vi.waitFor(() => expect(fake.of("chat_send")).toHaveLength(3));
    expect(fake.of("chat_send").map((c) => c.input["clientRequestId"])).toEqual(["c1", "c1", "c1"]);
  });

  it("offline, a message is queued under its own id and goes, once, when the link is back", async () => {
    const { fake, layer } = await connected();
    fake.send({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } });
    expect(await layer.chat.send(KEY, { text: "hold the release" }, "c1")).toBe("pending");
    expect(fake.of("chat_send")).toHaveLength(0);
    expect(items(layer)?.at(-1)).toEqual(["c1", "queued"]);
    // A resend by hand while still offline only keeps it queued.
    await layer.chat.retry(KEY, "c1");
    expect(fake.of("chat_send")).toHaveLength(0);
    fake.send({ t: "state", state: { phase: "connecting", hub: "devbox:4710", attempt: 1 } });
    fake.send(live());
    fake.send(snapshot(9));
    await vi.waitFor(() => expect(fake.of("chat_send")).toHaveLength(1));
    expect(fake.of("chat_send")[0]?.input).toMatchObject({ clientRequestId: "c1", text: "hold the release" });
    const mine = msg(3, { author: "human", text: "hold the release", clientRequestId: "c1" });
    fake.of("chat_send")[0]?.answer({ ok: true, output: { message: mine } });
    await vi.waitFor(() => expect(items(layer)?.some(([id]) => id === "c1")).toBe(false));
    // A later snapshot has nothing left to send.
    fake.send(snapshot(10));
    await Promise.resolve();
    expect(fake.of("chat_send")).toHaveLength(1);
  });

  it("a call that finds no hub queues the message, and the next snapshot sends it even with no drop seen", async () => {
    const { fake, layer } = await connected();
    const out = layer.chat.send(KEY, { text: "hello" }, "c1");
    fake.of("chat_send")[0]?.answer(err("offline"));
    expect(await out).toBe("pending");
    expect(items(layer)?.at(-1)).toEqual(["c1", "queued"]);
    fake.send(snapshot(9));
    await vi.waitFor(() => expect(fake.of("chat_send")).toHaveLength(2));
    expect(fake.of("chat_send")[1]?.input["clientRequestId"]).toBe("c1");
  });

  it("a message whose file still uploads shows as sending at once, and goes with all its files once they are up", async () => {
    const { fake, layer } = await connected();
    const up = { attachmentId: "F1", name: "a.png", mime: "image/png", bytes: 1 } as const;
    const later = { attachmentId: "F2", name: "shot.png", mime: "image/png", bytes: 113_051 } as const;
    layer.chat.hold(KEY, { text: "look", attachments: [up] }, "c1");
    expect(items(layer)?.at(-1)).toEqual(["c1", "pending"]);
    expect(fake.of("chat_send")).toHaveLength(0);
    // A snapshot meanwhile (a reconnect) sends nothing: its files aren't up yet.
    fake.send(snapshot(9));
    await Promise.resolve();
    expect(fake.of("chat_send")).toHaveLength(0);
    const sent = layer.chat.release(KEY, "c1", [up, later]);
    expect(fake.of("chat_send")[0]?.input).toMatchObject({ clientRequestId: "c1", text: "look", attachments: ["F1", "F2"] });
    fake.of("chat_send")[0]?.answer({ ok: true, output: { message: msg(3, { author: "human", text: "look", clientRequestId: "c1" }) } });
    expect(await sent).toBe("sent");
    expect(items(layer)?.some(([id]) => id === "c1")).toBe(false);
  });

  it("a held message taken back before its files are up never goes", async () => {
    const { fake, layer } = await connected();
    layer.chat.hold(KEY, { text: "look" }, "c1");
    layer.chat.discard(KEY, "c1");
    expect(await layer.chat.release(KEY, "c1", [])).toBeUndefined();
    expect(fake.of("chat_send")).toHaveLength(0);
    expect(items(layer)?.some(([id]) => id === "c1")).toBe(false);
  });

  it("a refusal fails and keeps its row until discarded", async () => {
    const { fake, layer } = await connected();
    const refused = layer.chat.send(KEY, { text: "x".repeat(10) }, "c2");
    fake.of("chat_send")[0]?.answer(err("invalid"));
    expect(await refused).toBe("failed");
    expect(items(layer)?.at(-1)).toEqual(["c2", "failed"]);
    layer.chat.discard(KEY, "c2");
    expect(items(layer)?.some(([id]) => id === "c2")).toBe(false);
  });

  it("trims deeply paged history when switching away to another bot while keeping the latest page instant on return", async () => {
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub, Date.now);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    layer.chat.open(KEY);
    await Promise.resolve();
    const total = CHAT_PAGE * 2 + 20;
    const all = Array.from({ length: total }, (_, i) => msg(i + 1));
    fake.of("chat_history")[0]?.answer(page(all, { moreBefore: false }));
    await vi.waitFor(() => expect(layer.store.getState().chats[KEY]?.messages).toHaveLength(total));

    // Switching to another bot trims the off-screen chat back to its latest CHAT_PAGE messages with hasOlder: true.
    layer.chat.open("devbox/other");
    const trimmed = layer.store.getState().chats[KEY];
    expect(trimmed?.messages).toHaveLength(CHAT_PAGE);
    expect(trimmed?.messages[0]?.seq).toBe(total - CHAT_PAGE + 1);
    expect(trimmed?.messages.at(-1)?.seq).toBe(total);
    expect(trimmed?.hasOlder).toBe(true);
  });
});

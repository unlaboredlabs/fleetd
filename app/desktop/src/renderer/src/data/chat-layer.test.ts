import { afterEach, describe, expect, it, vi } from "vitest";
import type { HubError, HubFrame } from "../../../shared/hub";
import type { ChatMessage } from "./chat-contract";
import { live, snapshot } from "./fixtures.test-util";
import { createDataLayer, type Batch, type HubApi } from "./queries";
import { toSidebar } from "../../screens/shell/model";
import { selectChat, selectShownProjects } from "./selectors";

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

/** The chat's row in the list of bots, and its line. */
const row = (layer: Awaited<ReturnType<typeof connected>>["layer"]) => toSidebar(selectShownProjects(layer.store.getState()), { requests: [] })?.find((p) => p.key === KEY);
const line = (layer: Awaited<ReturnType<typeof connected>>["layer"]) => row(layer)?.say.text;

afterEach(() => vi.useRealTimers());

describe("chat history", () => {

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

  it("reads a waiting card again when its answer is too big for the event, so nothing waits any more", async () => {
    const proposal = (state: string): Partial<ChatMessage> => ({
      author: "system",
      item: { requestId: "Q61", kind: "command_approval", state } as unknown as NonNullable<ChatMessage["item"]>,
    });
    const { fake, layer } = await connected(undefined, [msg(1), msg(2, proposal("open"))]);
    const shown = () => layer.store.getState().chats[KEY]?.messages.at(-1)?.item?.state;
    expect(shown()).toBe("open");
    fake.send(messageEvent(2, msg(2, proposal("denied")), false));
    await vi.waitFor(() => expect(fake.of("chat_history")).toHaveLength(2));
    expect(fake.of("chat_history")[1]?.input).toMatchObject({ after: 1, limit: 1 });
    fake.of("chat_history")[1]?.answer(page([msg(2, { ...proposal("denied"), updatedAt: "2026-10-19T10:01:00.000Z" })]));
    await vi.waitFor(() => expect(shown()).toBe("denied"));
    expect(layer.store.getState().chats[KEY]?.missing).toEqual([]);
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
    expect(fake.of("chat_send").map((c) => c.input["again"])).toEqual([undefined, true, true]);
  });

  it("says a message goes again only when an earlier call may have reached the hub", async () => {
    const { fake, layer } = await connected();
    const cutOff = layer.chat.send(KEY, { text: "cut off" }, "c1");
    fake.of("chat_send")[0]?.answer(err("disconnected"));
    expect(await cutOff).toBe("pending");
    fake.send({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } });
    await layer.chat.send(KEY, { text: "never went" }, "c2");
    fake.send(live());
    fake.send(snapshot(9));
    const went = () => fake.of("chat_send").map((c) => [c.input["clientRequestId"], c.input["again"]]);
    await vi.waitFor(() => expect(went()).toHaveLength(2));
    fake.of("chat_send")[1]?.answer({ ok: true, output: { message: msg(3, { author: "human", text: "cut off", clientRequestId: "c1" }) } });
    await vi.waitFor(() => expect(went()).toEqual([["c1", undefined], ["c1", true], ["c2", undefined]]));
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
    expect(fake.of("chat_send")[1]?.input).toMatchObject({ clientRequestId: "c1" });
    expect(fake.of("chat_send")[1]?.input).not.toHaveProperty("again");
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
    // The list says so too, beside a chat that isn't on screen.
    fake.send(chatEvent(9, "chat.waiting", { projectRef: ref, needsYou: false, leadWorking: false, lastSeq: 2 }));
    expect(line(layer)).toBe("Not sent");
    layer.chat.discard(KEY, "c2");
    expect(items(layer)?.some(([id]) => id === "c2")).toBe(false);
    expect(line(layer)).not.toBe("Not sent");
  });

  it("a change that waits for a person to merge it marks the bot in the list, until it is merged; a question comes first", async () => {
    const { fake, layer } = await connected();
    const state = (seq: number, patch: object) => fake.send(chatEvent(seq, "chat.waiting", { projectRef: ref, needsYou: false, leadWorking: false, lastSeq: 2, ...patch }));
    state(9, { toMerge: 1 });
    expect(row(layer)?.want?.kind).toBe("merge");
    expect(line(layer)).toBe("A change to merge");
    state(10, { toMerge: 2 });
    expect(line(layer)).toBe("2 changes to merge");
    state(11, { toMerge: 2, needsYou: true });
    expect(row(layer)?.want?.kind).toBe("reply");
    state(12, {});
    expect(row(layer)?.want).toBeUndefined();
  });

  it("a blocked bot's dot is lit only for who can put it right; a usage limit, and a member's row, say it in grey", async () => {
    const { fake, layer } = await connected();
    fake.send(chatEvent(9, "chat.waiting", { projectRef: ref, needsYou: false, leadWorking: false, lastSeq: 2 }));
    const shown = (fix: string | undefined, admin: boolean) => {
      const p = toSidebar(selectShownProjects(layer.store.getState()), { requests: [], admin, blocked: new Map([[KEY, { why: "devbox is offline", fix }]]) })?.find((x) => x.key === KEY);
      return [p?.want?.kind, p?.say];
    };
    const say = { lead: "Blocked:", text: "devbox is offline" };
    expect(shown("open_machine", true)).toEqual(["blocked", { ...say, tone: "want" }]);
    expect(shown("open_machine", false)).toEqual([undefined, say]);
    expect(shown("resume", true)).toEqual([undefined, say]);
  });

  it("a bot stopped until a person acts says why in its row, over all else; its dot is lit only for those who can end it", async () => {
    const { fake, layer } = await connected();
    const stop = { why: "credit", provider: "claude", line: "Claude key is out of credit" };
    const state = (seq: number, patch: object) => fake.send(chatEvent(seq, "chat.waiting", { projectRef: ref, needsYou: false, leadWorking: false, lastSeq: 2, ...patch }));
    const waitEndedNotice = { label: "The Claude key is out of credit.", tone: "danger", at: "2026-10-19T10:00:00.000Z", stop };
    state(9, { needsYou: true, toMerge: 1, waitEndedNotice });
    expect(row(layer)?.want?.kind).toBe("stopped");
    expect(row(layer)?.say).toMatchObject({ lead: "Stopped:", text: stop.line });
    // A member can't fix the workspace's key: they read it, with no dot.
    state(10, { waitEndedNotice });
    expect(row(layer)?.want).toBeUndefined();
    expect(row(layer)?.say).toMatchObject({ lead: "Stopped:", text: stop.line });
    // Over: the row clears by itself. Another notice (the model declined a turn) stops nothing.
    state(11, { waitEndedNotice: { ...waitEndedNotice, stop: undefined } });
    expect(row(layer)?.want).toBeUndefined();
    expect(row(layer)?.say.lead).toBeUndefined();
  });

  const notNow: Answer = { ok: false, error: { code: "failed", message: "This workspace made 1200 requests this minute, its limit.", reason: "not_now" } };
  const sentIds = (fake: ReturnType<typeof fakeHub>) => fake.of("chat_send").map((c) => c.input["clientRequestId"]);

  it("a message refused for the moment is held and goes by itself, once and in order", async () => {
    vi.useFakeTimers();
    const { fake, layer } = await connected();
    const first = layer.chat.send(KEY, { text: "hello" }, "c1");
    fake.of("chat_send")[0]?.answer(notNow);
    expect(await first).toBe("pending");
    expect(items(layer)?.at(-1)).toEqual(["c1", "pending"]);
    // Written meanwhile: behind the one that waits, never ahead of it.
    expect(await layer.chat.send(KEY, { text: "and this" }, "c2")).toBe("pending");
    expect(items(layer)?.slice(-2)).toEqual([["c1", "pending"], ["c2", "pending"]]);
    expect(sentIds(fake)).toEqual(["c1"]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sentIds(fake)).toEqual(["c1", "c1"]);
    // One written while it goes again waits for it too.
    void layer.chat.send(KEY, { text: "last" }, "c3");
    fake.of("chat_send")[1]?.answer({ ok: true, output: { message: msg(3, { author: "human", text: "hello", clientRequestId: "key_1:c1" }) } });
    await vi.advanceTimersByTimeAsync(0);
    expect(sentIds(fake)).toEqual(["c1", "c1", "c2"]);
    fake.of("chat_send")[2]?.answer({ ok: true, output: { message: msg(4, { author: "human", text: "and this", clientRequestId: "key_1:c2" }) } });
    await vi.advanceTimersByTimeAsync(0);
    fake.of("chat_send")[3]?.answer({ ok: true, output: { message: msg(5, { author: "human", text: "last", clientRequestId: "key_1:c3" }) } });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sentIds(fake)).toEqual(["c1", "c1", "c2", "c3"]);
    expect(items(layer)?.slice(-3)).toEqual([["m3", "sent"], ["m4", "sent"], ["m5", "sent"]]);
  });

  /** The calls that have their answer, or never get one. */
  const seen = new Set<unknown>();
  /**
   * The hub at its worst: it runs a connection's calls side by side, so of those out at once the last is stored first.
   * One message per id, and `refuse` it won't take. What it stored, in its order.
   */
  const storeAll = async (fake: ReturnType<typeof fakeHub>, stored: string[] = [], refuse?: string) => {
    for (let c = fake.of("chat_send").findLast((x) => !seen.has(x)); c !== undefined; c = fake.of("chat_send").findLast((x) => !seen.has(x))) {
      seen.add(c);
      const text = String(c.input["text"]);
      if (text === refuse) c.answer(err("invalid"));
      else {
        if (!stored.includes(text)) stored.push(text);
        const seq = 3 + stored.indexOf(text);
        c.answer({ ok: true, output: { message: msg(seq, { author: "human", text, clientRequestId: `key_1:${String(c.input["clientRequestId"])}` }) } });
      }
      await vi.advanceTimersByTimeAsync(0);
    }
    return stored;
  };
  const drop = (fake: ReturnType<typeof fakeHub>) => fake.send({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } });
  const texts = (layer: Awaited<ReturnType<typeof connected>>["layer"]) => selectChat(KEY)(layer.store.getState())?.items.map((i) => i.text);

  it("messages written while the link is away arrive as typed, one more on its return last, and a refused one holds up none", async () => {
    vi.useFakeTimers();
    const { fake, layer } = await connected();
    const say = (text: string) => void layer.chat.send(KEY, { text }, text);
    drop(fake);
    for (const text of ["one", "two", "three", "deleted", "four"]) say(text);
    layer.chat.discard(KEY, "deleted");
    await vi.advanceTimersByTimeAsync(0);
    expect(items(layer)?.slice(-4).map(([, state]) => state)).toEqual(["queued", "queued", "queued", "queued"]);
    // Sent with the link up and its snapshot not here yet, and just after it.
    fake.send(live());
    say("as it returns");
    fake.send(snapshot(9));
    say("after");
    // Another chat waits for none of it.
    void layer.chat.send("devbox/other", { text: "elsewhere" }, "x1");
    expect(fake.of("chat_send").map((c) => c.input["text"])).toEqual(["one", "elsewhere"]);
    seen.add(fake.of("chat_send")[1]);
    expect(texts(layer)?.slice(-6)).toEqual(["one", "two", "three", "four", "as it returns", "after"]);
    expect(await storeAll(fake, [], "two")).toEqual(["one", "three", "four", "as it returns", "after"]);
    expect(items(layer)?.at(-1)).toEqual(["two", "failed"]);
  });

  it("an answer lost in a break: the message goes again under its id, before those written since, also when the link drops again", async () => {
    vi.useFakeTimers();
    const { fake, layer } = await connected();
    void layer.chat.send(KEY, { text: "one" }, "c1");
    void layer.chat.send(KEY, { text: "two" }, "c2");
    // The hub took the first, and the link went with its answer.
    seen.add(fake.of("chat_send")[0]);
    drop(fake);
    fake.of("chat_send")[0]?.answer(err("disconnected"));
    await vi.advanceTimersByTimeAsync(0);
    void layer.chat.send(KEY, { text: "three" }, "c3");
    await vi.advanceTimersByTimeAsync(0);
    fake.send(live());
    fake.send(snapshot(9));
    drop(fake);
    fake.of("chat_send").at(-1)?.answer(err("disconnected"));
    seen.add(fake.of("chat_send").at(-1));
    await vi.advanceTimersByTimeAsync(0);
    expect(items(layer)?.slice(-3)).toEqual([["c1", "reconnecting"], ["c2", "queued"], ["c3", "queued"]]);
    fake.send(live());
    fake.send(snapshot(10));
    expect(await storeAll(fake, ["one"])).toEqual(["one", "two", "three"]);
    expect(sentIds(fake)).toEqual(["c1", "c1", "c1", "c2", "c3"]);
    expect(items(layer)?.slice(-3)).toEqual([["m3", "sent"], ["m4", "sent"], ["m5", "sent"]]);
  });

  it("a message still refused when its tries are used up says it wasn't sent, and Resend sends it", async () => {
    vi.useFakeTimers();
    const { fake, layer } = await connected();
    void layer.chat.send(KEY, { text: "hello" }, "c1");
    for (let i = 0; i < 40 && items(layer)?.at(-1)?.[1] === "pending"; i++) {
      fake.of("chat_send").at(-1)?.answer(notNow);
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(items(layer)?.at(-1)).toEqual(["c1", "failed"]);
    const tries = fake.of("chat_send").length;
    // It held on past a whole minute, the time a limit counts by, and not for ever.
    expect(tries).toBeGreaterThan(5);
    expect(tries).toBeLessThan(15);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fake.of("chat_send")).toHaveLength(tries);
    void layer.chat.retry(KEY, "c1");
    expect(sentIds(fake).slice(tries)).toEqual(["c1"]);
    fake.of("chat_send").at(-1)?.answer(notNow);
    await vi.advanceTimersByTimeAsync(0);
    expect(items(layer)?.at(-1)).toEqual(["c1", "pending"]);
  });
});

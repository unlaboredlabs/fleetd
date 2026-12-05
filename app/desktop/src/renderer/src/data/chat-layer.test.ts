import { afterEach, describe, expect, it, vi } from "vitest";
import type { HubError, HubFrame } from "../../../shared/hub";
import type { ChatMessage } from "./chat-contract";
import { live, snapshot } from "./fixtures.test-util";
import { CHAT_PAGE } from "./chat";
import { createDataLayer, type Batch, type HubApi } from "./queries";
import { selectCanStop, selectChat, selectLeadAtWork, selectLeadHeld, selectLeadWorking, selectNeedsYou } from "./selectors";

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

const connected = async (batch?: Batch) => {
  const fake = fakeHub();
  const layer = createDataLayer(fake.hub, Date.now, undefined, batch);
  layer.start();
  fake.send(live());
  fake.send(snapshot(1));
  layer.chat.open(KEY);
  await Promise.resolve();
  fake.of("chat_history")[0]?.answer(page([msg(1), msg(2)], { moreBefore: true, needsYou: true }));
  await vi.waitFor(() => expect(selectChat(KEY)(layer.store.getState())).toBeDefined());
  return { fake, layer };
};

const items = (layer: Awaited<ReturnType<typeof connected>>["layer"]) =>
  selectChat(KEY)(layer.store.getState())?.items.map((i) => [i.id, i.state]);

afterEach(() => vi.useRealTimers());

describe("chat history", () => {
  it("opens once per connection, pages older, and takes needs-you from the hub", async () => {
    const { fake, layer } = await connected();
    expect(selectNeedsYou(KEY)(layer.store.getState())).toBe(true);
    layer.chat.open(KEY);
    expect(fake.of("chat_history")).toHaveLength(1);
    layer.chat.loadOlder(KEY);
    layer.chat.loadOlder(KEY);
    expect(fake.of("chat_history").map((c) => c.input["before"])).toEqual([undefined, 1]);
    fake.of("chat_history")[1]?.answer(page([msg(0)]));
    await vi.waitFor(() => expect(selectChat(KEY)(layer.store.getState())?.hasOlder).toBe(false));
    expect(items(layer)).toEqual([
      ["m0", "sent"],
      ["m1", "sent"],
      ["m2", "sent"],
    ]);
  });

  it("a chat read ahead keeps the newer seq of a reply that landed while its page was out: the sidebar's unread mark stays", async () => {
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    const frame = snapshot(1);
    if (frame.t !== "snapshot") throw new Error("not a snapshot");
    fake.send({ ...frame, snapshot: { ...frame.snapshot, chats: [{ projectRef: ref, needsYou: false, leadWorking: false, lastSeq: 2 }] } });
    layer.chat.prefetch(KEY);
    await Promise.resolve();
    expect(fake.of("chat_history")).toHaveLength(1);
    // The hub read the page just before the reply; its event overtook the answer.
    fake.send(messageEvent(2, msg(3), false));
    expect(layer.store.getState().chatStates[KEY]?.lastSeq).toBe(3);
    fake.of("chat_history")[0]?.answer(page([msg(1), msg(2)]));
    await vi.waitFor(() => expect(selectChat(KEY)(layer.store.getState())?.items).toHaveLength(2));
    expect(layer.store.getState().chatStates[KEY]?.lastSeq).toBe(3);
  });

  it("a drop keeps the chat on screen, marked offline; the reconnect reads it again and drops the old connection's late answer", async () => {
    const { fake, layer } = await connected();
    layer.chat.loadOlder(KEY);
    fake.send({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } });
    const offline = selectChat(KEY)(layer.store.getState());
    expect(offline).toMatchObject({ held: true, asOf: expect.any(Number) as unknown });
    expect(items(layer)).toEqual([["m1", "sent"], ["m2", "sent"]]);
    fake.send(live());
    fake.send(snapshot(5));
    // Connected again, not yet read back: the same messages, no longer offline but still marked as of the drop,
    // never a blank chat.
    expect(selectChat(KEY)(layer.store.getState())).toMatchObject({ held: true, offline: false, asOf: expect.any(Number) as unknown });
    expect(items(layer)).toEqual([["m1", "sent"], ["m2", "sent"]]);
    fake.of("chat_history")[1]?.answer(page([msg(0)]));
    await Promise.resolve();
    expect(fake.of("chat_history")).toHaveLength(3);
    fake.of("chat_history")[2]?.answer(page([msg(2), msg(3)]));
    // The page replaces what was held; it doesn't join up with it.
    await vi.waitFor(() => expect(items(layer)).toEqual([["m2", "sent"], ["m3", "sent"]]));
    expect(selectChat(KEY)(layer.store.getState())?.held).toBe(false);
  });

  it("a resumed reconnect keeps the chat as read: the missed message comes as its event, and a queued one goes", async () => {
    const { fake, layer } = await connected();
    fake.send({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } });
    expect(await layer.chat.send(KEY, { text: "hold the release" }, "c1")).toBe("pending");
    fake.send(live());
    fake.send({ ...(snapshot(5) as Extract<HubFrame, { t: "snapshot" }>), resumed: true });
    fake.send(messageEvent(2, msg(3)));
    await vi.waitFor(() => expect(fake.of("chat_send")).toHaveLength(1));
    // Not read again: what it held plus the replayed message, current, not marked as last known.
    expect(fake.of("chat_history")).toHaveLength(1);
    expect(items(layer)).toEqual([["m1", "sent"], ["m2", "sent"], ["m3", "sent"], ["c1", "pending"]]);
    expect(selectChat(KEY)(layer.store.getState())).toMatchObject({ held: false, offline: false });
  });

  it("after a reconnect, a failed read keeps the chat marked as last known, with the error; Retry catches it up", async () => {
    const { fake, layer } = await connected();
    fake.send({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } });
    fake.send(live());
    fake.send(snapshot(5));
    await Promise.resolve();
    fake.of("chat_history")[1]?.answer(err("timeout"));
    await vi.waitFor(() => expect(selectChat(KEY)(layer.store.getState())?.error?.code).toBe("timeout"));
    // Never shown as current: held, marked as of the drop, with the error to retry from.
    expect(selectChat(KEY)(layer.store.getState())).toMatchObject({ held: true, offline: false, asOf: expect.any(Number) as unknown });
    // The lead goes on meanwhile; the held chat can't place it, so the next read brings it.
    fake.send(messageEvent(6, msg(3)));
    expect(items(layer)).toEqual([["m1", "sent"], ["m2", "sent"]]);
    layer.chat.open(KEY);
    expect(fake.of("chat_history")).toHaveLength(3);
    // Retrying: the last failure doesn't stand while the read is out.
    expect(selectChat(KEY)(layer.store.getState())?.error).toBeUndefined();
    fake.of("chat_history")[2]?.answer(page([msg(1), msg(2), msg(3)]));
    await vi.waitFor(() => expect(selectChat(KEY)(layer.store.getState())?.held).toBe(false));
    expect(items(layer)).toEqual([["m1", "sent"], ["m2", "sent"], ["m3", "sent"]]);
    expect(selectChat(KEY)(layer.store.getState())?.asOf).toBeUndefined();
    // Read: new lines join it as they come.
    fake.send(messageEvent(7, msg(4)));
    expect(items(layer)?.at(-1)).toEqual(["m4", "sent"]);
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

  it("a resync while the latest page is loading reads it again, and the chat doesn't stay on its skeleton", async () => {
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    layer.chat.open(KEY);
    await Promise.resolve();
    // A resync snapshot arrives with the first read still out.
    fake.send(snapshot(2));
    await Promise.resolve();
    expect(fake.of("chat_history")).toHaveLength(2);
    fake.of("chat_history")[0]?.answer(page([msg(1)]));
    fake.of("chat_history")[1]?.answer(page([msg(1), msg(2)]));
    await vi.waitFor(() => expect(items(layer)).toEqual([["m1", "sent"], ["m2", "sent"]]));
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

  it("after a reconnect a streaming reply is read again and goes on from the hub's text", async () => {
    const { fake, layer } = await connected();
    fake.send(messageEvent(2, msg(3, { state: "streaming", text: "" })));
    fake.send(delta("m3", 0, "Reading the"));
    fake.send({ t: "state", state: { phase: "retrying", hub: "devbox:4790", reason: "closed", retryAt: 1 } });
    // Words streamed while the link was down are in the hub's copy, not in any delta the app will see.
    fake.send(live());
    fake.send(snapshot(5));
    await Promise.resolve();
    fake.of("chat_history")[1]?.answer(page([msg(2), msg(3, { state: "streaming", text: "Reading the proposal", updatedAt: "2026-10-19T10:01:00.000Z" })]));
    await vi.waitFor(() => expect(selectChat(KEY)(layer.store.getState())?.items.at(-1)).toMatchObject({ text: "Reading the proposal" }));
    fake.send(delta("m3", 20, " and the code."));
    expect(selectChat(KEY)(layer.store.getState())?.items.at(-1)).toMatchObject({ text: "Reading the proposal and the code.", state: "streaming" });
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

  it("a gap whose read fails reads again at the next gap", async () => {
    const { fake, layer } = await connected();
    fake.send(messageEvent(2, msg(3, { state: "streaming", text: "" })));
    fake.send(delta("m3", 9, "lost"));
    await Promise.resolve();
    fake.of("chat_history")[1]?.answer(err("timeout"));
    await vi.waitFor(() => expect(layer.store.getState().chats[KEY]?.gap).toBe(false));
    fake.send(delta("m3", 20, "lost again"));
    await Promise.resolve();
    expect(fake.of("chat_history")).toHaveLength(3);
  });

  it("a message too big for its event is read by seq", async () => {
    const { fake, layer } = await connected();
    fake.send(messageEvent(2, msg(3, { text: "x".repeat(3000) }), false));
    await Promise.resolve();
    expect(fake.of("chat_history")[1]?.input).toMatchObject({ after: 2, limit: 1 });
    fake.of("chat_history")[1]?.answer(page([msg(3, { text: "x".repeat(3000) })]));
    await vi.waitFor(() => expect(items(layer)?.at(-1)).toEqual(["m3", "sent"]));
  });

  it("the lead's waiting and working state comes from chat.waiting", async () => {
    const { fake, layer } = await connected();
    fake.send(chatEvent(2, "chat.waiting", { projectRef: ref, needsYou: false, leadWorking: true, lastSeq: 2 }));
    expect(selectNeedsYou(KEY)(layer.store.getState())).toBe(false);
    expect(selectLeadWorking(KEY)(layer.store.getState())).toBe(true);
  });

  it("the lead at work, which Stop and the island both read: live, then held through a drop, gone once it is idle", async () => {
    const { fake, layer } = await connected();
    const atWork = () => selectLeadAtWork(KEY)(layer.store.getState());
    expect(atWork()).toBeUndefined();
    // A turn the person's message started, with nothing from the lead yet: no lane, no activity, only chat.waiting.
    fake.send(chatEvent(2, "chat.waiting", { projectRef: ref, needsYou: false, leadWorking: true, lastSeq: 2 }));
    expect(atWork()).toBe("live");
    fake.send({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } });
    expect(atWork()).toBe("held");
  });

  // The second quality sweep: a turn parked at Claude's usage limit, or a start held by the team's billing, said "It
  // reads this at its next step" under the composer, as if a step were running.
  it("the lead held: its turn parked at a usage limit, or its start held; not while it works a step", async () => {
    const { fake, layer } = await connected();
    const held = () => selectLeadHeld(KEY)(layer.store.getState());
    const at = "2026-10-19T10:00:01.000Z";
    const laneFrame = (status: string, activity?: Record<string, unknown>): HubFrame =>
      ({ t: "live", frame: { at, full: false, lanes: [{ laneId: "lead:devbox/storefront", status, ...(activity === undefined ? {} : { activity: { activity, since: at } }) }] } }) as HubFrame;
    fake.send(laneFrame("working", { kind: "thinking" }));
    expect(held()).toBe(false);
    fake.send(laneFrame("parked", { kind: "retrying", attempt: 1, of: 1, reason: "usage_limit" }));
    expect(held()).toBe(true);
    fake.send(laneFrame("starting", { kind: "starting", text: "Starting its computer", failed: { reason: "This team has no credits left." } }));
    expect(held()).toBe(true);
    fake.send(laneFrame("starting", { kind: "starting", text: "Starting its computer" }));
    expect(held()).toBe(false);
  });

  it("the lead at work ends with its turn", async () => {
    const { fake, layer } = await connected();
    fake.send(chatEvent(2, "chat.waiting", { projectRef: ref, needsYou: false, leadWorking: true, lastSeq: 2 }));
    fake.send(chatEvent(3, "chat.waiting", { projectRef: ref, needsYou: false, leadWorking: false, lastSeq: 2 }));
    expect(selectLeadAtWork(KEY)(layer.store.getState())).toBeUndefined();
  });
});

describe("sending", () => {
  it("shows at once, settles on the echo event first, and the late answer adds nothing", async () => {
    const { fake, layer } = await connected();
    const out = layer.chat.send(KEY, { text: "1 go, 2 rec" }, "c1");
    expect(items(layer)?.at(-1)).toEqual(["c1", "pending"]);
    expect(fake.of("chat_send")[0]?.input).toMatchObject({ clientRequestId: "c1", text: "1 go, 2 rec", projectRef: ref });
    const mine = msg(3, { author: "human", text: "1 go, 2 rec", clientRequestId: "c1" });
    fake.send(messageEvent(2, mine));
    expect(items(layer)?.at(-1)).toEqual(["m3", "sent"]);
    fake.of("chat_send")[0]?.answer({ ok: true, output: { message: mine, leadWaiting: "The lead is starting; it reads this first." } });
    expect(await out).toBe("sent");
    expect(items(layer)?.filter(([id]) => id === "m3" || id === "c1")).toEqual([["m3", "sent"]]);
    expect(selectChat(KEY)(layer.store.getState())?.items.at(-1)?.leadWaiting).toBe("The lead is starting; it reads this first.");
  });

  it("takes the hub's delivered copy over the queued echo before it, whichever brings it", async () => {
    const { fake, layer } = await connected();
    const out = layer.chat.send(KEY, { text: "1yes" }, "c1");
    // Stored held and announced as queued, then given to the lead in the same millisecond: the hub stamps that copy after.
    const queued = msg(3, { author: "human", text: "1yes", clientRequestId: "c1", delivery: "queued" });
    const delivered = { ...queued, delivery: "turn" as const, updatedAt: "2026-10-19T10:00:00.001Z" };
    fake.send(messageEvent(2, queued));
    fake.of("chat_send")[0]?.answer({ ok: true, output: { message: delivered } });
    expect(await out).toBe("sent");
    const last = () => selectChat(KEY)(layer.store.getState())?.items.at(-1);
    expect(last()).toMatchObject({ id: "m3", state: "sent", delivery: "turn" });
    // Its event after the answer, and a late queued copy, change nothing.
    fake.send(messageEvent(3, delivered));
    fake.send(messageEvent(4, queued));
    expect(last()).toMatchObject({ id: "m3", delivery: "turn" });
  });

  it("drops why the lead didn't have a message once the lead writes after it", async () => {
    const { fake, layer } = await connected();
    const out = layer.chat.send(KEY, { text: "node is down" }, "c1");
    const mine = msg(3, { author: "human", text: "node is down", clientRequestId: "c1", delivery: "queued" });
    fake.of("chat_send")[0]?.answer({ ok: true, output: { message: mine, leadWaiting: "devbox is offline: its node isn't connected." } });
    expect(await out).toBe("sent");
    const waiting = () => selectChat(KEY)(layer.store.getState())?.items.find((i) => i.id === "m3")?.leadWaiting;
    expect(waiting()).toBe("devbox is offline: its node isn't connected.");
    // devbox is back: the offline queue gave it to the lead, whose reply says it has it (the hub's copy still says queued).
    fake.send(messageEvent(4, msg(4, { text: "On it." })));
    expect(waiting()).toBeUndefined();
  });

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

  it("⌘Enter's now goes with every try of its message, which then stays in the chat like any other", async () => {
    const { fake, layer } = await connected();
    const out = layer.chat.send(KEY, { text: "ship the card first", now: true }, "c1");
    fake.of("chat_send")[0]?.answer(err("timeout"));
    await vi.waitFor(() => expect(fake.of("chat_send")).toHaveLength(2));
    expect(fake.of("chat_send").map((c) => c.input["now"])).toEqual([true, true]);
    const mine = msg(3, { author: "human", text: "ship the card first", clientRequestId: "c1", delivery: "now" });
    fake.of("chat_send")[1]?.answer({ ok: true, output: { message: mine } });
    expect(await out).toBe("sent");
    expect(selectChat(KEY)(layer.store.getState())?.items.at(-1)).toMatchObject({ id: "m3", state: "sent", delivery: "now" });
    void layer.chat.send(KEY, { text: "and the docs" }, "c2");
    expect(fake.of("chat_send")[2]?.input).not.toHaveProperty("now");
  });

  it("a reply names the bubble it answers on every try", async () => {
    const { fake, layer } = await connected();
    const replyTo = { messageId: "m2", part: 1 };
    void layer.chat.send(KEY, { text: "> Plan A\n\nthis one", replyTo }, "c1");
    fake.of("chat_send")[0]?.answer(err("timeout"));
    await vi.waitFor(() => expect(fake.of("chat_send")).toHaveLength(2));
    expect(fake.of("chat_send").map((c) => c.input["replyTo"])).toEqual([replyTo, replyTo]);
    void layer.chat.send(KEY, { text: "and the docs" }, "c2");
    expect(fake.of("chat_send")[2]?.input).not.toHaveProperty("replyTo");
  });

  it("a cut-off waits as reconnecting; a snapshot while the link stayed up resends nothing", async () => {
    const { fake, layer } = await connected();
    const out = layer.chat.send(KEY, { text: "nvm" }, "c1");
    fake.of("chat_send")[0]?.answer(err("disconnected"));
    expect(await out).toBe("pending");
    expect(items(layer)?.at(-1)).toEqual(["c1", "reconnecting"]);
    fake.send(snapshot(9));
    await Promise.resolve();
    expect(fake.of("chat_send")).toHaveLength(1);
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

  it("while the hub restarts, the chat stays as it was and a message typed meanwhile goes once it's back", async () => {
    const { fake, layer } = await connected();
    fake.send({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "restarting", retryAt: Date.now() + 250, restarting: Date.now() } });
    // Held, not offline: no skeleton and no "as of" mark, but nothing goes on a link that isn't there.
    expect(selectChat(KEY)(layer.store.getState())).toMatchObject({ held: false, offline: false });
    expect(await layer.chat.send(KEY, { text: "hold the release" }, "c1")).toBe("pending");
    expect(fake.of("chat_send")).toHaveLength(0);
    expect(items(layer)?.at(-1)).toEqual(["c1", "queued"]);
    fake.send(live());
    fake.send(snapshot(9, true));
    await vi.waitFor(() => expect(fake.of("chat_send")).toHaveLength(1));
    expect(fake.of("chat_send")[0]?.input).toMatchObject({ clientRequestId: "c1", text: "hold the release" });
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
});

describe("stopping the lead", () => {
  it("asks once per connection whether the hub can, with an input that runs nothing", async () => {
    const { fake, layer } = await connected();
    layer.chat.probeStop();
    layer.chat.probeStop();
    expect(fake.of("chat_stop").map((c) => c.input)).toEqual([{}]);
    fake.of("chat_stop")[0]?.answer(err("invalid"));
    await vi.waitFor(() => expect(selectCanStop(layer.store.getState())).toBe(true));
    layer.chat.probeStop();
    expect(fake.of("chat_stop")).toHaveLength(1);
    // A new connection may be a different hub: it asks again.
    fake.send(snapshot(9));
    expect(selectCanStop(layer.store.getState())).toBe(false);
    layer.chat.probeStop();
    expect(fake.of("chat_stop")).toHaveLength(2);
  });

  it("has no Stop on a hub without the tool, or for a key that may not stop leads", async () => {
    for (const code of ["not_found", "forbidden"]) {
      const { fake, layer } = await connected();
      layer.chat.probeStop();
      fake.of("chat_stop")[0]?.answer(err(code));
      await vi.waitFor(() => expect(layer.store.getState().chatStop).toBe(false));
    }
  });

  it("a dropped link leaves it unknown until the next connection", async () => {
    const { fake, layer } = await connected();
    layer.chat.probeStop();
    fake.of("chat_stop")[0]?.answer(err("disconnected"));
    await Promise.resolve();
    await Promise.resolve();
    expect(layer.store.getState().chatStop).toBeUndefined();
    layer.chat.probeStop();
    expect(fake.of("chat_stop")).toHaveLength(1);
  });

  it("stops the lead's turn, and its line shows once though the event carries it too", async () => {
    const { fake, layer } = await connected();
    const out = layer.chat.stop(KEY);
    const call = fake.of("chat_stop")[0];
    expect(call?.input).toMatchObject({ projectRef: ref, clientRequestId: expect.any(String) as unknown });
    const line = msg(3, { author: "system", text: "Stopped the lead and 2 agents." });
    call?.answer({ ok: true, output: { stopped: true, message: line } });
    expect(await out).toEqual({ t: "stopped" });
    fake.send(messageEvent(2, line));
    expect(items(layer)).toEqual([["m1", "sent"], ["m2", "sent"], ["m3", "sent"]]);
  });

  it("says when the lead wasn't working, when the hub can't, and why it failed", async () => {
    const { fake, layer } = await connected();
    const idle = layer.chat.stop(KEY);
    fake.of("chat_stop")[0]?.answer({ ok: true, output: { stopped: false, message: msg(3, { author: "system", text: "The lead wasn't working; nothing to stop." }) } });
    expect(await idle).toEqual({ t: "idle" });
    const none = layer.chat.stop(KEY);
    fake.of("chat_stop")[1]?.answer(err("not_found"));
    expect(await none).toEqual({ t: "unsupported" });
    expect(layer.store.getState().chatStop).toBe(false);
    const failed = layer.chat.stop(KEY);
    fake.of("chat_stop")[2]?.answer(err("timeout"));
    expect(await failed).toEqual({ t: "failed", error: { code: "timeout", message: "timeout" } });
  });

  it("takes Stop away from a key the hub won't let stop the lead", async () => {
    const { fake, layer } = await connected();
    layer.chat.probeStop();
    fake.of("chat_stop")[0]?.answer(err("invalid"));
    await vi.waitFor(() => expect(selectCanStop(layer.store.getState())).toBe(true));
    const refused = layer.chat.stop(KEY);
    fake.of("chat_stop")[1]?.answer(err("forbidden"));
    expect(await refused).toMatchObject({ t: "failed" });
    expect(selectCanStop(layer.store.getState())).toBe(false);
  });
});

/** A batch that waits for `paint()`, as the app's waits for the next frame. */
const frames = () => {
  const waiting = new Set<() => void>();
  const batch: Batch = (flush) => {
    waiting.add(flush);
    return () => waiting.delete(flush);
  };
  const paint = () => {
    const due = [...waiting];
    waiting.clear();
    for (const flush of due) flush();
  };
  return { batch, paint, waiting: () => waiting.size };
};

/** Every store change, as what it shows: the chat's rows, the unread seq, the events kept, the phase. */
const changes = (layer: Awaited<ReturnType<typeof connected>>["layer"]) => {
  const seen: unknown[] = [];
  layer.store.subscribe(() => seen.push(look(layer)));
  return seen;
};
const look = (layer: Awaited<ReturnType<typeof connected>>["layer"]) => {
  const s = layer.store.getState();
  return {
    rows: selectChat(KEY)(s)?.items.map((i) => [i.id, i.state, i.text]),
    lastSeq: s.chatStates[KEY]?.lastSeq,
    needsYou: selectNeedsYou(KEY)(s),
    working: selectLeadWorking(KEY)(s),
    events: s.events.map((e) => e.seq),
    cursor: s.cursor,
    phase: s.hub.phase,
  };
};

describe("a burst of arrivals", () => {
  const burst: HubFrame[] = [
    chatEvent(2, "chat.waiting", { projectRef: ref, needsYou: false, leadWorking: true, lastSeq: 2 }),
    messageEvent(3, msg(3, { author: "human", text: "ship it" })),
    messageEvent(4, msg(4, { state: "streaming", text: "" })),
    delta("m4", 0, "Reading", 4),
    delta("m4", 0, "Reading", 4),
    delta("m4", 7, " the diff", 4),
    // The stream resumed past it: a repeat.
    messageEvent(3, msg(3, { author: "human", text: "ship it" })),
    messageEvent(5, msg(5, { text: "Merged." })),
  ];

  it("lands in one store change per frame, the same as one at a time: order, repeats, streamed text, unread and read state", async () => {
    const one = await connected();
    for (const f of burst) one.fake.send(f);

    const { batch, paint } = frames();
    const framed = await connected(batch);
    const before = look(framed.layer);
    const seen = changes(framed.layer);
    for (const f of burst) framed.fake.send(f);
    // Nothing shows before the frame.
    expect(seen).toEqual([]);
    expect(look(framed.layer)).toEqual(before);
    paint();
    expect(seen).toHaveLength(1);
    expect(look(framed.layer)).toEqual(look(one.layer));
    expect(look(framed.layer)).toMatchObject({
      rows: [
        ["m1", "sent", "message 1"],
        ["m2", "sent", "message 2"],
        ["m3", "sent", "ship it"],
        ["m4", "streaming", "Reading the diff"],
        ["m5", "sent", "Merged."],
      ],
      lastSeq: 5,
      needsYou: false,
      working: true,
      cursor: 5,
    });
  });

  it("a state frame goes at once, after the frames before it, and a reconnect still reads the chat again", async () => {
    const { batch, paint, waiting } = frames();
    const { fake, layer } = await connected(batch);
    const seen = changes(layer);
    fake.send(messageEvent(2, msg(3)));
    fake.send({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } });
    expect(seen).toMatchObject([{ phase: "live", cursor: 2 }, { phase: "retrying", cursor: 2 }]);
    expect(waiting()).toBe(0);
    paint();
    expect(seen).toHaveLength(2);
    fake.send(live());
    fake.send(snapshot(5));
    await Promise.resolve();
    expect(fake.of("chat_history")).toHaveLength(2);
  });

  it("a burst past a batch's size goes in several, so what reads events as they come misses none", async () => {
    const { batch, paint } = frames();
    const { fake, layer } = await connected(batch);
    let last = 1;
    const read: number[] = [];
    layer.store.subscribe((s) => {
      for (const e of s.events) if (e.seq > last) read.push((last = e.seq));
    });
    const seen = changes(layer);
    for (let seq = 2; seq <= 301; seq++) fake.send(messageEvent(seq, msg(seq + 1)));
    paint();
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.length).toBeLessThan(10);
    expect(read).toEqual(Array.from({ length: 300 }, (_, i) => i + 2));
    expect(items(layer)).toHaveLength(302);
  });

  it("a message too big for its event is still read by seq when its batch lands", async () => {
    const { batch, paint } = frames();
    const { fake, layer } = await connected(batch);
    fake.send(messageEvent(2, msg(3, { text: "x".repeat(3000) }), false));
    await Promise.resolve();
    expect(fake.of("chat_history")).toHaveLength(1);
    paint();
    await Promise.resolve();
    expect(fake.of("chat_history")[1]?.input).toMatchObject({ after: 2, limit: 1 });
    fake.of("chat_history")[1]?.answer(page([msg(3, { text: "x".repeat(3000) })]));
    await vi.waitFor(() => expect(items(layer)?.at(-1)).toEqual(["m3", "sent"]));
  });

  it("stopping the layer drops what waits for the frame", () => {
    const { batch, waiting } = frames();
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub, Date.now, undefined, batch);
    const stop = layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    fake.send(messageEvent(2, msg(3)));
    expect(waiting()).toBe(1);
    stop();
    expect(waiting()).toBe(0);
    expect(layer.store.getState().cursor).toBe(1);
  });
});

// The chat-open path's budget: what opening a chat may ask of the hub, and what it shows before any answer.
describe("opening a chat", () => {
  const OTHER = "devbox/blog";
  const otherRef = { machineId: "devbox", projectId: "blog" };

  it("asks for its newest page only, one call bounded to a page", async () => {
    const fake = fakeHub();
    const layer = createDataLayer(fake.hub, Date.now, undefined);
    layer.start();
    fake.send(live());
    fake.send(snapshot(1));
    const before = fake.calls.length;
    layer.chat.open(KEY);
    await Promise.resolve();
    const asked = fake.calls.slice(before);
    expect(asked.map((c) => c.tool)).toEqual(["chat_history"]);
    expect(asked[0]?.input).toEqual({ projectRef: ref, limit: CHAT_PAGE });
  });

  it("a chat pointed at is read once ahead; opening it then shows it with no second read", async () => {
    const { fake, layer } = await connected();
    layer.chat.prefetch(OTHER);
    layer.chat.prefetch(OTHER);
    expect(fake.of("chat_history").map((c) => c.input["projectRef"])).toEqual([ref, otherRef]);
    fake.of("chat_history")[1]?.answer({ ok: true, output: { messages: [msg(7, { projectRef: otherRef })], moreBefore: true, moreAfter: false, state: { projectRef: otherRef, needsYou: false, leadWorking: false, lastSeq: 7 } } });
    await vi.waitFor(() => expect(selectChat(OTHER)(layer.store.getState())).toBeDefined());
    layer.chat.open(OTHER);
    // On screen at once, from what was read ahead: nothing more asked.
    expect(selectChat(OTHER)(layer.store.getState())?.items.map((i) => i.id)).toEqual(["m7"]);
    expect(fake.of("chat_history")).toHaveLength(2);
  });

  it("a chat pressed while its read ahead is out waits for that read, not a second one", async () => {
    const { fake, layer } = await connected();
    layer.chat.prefetch(OTHER);
    layer.chat.open(OTHER);
    expect(fake.of("chat_history")).toHaveLength(2);
  });

  it("a reconnect reads only the chat on screen; one opened before shows as last known and reads as it opens", async () => {
    const { fake, layer } = await connected();
    layer.chat.open(OTHER);
    fake.of("chat_history")[1]?.answer({ ok: true, output: { messages: [msg(7, { projectRef: otherRef })], moreBefore: false, moreAfter: false, state: { projectRef: otherRef, needsYou: false, leadWorking: false, lastSeq: 7 } } });
    await vi.waitFor(() => expect(selectChat(OTHER)(layer.store.getState())).toBeDefined());
    layer.chat.open(KEY);
    fake.send({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } });
    fake.send(live());
    fake.send(snapshot(5));
    await Promise.resolve();
    // One read, the chat on screen's.
    expect(fake.of("chat_history").slice(2).map((c) => c.input["projectRef"])).toEqual([ref]);
    // The other still shows what it held, and reads as it opens.
    layer.chat.open(OTHER);
    expect(selectChat(OTHER)(layer.store.getState())).toMatchObject({ held: true });
    expect(selectChat(OTHER)(layer.store.getState())?.items.map((i) => i.id)).toEqual(["m7"]);
    expect(fake.of("chat_history").slice(3).map((c) => c.input["projectRef"])).toEqual([otherRef]);
  });
});

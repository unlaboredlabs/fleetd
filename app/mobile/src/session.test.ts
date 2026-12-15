import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatItems, type ChatMessage, type ChatMessagePin, type HumanRequest } from "./desktop";
import { fakeHub } from "./hub/fake";
import { lists } from "./lists";
import { FIND_PINS } from "./messagePins";
import { Session, type SessionOptions } from "./session";

const REF = { machineId: "m1", projectId: "inbox" };
const KEY = "m1/inbox";
const SHOP_KEY = "m1/shop";
const AT = "2026-10-28T10:00:00Z";

const project = (projectId: string, title: string) => ({
  machineId: "m1",
  projectId,
  title,
  workspaceRoot: `/home/devbox/${projectId}`,
  lastActivityAt: AT,
  threads: { running: 0, waiting: 0, failed: 0, idle: 0 },
});

const snapshot = {
  t: "snapshot",
  cursor: 1,
  attention: [],
  machines: [],
  projects: [project("inbox", "Ada"), project("shop", "storefront")],
  chats: [{ projectRef: REF, lastSeq: 2, leadWorking: false, needsYou: false }],
};

const message = (seq: number, text: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  messageId: `msg${String(seq)}`,
  projectRef: REF,
  seq,
  author: "lead",
  text,
  state: "final",
  createdAt: AT,
  ...extra,
});

const page = (messages: ChatMessage[]) => ({ messages, moreBefore: false, moreAfter: false, state: snapshot.chats[0] });

const approval = (requestId: string): HumanRequest => ({
  requestId,
  kind: "approval",
  state: "open",
  projectRef: REF,
  createdAt: AT,
  text: "Send the lease to the landlord",
  permission: {
    requestId,
    threadId: "t1",
    toolName: "mcp__lettings__send_lease",
    summary: "Send the signed lease",
    preview: { title: "Use send_lease on lettings", input: '{"to":"landlord@example.com"}', server: "lettings", tool: "send_lease", action: "send" },
  },
});

const setup = (options: Partial<SessionOptions> = {}) => {
  const hub = fakeHub();
  let id = 0;
  const session = new Session({ hub: "http://devbox:4790", key: "key_abc", transport: hub.transport, now: () => Date.parse(AT), newId: () => `c${String(++id)}`, ...options });
  session.start();
  hub.ready();
  hub.link.frame(snapshot);
  return { hub, session };
};

/** Lets the calls answered so far reach the state. */
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("Session", () => {

  it("opens a chat at its latest page, streams the lead's text and takes its final message", async () => {
    const { hub, session } = setup();
    session.openChat(KEY);
    expect(hub.sentOf("chat").at(-1)).toEqual({ t: "chat", project: REF });
    hub.answer("chat_history", page([message(1, "Morning."), message(2, "Two emails need you.")]));
    await flush();
    hub.link.frame({ t: "chat_delta", projectRef: REF, messageId: "msg3", seq: 3, offset: 0, append: "Draft" });
    hub.link.frame({ t: "chat_delta", projectRef: REF, messageId: "msg3", seq: 3, offset: 5, append: "ing…" });
    const items = () => chatItems(session.state.chats[KEY]!, session.state.sends[KEY] ?? []);
    expect(items().map((i) => [i.text, i.state])).toEqual([
      ["Morning.", "sent"],
      ["Two emails need you.", "sent"],
      ["Drafting…", "streaming"],
    ]);
    hub.link.frame({ t: "event", seq: 2, type: "chat.message", at: AT, data: { projectRef: REF, messageId: "msg3", seq: 3, author: "lead", state: "final", message: message(3, "Drafted both.") } });
    expect(items().at(-1)).toMatchObject({ text: "Drafted both.", state: "sent" });
  });

  it("sends a message, shows it pending, and settles it with the hub's copy", async () => {
    const { hub, session } = setup();
    session.openChat(KEY);
    hub.answer("chat_history", page([]));
    await flush();
    session.send(KEY, "Reply to both");
    expect(hub.sentOf("call").at(-1)).toMatchObject({ tool: "chat_send", input: { projectRef: REF, text: "Reply to both", clientRequestId: "c1" } });
    const items = () => chatItems(session.state.chats[KEY]!, session.state.sends[KEY] ?? []);
    expect(items()).toMatchObject([{ text: "Reply to both", state: "pending" }]);
    hub.answer("chat_send", { message: message(3, "Reply to both", { author: "human", clientRequestId: "key_abc:c1" }) });
    await flush();
    expect(items()).toMatchObject([{ id: "msg3", text: "Reply to both", state: "sent" }]);
  });

  it("queues a message written offline and sends it under the same id when the link is back", async () => {
    const { hub, session } = setup();
    hub.link.close(1006);
    session.send(KEY, "Later");
    await flush();
    expect(session.state.sends[KEY]).toMatchObject([{ clientRequestId: "c1", state: { t: "queued" } }]);
    vi.advanceTimersByTime(1000);
    hub.ready();
    hub.link.frame(snapshot);
    expect(hub.sentOf("call").filter((c) => c.tool === "chat_send")).toMatchObject([{ input: { text: "Later", clientRequestId: "c1" } }]);
  });

  it("opens on the chats as last seen, and sends what was on its way when the app was killed", async () => {
    const saved: unknown[] = [];
    const disk = { load: () => saved.at(-1) ?? null, save: (c: unknown) => void saved.push(JSON.parse(JSON.stringify(c))) };
    const { hub, session } = setup({ cache: disk });
    const read = hub.sentOf("call").find((c) => c.tool === "chat_history");
    hub.link.frame({ t: "result", id: read?.id, output: page([message(1, "Morning."), message(2, "Two emails need you.")]) });
    await flush();
    hub.link.close(1006);
    session.send(KEY, "Send both");
    await flush();
    // Going behind writes it at once: iOS may end the app there.
    session.sleep();
    session.stop();
    const next = new Session({ hub: "http://devbox:4790", key: "key_abc", transport: fakeHub().transport, cache: disk });
    expect(lists(next.state)?.chats.filter((r) => r.key === KEY).map((r) => [r.project.title, r.preview])).toEqual([["Ada", "You: Send both"]]);
    expect(next.state.sends[KEY]).toMatchObject([{ text: "Send both", state: { t: "queued" } }]);
    // Another hub's is never shown.
    expect(new Session({ hub: "http://lab:4790", key: "key_abc", transport: fakeHub().transport, cache: disk }).state.projects).toBeUndefined();
    const again = fakeHub();
    const relaunched = new Session({ hub: "http://devbox:4790", key: "key_abc", transport: again.transport, cache: disk });
    relaunched.start();
    again.ready();
    again.link.frame(snapshot);
    expect(again.sentOf("call").filter((c) => c.tool === "chat_send")).toMatchObject([{ input: { text: "Send both" } }]);
  });

  it("shows a message sent while its photo uploads as pending, and sends it with every file once released", async () => {
    const { hub, session } = setup();
    session.openChat(KEY);
    hub.answer("chat_history", page([]));
    await flush();
    const up = { attachmentId: "F1", name: "a.png", mime: "image/png", bytes: 10 } as const;
    const id = session.hold(KEY, "Look", { attachments: [up] });
    const sends = () => hub.sentOf("call").filter((c) => c.tool === "chat_send");
    expect(chatItems(session.state.chats[KEY]!, session.state.sends[KEY] ?? [])).toMatchObject([{ text: "Look", state: "pending" }]);
    expect(sends()).toEqual([]);
    // A link back meanwhile doesn't send it before its files are up.
    hub.link.frame(snapshot);
    expect(sends()).toEqual([]);
    session.release(KEY, id, [up, { ...up, attachmentId: "F2", name: "b.png" }]);
    expect(sends()).toMatchObject([{ input: { text: "Look", clientRequestId: id, attachments: ["F1", "F2"] } }]);
    // Released twice (or after it went), it goes once.
    session.release(KEY, id, [up]);
    expect(sends()).toHaveLength(1);
  });

  it("never sends a held message taken back because its upload failed", async () => {
    const { hub, session } = setup();
    const id = session.hold(KEY, "Look");
    session.discard(KEY, id);
    session.release(KEY, id, []);
    await flush();
    expect(session.state.sends[KEY]).toEqual([]);
    expect(hub.sentOf("call").filter((c) => c.tool === "chat_send")).toEqual([]);
  });

  it("approves an open request and drops it from the list", async () => {
    const { hub, session } = setup();
    hub.answer("requests_list", { requests: [approval("r1"), approval("r2")] });
    await flush();
    const answer = session.answer("r1", "approve");
    expect(session.state.answering).toEqual({ r1: true });
    expect(hub.sentOf("call").at(-1)).toMatchObject({ tool: "approval_answer", input: { requestId: "r1", decision: "approve" } });
    hub.answer("approval_answer", { request: { ...approval("r1"), state: "approved" } });
    expect(await answer).toBe(true);
    expect(session.state.requests?.map((r) => r.requestId)).toEqual(["r2"]);
    expect(session.state.answering).toEqual({});
    // Its chat says how it went before the message's own update arrives.
    expect(session.state.decided.r1?.state).toBe("approved");
  });

  it("echoes the displayed linked confirmation only when approving, not when declining", async () => {
    const { hub, session } = setup();
    const approvalAttempt = session.answer("Q1", "approve", "this-card");
    expect(hub.sentOf("call").at(-1)?.input).toEqual({ requestId: "Q1", decision: "approve", confirmationId: "this-card" });
    hub.fail("approval_answer", "invalid", "The computer changed");
    expect(await approvalAttempt).toBe(false);
    const denial = session.answer("Q1", "deny", "this-card");
    expect(hub.sentOf("call").at(-1)?.input).toEqual({ requestId: "Q1", decision: "deny" });
    hub.answer("approval_answer", { request: { ...approval("Q1"), state: "denied" } });
    expect(await denial).toBe(true);
    expect(session.state.decided.Q1?.state).toBe("denied");
  });

  it("keeps a request whose answer failed, with why", async () => {
    const { hub, session } = setup();
    hub.answer("requests_list", { requests: [approval("r1")] });
    await flush();
    const answer = session.answer("r1", "deny");
    hub.fail("approval_answer", "conflict", "Already answered on the desktop.");
    // False, so the card buzzes a warning rather than success.
    expect(await answer).toBe(false);
    expect(session.state.decided).toEqual({});
    expect(session.state.requests?.map((r) => r.requestId)).toEqual(["r1"]);
    expect(session.state.answerErrors.r1).toMatchObject({ message: "Already answered on the desktop." });
  });

  it("keeps the approvals through a dropped link, and an answer the drop cut off on its way till the requests are read again", async () => {
    const { hub, session } = setup();
    hub.answer("requests_list", { requests: [approval("r1"), approval("r2")] });
    await flush();
    const answer = session.answer("r1", "approve");
    hub.link.close(1006);
    await answer;
    // The card stays, still on its way: the answer may have reached the hub.
    expect(session.state.requests?.map((r) => r.requestId)).toEqual(["r1", "r2"]);
    expect(session.state.answering).toEqual({ r1: true });
    expect(session.state.answerErrors).toEqual({});
    vi.advanceTimersByTime(1000);
    hub.ready();
    hub.link.frame(snapshot);
    hub.answer("requests_list", { requests: [approval("r2")] });
    await flush();
    expect(session.state.requests?.map((r) => r.requestId)).toEqual(["r2"]);
    expect(session.state.answering).toEqual({});
  });

  it("reads a message too big for its event by seq", async () => {
    const { hub, session } = setup();
    session.openChat(KEY);
    hub.answer("chat_history", page([message(1, "Hi")]));
    await flush();
    hub.link.frame({ t: "event", seq: 2, type: "chat.message", at: AT, data: { projectRef: REF, messageId: "msg2", seq: 2, author: "lead", state: "final" } });
    expect(hub.sentOf("call").at(-1)).toMatchObject({ tool: "chat_history", input: { after: 1, limit: 1 } });
    hub.answer("chat_history", page([message(2, "A long one")]));
    await flush();
    expect(session.state.chats[KEY]?.messages.map((m) => m.text)).toEqual(["Hi", "A long one"]);
  });

  it("keeps every model pick on an upload-held send and through a retry", async () => {
    const { hub, session } = setup();
    const chips = [{ model: "astra", speed: "fast", start: 0, end: 10 }, { model: "opus", effort: "high", start: 12, end: 21 }] as const;
    const id = session.hold(KEY, "Astra fast, Opus high", { chips });
    expect(session.state.sends[KEY]?.[0]).toMatchObject({ chips });
    session.release(KEY, id, []);
    hub.fail("chat_send", "unavailable", "try again");
    await flush();
    session.resend(KEY, id);
    const calls = hub.sentOf("call").filter((call) => call.tool === "chat_send");
    expect(calls).toMatchObject([{ input: { chips } }, { input: { chips } }]);
  });

  it("sends structured mentions on chat_send, keeps them across a resend, and clears optimistic mentions once confirmed", async () => {
    const hub = fakeHub();
    const session = new Session({ hub: "http://devbox:4790", key: "k", transport: hub.transport });
    session.start();
    hub.ready();
    hub.link.frame(snapshot);
    await flush();

    session.send(KEY, "Hey @storefront @Ada", {
      mentions: [
        { kind: "bot", machineId: "m1", projectId: "shop" },
        { kind: "person", personId: "pr_ada" },
      ],
      optimisticMentions: [
        { kind: "bot", machineId: "m1", projectId: "shop", title: "storefront" },
        { kind: "person", personId: "pr_ada", name: "Ada" },
      ],
    });
    const sendCall = hub.sentOf("call").find((c) => c.tool === "chat_send");
    expect(sendCall?.input).toMatchObject({
      text: "Hey @storefront @Ada",
      mentions: [
        { kind: "bot", machineId: "m1", projectId: "shop" },
        { kind: "person", personId: "pr_ada" },
      ],
    });
    const reqId = (sendCall?.input as { clientRequestId: string }).clientRequestId;
    expect(session.pendingMentions(reqId)).toEqual([
      { kind: "bot", machineId: "m1", projectId: "shop", title: "storefront" },
      { kind: "person", personId: "pr_ada", name: "Ada" },
    ]);

    // A transient failure keeps mentions for resend.
    hub.fail("chat_send", "unavailable", "try again");
    await flush();
    session.resend(KEY, reqId);
    const resendCall = hub.sentOf("call").filter((c) => c.tool === "chat_send").at(-1);
    expect(resendCall?.input).toMatchObject({
      clientRequestId: reqId,
      mentions: [
        { kind: "bot", machineId: "m1", projectId: "shop" },
        { kind: "person", personId: "pr_ada" },
      ],
    });

    hub.answer("chat_send", {
      message: { ...message(3, "Hey @storefront @Ada"), author: "human", clientRequestId: `k:${reqId}` },
    });
    await flush();
    expect(session.pendingMentions(reqId)).toBeUndefined();
    session.stop();
  });

  it("routes continuation chat_delta frames to subscribeStream without notifying general store listeners", async () => {
    const { hub, session } = setup();
    session.openChat(KEY);
    hub.answer("chat_history", page([message(1, "Hi")]));
    await flush();

    let storeNotifies = 0;
    let streamNotifies = 0;
    const offStore = session.subscribe(() => {
      storeNotifies += 1;
    });
    const offStream = session.subscribeStream(KEY, "msg2", () => {
      streamNotifies += 1;
    });

    // First delta creates the streaming message and notifies general subscribers once.
    hub.link.frame({ t: "chat_delta", projectRef: REF, messageId: "msg2", seq: 2, offset: 0, append: "Hello" });
    expect(storeNotifies).toBe(1);
    expect(session.streamText(KEY, "msg2")).toBe("Hello");

    // Continuation deltas update state + coalesced stream listeners without triggering full store notifications.
    hub.link.frame({ t: "chat_delta", projectRef: REF, messageId: "msg2", seq: 2, offset: 5, append: " world" });
    hub.link.frame({ t: "chat_delta", projectRef: REF, messageId: "msg2", seq: 2, offset: 11, append: "!" });
    expect(storeNotifies).toBe(1);
    expect(session.streamText(KEY, "msg2")).toBe("Hello world!");
    vi.advanceTimersByTime(20);
    expect(streamNotifies).toBe(1);

    offStream();
    offStore();
    session.stop();
  });

  it("skips redundant chat_history calls when switching back to an already-loaded live chat", async () => {
    const { hub, session } = setup();
    session.openChat(KEY);
    hub.answer("chat_history", page([message(1, "Loaded")]));
    await flush();
    const before = hub.sentOf("call").filter((c) => c.tool === "chat_history" && (c.input as { projectRef?: { projectId?: string } }).projectRef?.projectId === "inbox").length;

    session.leaveChat(KEY);
    session.openChat(KEY);
    const after = hub.sentOf("call").filter((c) => c.tool === "chat_history" && (c.input as { projectRef?: { projectId?: string } }).projectRef?.projectId === "inbox").length;
    expect(after).toBe(before);
    session.stop();
  });

  it("updates a far-back question after reading its compact dismissal event", async () => {
    const { hub, session } = setup();
    session.openChat(KEY);
    hub.answer("chat_history", { ...page([message(153, "Latest")]), moreBefore: true });
    await flush();
    const part = { start: 0, end: 4, block: { v: 1, kind: "ask" as const, question: "How big?" } };
    const ask = message(3, "Ask?", { parts: [part] });
    const opened = session.openAround(KEY, ask.messageId);
    hub.answer("chat_history", { ...page([ask]), moreAfter: true });
    await opened;
    hub.link.frame({ t: "event", seq: 2, type: "chat.message", at: AT, data: { projectRef: REF, messageId: ask.messageId, seq: 3, author: "lead", state: "final" } });
    hub.answer("chat_history", page([{ ...ask, updatedAt: "2026-10-28T10:01:00Z", parts: [{ ...part, dismissed: true }] }]));
    await flush();
    expect(session.state.windows[KEY]?.window?.messages[0]?.parts?.[0]?.dismissed).toBe(true);
    expect(session.state.chats[KEY]?.messages.map((item) => item.seq)).toEqual([153]);
    expect(session.state.chats[KEY]?.missing).toEqual([]);
    session.stop();
  });

  it("fetches large background messages (missing seqs) when switching back to a warm chat", async () => {
    const { hub, session } = setup();
    session.openChat(KEY);
    hub.answer("chat_history", page([message(1, "a"), message(2, "b")]));
    await flush();

    // Switch to another bot; inbox stays warm in state.chats.
    session.openChat(SHOP_KEY);
    hub.answer("chat_history", page([]));
    await flush();

    // A large message arrives for inbox while shop is open (payload omitted -> recorded in missing).
    hub.link.frame({ t: "event", seq: 2, type: "chat.message", at: AT, data: { projectRef: REF, messageId: "msg3", seq: 3, author: "lead", state: "final" } });
    expect(session.state.chats[KEY]?.missing).toEqual([3]);

    // Switching back to inbox fetches the missing seq by chat_history and folds it in.
    session.openChat(KEY);
    const missingCall = hub.sentOf("call").filter((c) => c.tool === "chat_history" && (c.input as { projectRef?: { projectId?: string } }).projectRef?.projectId === "inbox").at(-1);
    expect(missingCall?.input).toMatchObject({ projectRef: REF, after: 2, limit: 1 });
    hub.answer("chat_history", page([message(3, "c")]));
    await flush();
    expect(session.state.chats[KEY]?.messages.map((m) => m.text)).toEqual(["a", "b", "c"]);
    expect(session.state.chats[KEY]?.missing).toEqual([]);
    session.stop();
  });

  it("reloads a warm chat on reopen if a background delta gap failed to recover", async () => {
    const { hub, session } = setup();
    session.openChat(KEY);
    hub.answer("chat_history", page([message(1, "a")]));
    await flush();

    session.openChat(SHOP_KEY);
    hub.answer("chat_history", page([]));
    await flush();

    // Gap on background chat triggers a latest read; simulate it failing transiently.
    hub.link.frame({ t: "chat_delta", projectRef: REF, messageId: "msg2", seq: 2, offset: 10, append: "tail" });
    expect(session.state.chats[KEY]?.gap).toBe(true);
    hub.fail("chat_history", "unavailable", "busy");
    await flush();
    expect(session.state.chats[KEY]?.gap).toBe(true);

    const before = hub.sentOf("call").filter((c) => c.tool === "chat_history" && (c.input as { projectRef?: { projectId?: string } }).projectRef?.projectId === "inbox").length;
    session.openChat(KEY);
    const after = hub.sentOf("call").filter((c) => c.tool === "chat_history" && (c.input as { projectRef?: { projectId?: string } }).projectRef?.projectId === "inbox").length;
    expect(after).toBe(before + 1);
    hub.answer("chat_history", page([message(1, "a"), message(2, "full tail")]));
    await flush();
    expect(session.state.chats[KEY]?.gap).toBe(false);
    expect(session.state.chats[KEY]?.messages.map((m) => m.text)).toEqual(["a", "full tail"]);
    session.stop();
  });

  it("refreshes message pins on warm chats after reconnect or resync while skipping redundant reads on the same live link", async () => {
    const pin = (messageId: string, text: string): ChatMessagePin => ({
      messageId,
      seq: 1,
      author: "lead",
      text,
      createdAt: AT,
      pinnedAt: AT,
      pinnedBy: { personId: "p1", name: "Ada" },
    });
    const hub = fakeHub();
    const session = new Session({ hub: "http://devbox:4790", key: "key_abc", transport: hub.transport, now: () => Date.parse(AT) });
    session.start();
    hub.ready([FIND_PINS]);
    hub.link.frame(snapshot);

    // Open inbox: reads history and pins once.
    session.openChat(KEY);
    hub.answer("chat_history", page([message(1, "a")]));
    hub.answer("chat_message_pins", { pins: [pin("msg1", "first pin")] });
    await flush();
    expect(session.state.messagePins[KEY]?.map((p) => p.messageId)).toEqual(["msg1"]);

    // Switch to shop and back on the same live link: skips redundant pin read for inbox.
    const pinsBefore = hub.sentOf("call").filter((c) => c.tool === "chat_message_pins" && (c.input as { projectRef?: { projectId?: string } }).projectRef?.projectId === "inbox").length;
    session.openChat(SHOP_KEY);
    hub.answer("chat_history", page([]));
    hub.answer("chat_message_pins", { pins: [] });
    await flush();
    session.openChat(KEY);
    const pinsAfterWarm = hub.sentOf("call").filter((c) => c.tool === "chat_message_pins" && (c.input as { projectRef?: { projectId?: string } }).projectRef?.projectId === "inbox").length;
    expect(pinsAfterWarm).toBe(pinsBefore);

    // Switch to shop, disconnect, and reconnect: snapshot refreshes shop, not inbox.
    session.openChat(SHOP_KEY);
    hub.link.close(1006);
    vi.advanceTimersByTime(1000);
    hub.ready([FIND_PINS]);
    hub.link.frame(snapshot);
    await flush();

    // Switching back to inbox must refresh pins (and history) after the new snapshot.
    session.openChat(KEY);
    const inboxPinsCalls = hub.sentOf("call").filter((c) => c.tool === "chat_message_pins" && (c.input as { projectRef?: { projectId?: string } }).projectRef?.projectId === "inbox");
    expect(inboxPinsCalls).toHaveLength(1);
    hub.answer("chat_message_pins", { pins: [pin("msg2", "updated pin")] });
    hub.answer("chat_history", page([message(1, "a"), message(2, "b")]));
    await flush();
    expect(session.state.messagePins[KEY]?.map((p) => p.messageId)).toEqual(["msg2"]);

    // Resync (fresh snapshot without disconnect) while away also refreshes inbox on reopen.
    session.openChat(SHOP_KEY);
    session.refresh();
    hub.link.frame(snapshot);
    await flush();
    session.openChat(KEY);
    const resyncPinsCalls = hub.sentOf("call").filter((c) => c.tool === "chat_message_pins" && (c.input as { projectRef?: { projectId?: string } }).projectRef?.projectId === "inbox");
    expect(resyncPinsCalls).toHaveLength(2);
    hub.answer("chat_message_pins", { pins: [pin("msg3", "resynced pin")] });
    await flush();
    expect(session.state.messagePins[KEY]?.map((p) => p.messageId)).toEqual(["msg3"]);
    session.stop();
  });
});

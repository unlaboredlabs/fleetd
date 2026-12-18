import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatItems, emptyChat, leadLaneId, leadRun, type Activity, type ChatMessage, type HumanRequest } from "./desktop";
import { botOf } from "./botState";
import { leadActivityOf } from "./turn";
import { chatWakeIn } from "./wake";
import { fakeHub } from "./hub/fake";
import { chatsState, lists, rowLine } from "./lists";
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
  it("keeps a fresh phone's list, title, avatar and reply in sync across live holds, retries and leaving chat", async () => {
    const { hub, session } = setup();
    hub.link.frame({ t: "event", seq: 2, at: AT, type: "chat.waiting", data: { ...snapshot.chats[0], leadWorking: true } });
    const blocked = { projectRef: REF, state: "blocked", blockedFix: "billing", blockedReason: "This workspace has no plan or credits" };
    const status = async (held: boolean) => {
      hub.answer("status_get", { rows: [held ? blocked : { projectRef: REF, state: "working" }] });
      await flush();
    };
    await status(true);
    const live = (activity: Activity) => hub.link.frame({
      t: "live", at: AT, full: true,
      lanes: [{ laneId: leadLaneId(REF), status: "working", activity: { since: AT, activity } }],
    });
    const shown = () => {
      const state = { ...session.state, chats: { [KEY]: { ...emptyChat, messages: [message(2, "Hello", { author: "human" })] } } };
      const row = lists(chatsState(state, false))?.chats.find((chat) => chat.key === KEY);
      if (!row) throw new Error("missing chat");
      return [rowLine(row).text, row.working, leadRun(state.chatStates[KEY]?.leadWorking === true, leadActivityOf(state, KEY)), botOf(state, KEY), chatWakeIn(state, KEY)?.phase];
    };
    const held = ["Blocked", false, "blocked", "idle", "held"];
    const active = ["Working…", true, "working", "working", "thinking"];
    expect(shown()).toEqual(held);
    session.openChat(KEY);
    hub.answer("chat_history", { ...page([message(2, "Hello", { author: "human" })]), state: { ...snapshot.chats[0], leadWorking: true } });
    live({ kind: "starting", text: "Starting", failed: { reason: "No computer free", retryAt: AT } });
    expect(shown()).toEqual(["Working…", true, "working", "error", "failed"]);
    await status(false);
    live({ kind: "starting", text: "Starting", failed: { reason: blocked.blockedReason } });
    expect(shown()).toEqual(held);
    session.leaveChat(KEY);
    expect(shown()).toEqual(held);
    live({ kind: "thinking" });
    expect(shown()).toEqual(held);
    hub.link.frame({ t: "event", seq: 3, at: AT, type: "lead.started", data: { projectRef: REF } });
    await status(false);
    expect(shown()).toEqual(active);
    session.openChat(KEY);
    live({ kind: "thinking" });
    expect(shown()).toEqual(["Working…", true, "working", "thinking", "thinking"]);
    session.leaveChat(KEY);
    hub.link.frame({ t: "event", seq: 4, at: AT, type: "lead.started", data: { projectRef: REF } });
    await status(true);
    expect(shown()).toEqual(held);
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
});

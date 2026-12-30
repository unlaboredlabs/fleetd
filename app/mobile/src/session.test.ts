import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatStatus } from "./chatStatus";
import { chatItems, deletedWords, emptyChat, leadLaneId, leadRun, leadStart, mineOf, type Activity, type ChatMessage, type HumanRequest } from "./desktop";
import { botOf } from "./botState";
import { leadActivityOf } from "./turn";
import { chatWakeIn } from "./wake";
import { fakeHub } from "./hub/fake";
import { sendNote } from "./chatView";
import { chatsState, lists, rowLine } from "./lists";
import { Session, type SessionOptions } from "./session";
import { initial, reduce } from "./store";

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
    const held = [blocked.blockedReason, false, "blocked", "idle", "held"];
    // Known from its failed start alone, before Status says why.
    const unsaid = ["Blocked", ...held.slice(1)];
    const active = ["Working…", true, "working", "working", "thinking"];
    expect(shown()).toEqual(held);
    session.openChat(KEY);
    hub.answer("chat_history", { ...page([message(2, "Hello", { author: "human" })]), state: { ...snapshot.chats[0], leadWorking: true } });
    // A first try that failed with the next one due: it still starts, in the list and the chat's name alike.
    const quick: Activity = { kind: "starting", text: "Starting", startedAt: AT, failed: { reason: "Its computer couldn’t be reached", retryAt: "2026-10-28T10:00:12Z" } };
    live(quick);
    expect(shown()).toEqual(["Starting…", true, "working", "waking", "waking"]);
    const header = (activity: Activity) =>
      chatStatus({ link: undefined, linkWord: undefined, working: true, start: leadStart(true, activity), machineOffline: false, waitsOnMe: false, quiet: undefined });
    expect(header(quick)).toEqual({ text: "Starting…", busy: true });
    const over: Activity = { ...quick, failed: { reason: "Its computer couldn’t be reached", retryAt: "2026-10-28T10:05:00Z" } };
    live(over);
    expect(shown()).toEqual(["Couldn’t start", true, "working", "error", "failed"]);
    expect(header(over)).toEqual({ text: "Couldn’t start", busy: false });
    // In line for one of fleetd's computers: nothing failed.
    const inLine: Activity = { ...quick, failed: { reason: "fleetd's computers are at capacity", retryAt: "2026-10-28T10:05:00Z", freeAt: "2026-10-28T10:05:00Z" } };
    live(inLine);
    expect(shown()).toEqual(["Waiting for a computer", true, "working", "idle", "failed"]);
    expect(header(inLine)).toEqual({ text: "Waiting for a computer", busy: false });
    await status(false);
    // No model connected: its own chat asks for one, so its row and title don't call it blocked.
    live({ kind: "starting", text: "Starting", failed: { reason: "Connect a model to start." } });
    expect(shown()[0]).not.toBe("Blocked");
    live({ kind: "starting", text: "Starting", failed: { reason: blocked.blockedReason } });
    expect(shown()).toEqual(unsaid);
    session.leaveChat(KEY);
    expect(shown()).toEqual(unsaid);
    live({ kind: "thinking" });
    expect(shown()).toEqual(unsaid);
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
    const sends = hub.sentOf("call").filter((c) => c.tool === "chat_send");
    expect(sends).toMatchObject([{ input: { text: "Later", clientRequestId: "c1" } }]);
    expect(sends[0]?.input).not.toHaveProperty("again");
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

  it("keeps a waiting message for the member who wrote it: neither shown nor sent as another, and sent once when they are back", async () => {
    let kept: unknown = null;
    const disk = { load: () => kept, save: (c: unknown) => void (kept = JSON.parse(JSON.stringify(c))) };
    const open = (me: string | undefined, id: string) => {
      const hub = fakeHub();
      const session = new Session({ hub: "http://devbox:4790", key: `key_${id}`, transport: hub.transport, cache: disk, newId: () => id });
      session.start();
      hub.ready(undefined, me);
      hub.link.frame(snapshot);
      return { hub, session, sends: () => hub.sentOf("call").filter((c) => c.tool === "chat_send").map((c) => c.input) };
    };
    const shown = (s: Session) => lists(s.state)?.chats.find((r) => r.key === KEY)?.preview;
    const sam = open("p_samsamsa", "c1");
    sam.hub.link.close(1006);
    sam.session.send(KEY, "From Sam");
    await flush();
    sam.session.sleep();
    sam.session.stop();
    const kim = open("p_kimkimki", "c2");
    expect(shown(kim.session)).not.toBe("You: From Sam");
    expect(kim.sends()).toEqual([]);
    kim.session.send(KEY, "From Kim");
    expect(kim.sends()).toMatchObject([{ text: "From Kim", by: "p_kimkimki" }]);
    kim.hub.answer("chat_send", { message: message(3, "From Kim", { author: "human", clientRequestId: "key_1:c2" }) });
    await flush();
    kim.session.sleep();
    kim.session.stop();
    // A new key of the same member: the same message, under its own id.
    const back = open("p_samsamsa", "c3");
    expect(back.sends()).toMatchObject([{ text: "From Sam", clientRequestId: "c1", by: "p_samsamsa" }]);
    expect(back.session.state.sends[KEY]).toHaveLength(1);
  });

  it("never sends a message by itself from a copy that doesn't say who wrote it: whose copy it was sees it as not sent, nobody else does", async () => {
    const row = { clientRequestId: "c1", text: "Old words", attachments: [], at: AT, state: { t: "queued" } };
    const kept = { hub: "http://devbox:4790", projects: undefined, chatStates: {}, latest: {}, sends: { [KEY]: [row] }, requests: undefined, me: "p_samsamsa", meName: "Sam" };
    const sends = (hub: ReturnType<typeof fakeHub>) => hub.sentOf("call").filter((c) => c.tool === "chat_send");
    for (const me of ["p_samsamsa", "p_kimkimki"]) {
      const hub = fakeHub();
      const session = new Session({ hub: "http://devbox:4790", key: "key_abc", transport: hub.transport, cache: { load: () => kept, save: () => undefined } });
      session.start();
      hub.ready(undefined, me);
      hub.link.frame(snapshot);
      expect(sends(hub)).toEqual([]);
      expect(lists(session.state)?.chats.find((r) => r.key === KEY)?.notSent).toBe(me === "p_samsamsa");
      if (me !== "p_samsamsa") continue;
      expect(sendNote(chatItems(emptyChat, session.state.sends[KEY] ?? [])[0]!)).toBe("Not sent: it was written before the app was updated. Try again sends it.");
      session.resend(KEY, "c1");
      expect(sends(hub)).toMatchObject([{ input: { text: "Old words", clientRequestId: "c1", by: me } }]);
    }
    // Nor on an older workspace, which names nobody on connecting: it says who that is on their own read. One it has already is done, and says nothing.
    const hub = fakeHub();
    const session = new Session({ hub: "http://devbox:4790", key: "key_abc", transport: hub.transport, cache: { load: () => kept, save: () => undefined } });
    session.start();
    hub.ready();
    hub.link.frame(snapshot);
    const notSent = () => lists(session.state)?.chats.find((r) => r.key === KEY)?.notSent;
    expect([sends(hub), notSent()]).toEqual([[], false]);
    hub.answer("hub_info", { me: { personId: "p_samsamsa", name: "Sam" }, tools: [] });
    await flush();
    expect([sends(hub), notSent()]).toEqual([[], true]);
    const has = message(2, "Old words", { author: "human", clientRequestId: "key_old:c1" });
    const read = reduce(session.state, { t: "history", key: KEY, page: page([has]) as never, direction: "latest" });
    expect(read.sends[KEY]).toEqual([]);
    expect(reduce(session.state, { t: "latest_batch", entries: { [KEY]: [has] } }).sends[KEY]).toEqual([]);
    const again = new Session({ hub: "http://devbox:4790", key: "key_abc", transport: hub.transport, cache: { load: () => ({ ...kept, latest: { [KEY]: [has] } }), save: () => undefined } });
    expect(again.state.sends[KEY]).toEqual([]);
  });

  // Written before the workspace said whose the key is: whoever that very key is.
  it.each([
    ["the same key", "k1", "p_samsamsa", ["p_samsamsa"]],
    ["the same key", "k1", "p_leeleele", ["p_leeleele"]],
    ["another key", "k2", "p_samsamsa", []],
    ["another key", "k2", "p_leeleele", []],
  ])("a message written before its key was named, then the app opened with %s, %s, of %s, goes as %j", async (_, next, me, as) => {
    let kept: unknown = null;
    const cache = { load: () => kept, save: (c: unknown) => void (kept = JSON.parse(JSON.stringify(c))) };
    const open = (key: string) => {
      const hub = fakeHub();
      const session = new Session({ hub: "http://devbox:4790", key, transport: hub.transport, cache });
      session.start();
      return { hub, session };
    };
    const first = open("k1");
    first.session.send(KEY, "words");
    await flush();
    first.session.sleep();
    first.session.stop();
    const { hub, session } = open(next);
    hub.ready(undefined, me);
    hub.link.frame(snapshot);
    expect(hub.sentOf("call").filter((c) => c.tool === "chat_send").map((c) => (c.input as { by?: string }).by)).toEqual(as);
    expect(mineOf(session.state.sends[KEY], session.state.me)).toHaveLength(as.length);
    session.stop();
  });

  it("sends two again in order, the key refused before the first answer, once the same member is back", async () => {
    let kept: unknown = null;
    const cache = { load: () => kept, save: (c: unknown) => void (kept = JSON.parse(JSON.stringify(c))) };
    const open = () => {
      const { hub, session } = setup({ cache });
      hub.link.frame({ t: "ready", protocol: 1, me: "p_samsamsa" });
      hub.link.frame(snapshot);
      return { hub, session, sends: () => hub.sentOf("call").filter((c) => c.tool === "chat_send").map((c) => (c.input as { text: string }).text) };
    };
    const first = open();
    first.session.send(KEY, "one");
    first.session.send(KEY, "two");
    first.hub.link.close(4401);
    await flush();
    expect(first.session.state.sends[KEY]?.map((r) => r.state.t)).toEqual(["reconnecting", "queued"]);
    first.session.sleep();
    first.session.stop();
    const back = open();
    expect(back.sends()).toEqual(["one"]);
    back.hub.answer("chat_send", { message: message(3, "one", { author: "human", clientRequestId: "key_2:c1" }) });
    await flush();
    expect(back.sends()).toEqual(["one", "two"]);
  });

  it("keeps a message whose files stopped as its writer's sign-in ended, as not sent, with what was up", async () => {
    const { hub, session } = setup();
    hub.link.frame({ t: "ready", protocol: 1, me: "p_samsamsa" });
    const up = { attachmentId: "F1", name: "a.png", mime: "image/png", bytes: 10 } as const;
    const id = session.hold(KEY, "Look", { attachments: [up] });
    session.cut(KEY, id);
    const [row] = session.state.sends[KEY] ?? [];
    expect(row).toMatchObject({ by: "p_samsamsa", attachments: [up], state: { t: "failed" } });
    expect(row).not.toHaveProperty("uploading");
    expect(sendNote(chatItems(emptyChat, [row!])[0]!)).toMatch(/^Not sent: the sign-in ended before its files finished uploading\./u);
    session.resend(KEY, id);
    expect(hub.sentOf("call").filter((c) => c.tool === "chat_send")).toMatchObject([{ input: { attachments: ["F1"], by: "p_samsamsa" } }]);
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

  it("holds a message refused for the moment and sends it by itself, once and in order", async () => {
    vi.useFakeTimers();
    try {
      const { hub, session } = setup();
      session.openChat(KEY);
      hub.answer("chat_history", page([]));
      await vi.advanceTimersByTimeAsync(0);
      const sends = () => hub.sentOf("call").filter((c) => c.tool === "chat_send").map((c) => (c.input as { text: string }).text);
      const shown = () => chatItems(session.state.chats[KEY]!, session.state.sends[KEY] ?? []).map((i) => [i.text, i.state]);
      session.send(KEY, "hello");
      hub.fail("chat_send", "failed", "This workspace made 1200 requests this minute, its limit.", { reason: "not_now" });
      await vi.advanceTimersByTimeAsync(0);
      session.send(KEY, "and this");
      expect(shown()).toEqual([["hello", "pending"], ["and this", "pending"]]);
      expect(sends()).toEqual(["hello"]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(sends()).toEqual(["hello", "hello"]);
      hub.answer("chat_send", { message: message(1, "hello", { author: "human" }) });
      await vi.advanceTimersByTimeAsync(0);
      expect(sends()).toEqual(["hello", "hello", "and this"]);
      hub.answer("chat_send", { message: message(2, "and this", { author: "human" }) });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sends()).toHaveLength(3);
      expect(shown()).toEqual([["hello", "sent"], ["and this", "sent"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("messages written while the link is away arrive as typed, one more on its return last, and a refused one holds up none", async () => {
    const { hub, session } = setup();
    session.openChat(KEY);
    hub.answer("chat_history", page([]));
    await flush();
    session.send(KEY, "one");
    // The hub took it, and the link went with its answer.
    hub.link.close(1006);
    await flush();
    for (const text of ["two", "three", "four"]) session.send(KEY, text);
    await flush();
    expect(session.state.sends[KEY]?.map((r) => [r.text, r.state.t])).toEqual([["one", "reconnecting"], ["two", "queued"], ["three", "queued"], ["four", "queued"]]);
    vi.advanceTimersByTime(1000);
    hub.ready();
    session.send(KEY, "as it returns");
    hub.link.frame(snapshot);
    session.send(KEY, "after");
    session.send(SHOP_KEY, "elsewhere");
    const calls = () => hub.link.sent.map((x) => x as { t: string; id: string; tool?: string; input: { text: string; clientRequestId: string } }).filter((c) => c.tool === "chat_send");
    // The hub at its worst: it runs a connection's calls side by side, so of those out at once the last is stored first.
    const done = new Set<string>();
    const stored = ["one"];
    for (let c = calls().at(-1); c !== undefined; c = calls().findLast((x) => !done.has(x.id))) {
      done.add(c.id);
      const { text, clientRequestId } = c.input;
      if (text === "elsewhere") {
        // It waited for none of the other chat's.
        expect(done.size).toBe(1);
        hub.link.frame({ t: "error", id: c.id, code: "forbidden", message: "No." });
      } else if (text === "three") hub.link.frame({ t: "error", id: c.id, code: "invalid", message: "No." });
      else {
        if (!stored.includes(text)) stored.push(text);
        hub.link.frame({ t: "result", id: c.id, output: { message: message(1 + stored.indexOf(text), text, { author: "human", clientRequestId: `key_1:${clientRequestId}` }) } });
      }
      await flush();
    }
    expect(stored).toEqual(["one", "two", "four", "as it returns", "after"]);
    expect(calls().filter((c) => c.input.text === "one")).toMatchObject([{ input: { clientRequestId: "c1" } }]);
    // Only the one an earlier call may have delivered says it goes again.
    expect(calls().filter((c) => "again" in c.input).map((c) => c.input)).toMatchObject([{ text: "one", again: true }]);
    expect(chatItems(session.state.chats[KEY]!, session.state.sends[KEY] ?? []).map((i) => [i.text, i.state]).at(-1)).toEqual(["three", "failed"]);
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

  describe("the chats list's line for a request", () => {
    const LATER = "2026-10-28T10:01:00Z";
    const bot = { title: "Use project_propose on fleetd", input: '{"title":"Garden","machineId":"m1","path":"/srv/garden","projectId":"garden"}', server: "fleetd", tool: "project_propose", action: "write" };
    const card = (state: string, made = false, updatedAt?: string) =>
      message(2, "", { item: { kind: "command_approval", requestId: "r1", machineId: "m1", state, ...(made ? { permission: { preview: bot } } : {}) } as unknown as NonNullable<ChatMessage["item"]>, ...(updatedAt === undefined ? {} : { updatedAt }) });
    const row = (session: Session) => lists(chatsState(session.state, false))?.chats.find((c) => c.key === KEY)?.preview;
    /** Answers the newest read of KEY's chat (the other chat is read with it at a snapshot). */
    const answer = async (hub: ReturnType<typeof fakeHub>, messages: ChatMessage[]) => {
      const calls = hub.sentOf("call").filter((c) => c.tool === "chat_history" && (c.input as { projectRef: { projectId: string } }).projectRef.projectId === "inbox");
      expect(calls.length).toBeGreaterThan(0);
      hub.link.frame({ t: "result", id: calls.at(-1)?.id, output: page(messages) });
      await flush();
      vi.advanceTimersByTime(100);
      await flush();
    };
    /** The link drops and comes back after too long for the events missed to be sent again. */
    const back = (hub: ReturnType<typeof fakeHub>) => {
      hub.link.close(1006);
      vi.advanceTimersByTime(1000);
      hub.ready();
      hub.link.frame({ ...snapshot, cursor: 100_000 });
    };
    const big = (seq: number) => ({ t: "event", seq, type: "chat.message", at: LATER, data: { projectRef: REF, messageId: "msg2", seq: 2, author: "lead", state: "final" } });

    it.each([false, true])("reads a card too big for its event again while its chat isn't open (opened before: %s)", async (held) => {
      const { hub, session } = setup();
      if (held) session.openChat(KEY);
      await answer(hub, [message(1, "Hi"), card("open", true)]);
      if (held) session.openChat(SHOP_KEY);
      expect(row(session)).toBe("Asks for your approval");
      hub.link.frame(big(3));
      await answer(hub, [message(1, "Hi"), card("ran", true, LATER)]);
      expect(row(session)).toBe("Created: Garden");
    });

    it.each([false, true])("goes back to the message before a command answered while the phone was away (its chat open: %s)", async (open) => {
      const { hub, session } = setup();
      if (open) session.openChat(KEY);
      await answer(hub, [message(1, "Hi"), card("open")]);
      expect(row(session)).toBe("Asks for your approval");
      back(hub);
      await answer(hub, [message(1, "Hi")]);
      expect(row(session)).toBe("Hi");
    });

    it("says how a proposed bot went when it was answered while the phone was away", async () => {
      const { hub, session } = setup();
      session.openChat(KEY);
      await answer(hub, [message(1, "Hi"), card("open", true)]);
      session.openChat(SHOP_KEY);
      back(hub);
      hub.answer("chat_history", page([]));
      await flush();
      await answer(hub, [message(1, "Hi"), card("denied", true, LATER)]);
      expect(row(session)).toBe("Declined: Garden");
    });

    it("says how a proposed bot went when its card never reached the held chat and an answered command came after it", async () => {
      const { hub, session } = setup();
      session.openChat(KEY);
      await answer(hub, [message(1, "Hi")]);
      session.openChat(SHOP_KEY);
      const command = (state: string, updatedAt?: string) =>
        message(3, "", { item: { kind: "command_approval", requestId: "r2", machineId: "m1", state } as unknown as NonNullable<ChatMessage["item"]>, ...(updatedAt === undefined ? {} : { updatedAt }) });
      hub.link.frame(big(3));
      await answer(hub, [message(1, "Hi"), card("open", true)]);
      hub.link.frame({ ...big(4), data: { ...big(4).data, messageId: "msg3", seq: 3, message: command("open") } });
      hub.link.frame(big(5));
      await answer(hub, [message(1, "Hi"), card("denied", true, LATER), command("open")]);
      hub.link.frame({ ...big(6), data: { ...big(6).data, messageId: "msg3", seq: 3, message: command("denied", LATER) } });
      await flush();
      expect(session.state.chats[KEY]?.messages.map((m) => m.seq)).toEqual([1, 3]);
      expect(row(session)).toBe("Declined: Garden");
    });

    it("keeps the news over an older copy that a slow read brings after it", async () => {
      const { hub, session } = setup();
      await answer(hub, [message(1, "Hi"), card("open", true)]);
      hub.link.frame(big(3));
      hub.link.frame({ ...big(4), data: { ...big(4).data, message: card("ran", true, "2026-10-28T10:02:00Z") } });
      await answer(hub, [message(1, "Hi"), card("approved", true, LATER)]);
      expect(row(session)).toBe("Created: Garden");
    });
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

  it("reads corpus with bounded concurrency, dedupes concurrent calls, reuses loaded chats, and emits one update", async () => {
    const hub = fakeHub();
    const projects = Array.from({ length: 10 }, (_, i) => project(`p${String(i)}`, `Bot ${String(i)}`));
    const session = new Session({ hub: "http://devbox:4790", key: "key_abc", transport: hub.transport });
    session.start();
    hub.ready();
    hub.link.frame({ t: "snapshot", cursor: 1, attention: [], machines: [], projects, chats: [] });
    await flush();

    // Mark p0 already loaded (no older pages) so readCorpus reuses it without calling chat_history.
    session.openChat("m1/p0");
    await flush();
    hub.answer("chat_history", { messages: [message(1, "already here", { projectRef: { machineId: "m1", projectId: "p0" } })], moreBefore: false, moreAfter: false, state: snapshot.chats[0] });
    await flush();

    const beforeIds = new Set(hub.sentOf("call").filter((c) => c.tool === "chat_history").map((c) => c.id));
    let notifications = 0;
    const unsub = session.subscribe(() => {
      notifications += 1;
    });

    const a = session.readCorpus();
    const b = session.readCorpus();
    expect(b).toBe(a);
    await flush();

    // 9 remaining projects (p1..p9), bounded to 6 in flight at once.
    const firstWave = hub.sentOf("call").filter((c) => c.tool === "chat_history" && !beforeIds.has(c.id));
    expect(firstWave).toHaveLength(6);
    expect(firstWave.some((c) => (c.input as { projectRef: { projectId: string } }).projectRef.projectId === "p0")).toBe(false);

    for (const c of firstWave) {
      beforeIds.add(c.id);
      const pid = (c.input as { projectRef: { projectId: string } }).projectRef.projectId;
      hub.link.frame({ t: "result", id: c.id, output: page([message(1, `msg-${pid}`, { projectRef: { machineId: "m1", projectId: pid } })]) });
    }
    await flush();

    const secondWave = hub.sentOf("call").filter((c) => c.tool === "chat_history" && !beforeIds.has(c.id));
    expect(secondWave).toHaveLength(3);
    expect(notifications).toBe(0);
    for (const c of secondWave) {
      const pid = (c.input as { projectRef: { projectId: string } }).projectRef.projectId;
      hub.link.frame({ t: "result", id: c.id, output: page([message(1, `msg-${pid}`, { projectRef: { machineId: "m1", projectId: pid } })]) });
    }
    await a;
    unsub();

    expect(notifications).toBe(1);
    expect(Object.keys(session.state.corpus)).toHaveLength(10);
    expect(session.state.corpus["m1/p0"]?.[0]?.text).toBe("already here");
    session.stop();
  });

  it("fetches chat history instead of reusing a loaded chat that has missing sequences", async () => {
    const hub = fakeHub();
    const p = project("inbox", "Ada");
    const session = new Session({ hub: "http://devbox:4790", key: "key_abc", transport: hub.transport });
    session.start();
    hub.ready();
    hub.link.frame({ t: "snapshot", cursor: 1, attention: [], machines: [], projects: [p], chats: [] });
    await flush();

    session.openChat(KEY);
    await flush();
    hub.answer("chat_history", { messages: [message(1, "hi")], moreBefore: false, moreAfter: false, state: snapshot.chats[0] });
    await flush();
    session.leaveChat(KEY);
    hub.link.frame({ t: "event", seq: 2, type: "chat.message", at: new Date().toISOString(), data: { projectRef: { machineId: "m1", projectId: "inbox" }, messageId: "msg2", seq: 2, author: "lead", state: "final" } });
    await flush();
    expect(session.state.chats[KEY]?.missing).toEqual([2]);

    const before = hub.sentOf("call").filter((c) => c.tool === "chat_history").length;
    const run = session.readCorpus();
    await flush();
    expect(hub.sentOf("call").filter((c) => c.tool === "chat_history").length).toBe(before + 1);
    hub.answer("chat_history", page([message(1, "hi"), message(2, "long reply")]));
    await run;
    expect(session.state.corpus[KEY]?.map((m) => m.seq)).toEqual([1, 2]);
    session.stop();
  });

  it("retries readCorpus when a resync snapshot arrives mid-flight", async () => {
    const hub = fakeHub();
    const p = project("inbox", "Ada");
    const session = new Session({ hub: "http://devbox:4790", key: "key_abc", transport: hub.transport });
    session.start();
    hub.ready();
    const snap = { t: "snapshot" as const, cursor: 1, attention: [], machines: [], projects: [p], chats: [] };
    hub.link.frame(snap);
    await flush();

    const run = session.readCorpus();
    await flush();
    const first = hub.sentOf("call").filter((c) => c.tool === "chat_history" && (c.input as { limit?: number }).limit === 50).at(-1)!;
    hub.link.frame({ ...snap, cursor: 2 });
    hub.link.frame({ t: "result", id: first.id, output: page([message(1, "old")]) });
    await flush();

    const retry = hub.sentOf("call").filter((c) => c.tool === "chat_history" && (c.input as { limit?: number }).limit === 50).at(-1)!;
    expect(retry.id).not.toBe(first.id);
    hub.link.frame({ t: "result", id: retry.id, output: page([message(1, "new")]) });
    await run;
    expect(session.state.corpus[KEY]?.[0]?.text).toBe("new");
    session.stop();
  });

  it("prioritizes chat_history for the open chat before deferred background reads on cold snapshot", async () => {
    const hub = fakeHub();
    const p1 = project("inbox", "Ada");
    const p2 = project("shop", "Shop");
    const session = new Session({ hub: "http://devbox:4790", key: "key_abc", transport: hub.transport });
    session.openChat(KEY);
    session.start();
    hub.ready();
    const beforeSnapshot = hub.sentOf("call").length;
    hub.link.frame({ t: "snapshot", cursor: 1, attention: [], machines: [], projects: [p1, p2], chats: [] });
    await flush();

    // Before chat_history answers, only chat_history for the active chat and requests_list are sent;
    // heavy background reads (status_get, orders_board, chat_message_pins, screens) wait for chat_history.
    const earlyTools = hub.sentOf("call").slice(beforeSnapshot).map((c) => c.tool);
    expect(earlyTools[0]).toBe("chat_history");
    expect(earlyTools).not.toContain("orders_board");
    expect(earlyTools).not.toContain("status_get");

    hub.answer("chat_history", page([message(1, "opened fast")]));
    await flush();
    const afterTools = hub.sentOf("call").map((c) => c.tool);
    expect(afterTools).toContain("status_get");
    expect(afterTools).toContain("orders_board");
    session.stop();
  });

  it("batches latest/screens updates and preserves state identity on identical status payloads", () => {
    const m1 = message(1, "one");
    const s0 = initial({ phase: "live", hub: "http://devbox:4790", protocol: 1 });
    const s1 = reduce(s0, { t: "latest_batch", entries: { [KEY]: [m1] } });
    expect(s1.latest[KEY]).toEqual([m1]);

    const rows = [
      { projectRef: REF, blocked: { reason: "limit", detail: "usage", at: AT } },
    ] as unknown as Extract<Parameters<typeof reduce>[1], { t: "status" }>["rows"];
    const s2 = reduce(s1, { t: "status", rows });
    const s3 = reduce(s2, { t: "status", rows: structuredClone(rows) });
    expect(s3).toBe(s2);
  });

  it("remembers each chat's scroll place across switches and falls back to anchorId when trimmed or shifted", async () => {
    const { hub, session } = setup();
    const makeMsgs = (prefix: string, from: number, to: number, projectRef = REF) =>
      Array.from({ length: to - from + 1 }, (_, i) =>
        message(from + i, `msg ${from + i}`, { messageId: `${prefix}-${from + i}`, projectRef }),
      );

    // Load 200 messages in KEY (two pages: 101..200 then older 1..100).
    session.openChat(KEY);
    hub.answer("chat_history", { ...page(makeMsgs("a", 101, 200)), moreBefore: true });
    await flush();
    expect(session.state.chats[KEY]?.messages.length).toBe(100);

    const older = session.loadOlder(KEY);
    hub.answer("chat_history", { ...page(makeMsgs("a", 1, 100)), moreBefore: false });
    await older;
    await flush();
    expect(session.state.chats[KEY]?.messages.length).toBe(200);

    // 1. Scrolled to seq 150 (within newest 120): intact & unshifted across switch -> instant { at }.
    session.scrolledTo(KEY, { offset: 640, rows: 14, oldestSeq: 150, anchorId: "a-150", edge: 42, newestSeq: 200 });
    expect(session.scrollPlace(KEY)).toEqual({ at: { offset: 640, rows: 14 } });

    session.openChat(SHOP_KEY);
    hub.answer("chat_history", page(makeMsgs("s", 1, 20, { machineId: "m1", projectId: "shop" })));
    await flush();
    expect(session.scrollPlace(SHOP_KEY)).toBeUndefined();
    // Switching away trimmed KEY to 120 messages (81..200), which still includes seq 150 and newestSeq 200.
    expect(session.state.chats[KEY]?.messages[0]?.seq).toBe(81);
    expect(session.scrollPlace(KEY)).toEqual({ at: { offset: 640, rows: 14 } });

    // 2. New message arrives in KEY while away (seq 201): pixel offset from bottom shifted -> falls back to restoreId + edge.
    hub.link.frame({
      t: "event",
      seq: 20,
      at: AT,
      type: "chat.message",
      data: { projectRef: REF, message: message(201, "new", { messageId: "a-201" }) },
    });
    expect(session.scrollPlace(KEY)).toEqual({ restoreId: "a-150", edge: 42, fallbackOffset: 640 });

    // 3. Scrolled far back to seq 40 in a 200+ message chat, switch away (trimmed to newest 120): falls back to restoreId "a-40".
    session.openChat(KEY);
    hub.answer("chat_history", { ...page(makeMsgs("a", 102, 201)), moreBefore: true });
    await flush();
    const older2 = session.loadOlder(KEY);
    hub.answer("chat_history", { ...page(makeMsgs("a", 1, 101)), moreBefore: false });
    await older2;
    await flush();
    session.scrolledTo(KEY, { offset: 3200, rows: 160, oldestSeq: 40, anchorId: "a-40", edge: -180, newestSeq: 201 });
    session.openChat(SHOP_KEY);
    expect(session.state.chats[KEY]?.messages[0]?.seq).toBeGreaterThan(40);
    expect(session.scrollPlace(KEY)).toEqual({ restoreId: "a-40", edge: -180, fallbackOffset: 3200 });

    // 3b. Streaming reply at the newest end grows while away (same seq 202, longer text / finalized): restores by anchor + edge, not stale offset.
    session.openChat(KEY);
    hub.link.frame({
      t: "event",
      seq: 21,
      at: AT,
      type: "chat.message",
      data: { projectRef: REF, message: message(202, "start", { messageId: "a-202", state: "streaming" }) },
    });
    session.scrolledTo(KEY, { offset: 900, rows: 18, oldestSeq: 180, anchorId: "a-180", edge: -24, newestSeq: 202 });
    session.openChat(SHOP_KEY);
    hub.link.frame({
      t: "event",
      seq: 22,
      at: AT,
      type: "chat.message",
      data: { projectRef: REF, message: message(202, "grew much longer while streaming", { messageId: "a-202", state: "final" }) },
    });
    expect(session.scrollPlace(KEY)).toEqual({ restoreId: "a-180", edge: -24, fallbackOffset: 900 });

    // 4. Scrolling back to the newest end clears the saved place.
    session.openChat(KEY);
    session.scrolledTo(KEY, { offset: 0, rows: 0 });
    expect(session.scrollPlace(KEY)).toBeUndefined();
    session.stop();
  });

  it("preserves reading place across trims, FarWindow jumps, failed jumps, and tall final replies", async () => {
    const { hub, session } = setup();
    const msgs = (start: number, count: number) => Array.from({ length: count }, (_, i) => message(start + i, "a"));
    const away = (s: Session, key: string) => {
      s.openChat(SHOP_KEY);
      s.leaveChat(key);
      s.closeWindow(key);
    };

    // 1. FarWindow opened from search/pin: unmount calls leaveChat + closeWindow after switching away -> keeps msg35.
    session.openChat(KEY);
    hub.answer("chat_history", { ...page(msgs(151, 50)), moreBefore: true, state: { ...snapshot.chats[0], lastSeq: 200 } });
    await flush();
    const around = session.openAround(KEY, "msg40");
    hub.answer("chat_history", { ...page(msgs(15, 50)), moreBefore: true, moreAfter: true });
    await around;
    session.scrolledTo(KEY, { offset: 1500, windowed: true, newestSeq: 200 });
    session.scrolledTo(KEY, { rows: 30, oldestSeq: 35, anchorId: "msg35", windowed: true, newestSeq: 200 });
    expect(session.scrollPlace(KEY)).toEqual({ restoreId: "msg35" });

    away(session, KEY);
    expect(session.scrollPlace(KEY)).toEqual({ restoreId: "msg35" });

    // A failed jump to another pin while in FarWindow msg35 does not wipe msg35.
    session.openChat(KEY);
    const badJumpFromFar = session.openAround(KEY, "msg10");
    hub.fail("chat_history", "unavailable", "busy");
    await badJumpFromFar;
    session.closeWindow(KEY);
    expect(session.scrollPlace(KEY)).toEqual({ restoreId: "msg35" });

    // Reopening FarWindow msg35 and explicitly closing it (Back to newest) clears the saved window place.
    const reopenAround = session.openAround(KEY, "msg35");
    hub.answer("chat_history", { ...page(msgs(15, 50)), moreBefore: true, moreAfter: true });
    await reopenAround;
    session.closeWindow(KEY);
    expect(session.scrollPlace(KEY)).toBeUndefined();

    // A failed jump to an older pin while scrolled up in normal history preserves the reading position.
    session.scrolledTo(KEY, { offset: 640, newestSeq: 200, windowed: false });
    session.scrolledTo(KEY, { rows: 16, oldestSeq: 185, anchorId: "msg185", newestSeq: 200, windowed: false });
    expect(session.scrollPlace(KEY)).toEqual({ at: { offset: 640, rows: 16 } });
    const badJump = session.openAround(KEY, "msg40");
    hub.fail("chat_history", "unavailable", "busy");
    await badJump;
    session.closeWindow(KEY);
    away(session, KEY);
    expect(session.scrollPlace(KEY)).toEqual({ at: { offset: 640, rows: 16 } });

    // An in-flight jump cancelled by switching bots before chat_history answers also keeps the reading position.
    session.openChat(KEY);
    const inflight = session.openAround(KEY, "msg40");
    away(session, KEY);
    hub.answer("chat_history", { ...page(msgs(15, 50)), moreBefore: true, moreAfter: true });
    await inflight;
    expect(session.scrollPlace(KEY)).toEqual({ at: { offset: 640, rows: 16 } });
    session.stop();

    // 2. Tall final reply across trim (121 -> 120), without viewability rows (pure offset) and with failed jump.
    const { hub: hub2, session: s2 } = setup();
    s2.openChat(KEY);
    for (const end of [150, 100, 50]) {
      const load = end === 150 ? undefined : s2.loadOlder(KEY);
      hub2.answer("chat_history", { ...page(msgs(end - 49, 50)), moreBefore: end > 50, state: { ...snapshot.chats[0], lastSeq: 150 } });
      await load;
      await flush();
    }
    s2.scrolledTo(KEY, { offset: 0, newestSeq: 150 });
    away(s2, KEY);
    hub2.link.frame({
      t: "event",
      seq: 20,
      at: AT,
      type: "chat.message",
      data: { projectRef: REF, message: message(151, "Long reply.\n".repeat(100)) },
    });
    s2.openChat(KEY);
    expect(s2.state.chats[KEY]?.messages.length).toBe(121);
    s2.scrolledTo(KEY, { offset: 500, newestSeq: 151, windowed: false });
    expect(s2.scrollPlace(KEY)).toEqual({ at: { offset: 500, rows: 0 } });
    // Switching away trims unrelated oldest message 31 -> 32; tall reply 151 is still intact at offset 500.
    away(s2, KEY);
    expect(s2.state.chats[KEY]?.messages.length).toBe(120);
    expect(s2.state.chats[KEY]?.messages[0]?.seq).toBe(32);
    expect(s2.scrollPlace(KEY)).toEqual({ at: { offset: 500, rows: 0 } });

    // Failed jump while scrolled into that tall final reply preserves offset 500 across the next switch.
    s2.openChat(KEY);
    const tallFail = s2.openAround(KEY, "msg10");
    hub2.fail("chat_history", "unavailable", "busy");
    await tallFail;
    s2.closeWindow(KEY);
    away(s2, KEY);
    expect(s2.scrollPlace(KEY)).toEqual({ at: { offset: 500, rows: 0 } });

    // 3. Tall final reply with geometry edge recorded when scrolled to 500:
    // survives both trim (instant { at }) and a newer reply arriving while away (fallback { restoreId: "msg151", edge }).
    s2.openChat(KEY);
    s2.scrolledTo(KEY, { offset: 500, rows: 1, oldestSeq: 151, anchorId: "msg151", edge: -420, newestSeq: 151, windowed: false });
    away(s2, KEY);
    expect(s2.scrollPlace(KEY)).toEqual({ at: { offset: 500, rows: 1 } });
    hub2.link.frame({
      t: "event",
      seq: 21,
      at: AT,
      type: "chat.message",
      data: { projectRef: REF, message: message(152, "follow-up") },
    });
    expect(s2.scrollPlace(KEY)).toEqual({ restoreId: "msg151", edge: -420, fallbackOffset: 500 });

    s2.stop();
  });
});

describe("a bot someone deletes while its chat is open", () => {
  it("is held by who did it, which the machine's own removal after doesn't take back", () => {
    const { hub, session } = setup();
    const ada = { personId: "p_ada", name: "Ada" };
    hub.link.frame({ t: "event", seq: 2, at: AT, type: "project.removed", ...REF, summary: "", data: { title: "Shop", by: ada } });
    hub.link.frame({ t: "event", seq: 3, at: AT, type: "project.removed", ...REF, summary: "", data: { title: "Shop" } });
    expect(session.state.deletedBy?.[KEY]).toEqual({ ...ada, bot: "Shop" });
    expect(deletedWords(session.state.deletedBy?.[KEY], "p_max")).toBe("Ada deleted this bot");
  });
});

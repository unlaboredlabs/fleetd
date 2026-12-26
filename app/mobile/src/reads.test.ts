// How far each chat was read, shared with the person's other devices through a stand-in hub, and what the phone's list
// and its icon's number make of it: the same answer, for the same chats, as the desktop, the hub and fleetd cloud
// (chatUnseenCases.ts). The hub counts the phone's number from what the phone told it, so these count it the same way.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { countsOnIcon } from "../../desktop/src/shared/chatUnseen";
import { PHONE_CASES, UNSEEN_CASES, type UnseenCase } from "../../desktop/src/shared/chatUnseenCases";
import type { ChatMessage, ProjectChatState, ProjectSummary } from "./desktop";
import { fakeHub } from "./hub/fake";
import { chatList } from "./lists";
import { noPrefs, ownReadStore, parsePrefs, reducePrefs, unreadCount, type Prefs, type PrefsAction } from "./prefs";
import { chatsFor, type PushDeps } from "./push";
import { readOwner } from "./reads";
import { keyPairOf } from "./seal";
import { Session } from "./session";

const AT = "2026-12-23T10:00:00Z";
const ME = "pr_ada";
const ref = (id: string) => ({ machineId: "devbox", projectId: id });
const key = (id: string) => `devbox/${id}`;

interface Bot {
  readonly id: string;
  readonly lastSeq: number;
  readonly question?: boolean;
  readonly card?: "mine" | "theirs";
  readonly archived?: boolean;
}

const project = (b: Bot): ProjectSummary => ({
  ...ref(b.id),
  title: b.id,
  repos: [],
  lastActivityAt: AT,
  threads: { running: 0, waiting: 0, failed: 0, idle: 0 },
  workspaceRoot: `/srv/${b.id}`,
  ...(b.archived === true ? { archivedAt: AT } : {}),
});
const chat = (b: Bot): ProjectChatState => {
  const who = b.card === undefined ? undefined : b.card === "mine" ? ME : "pr_bob";
  return {
    projectRef: ref(b.id),
    lastSeq: b.lastSeq,
    leadWorking: false,
    needsYou: b.question === true || b.card !== undefined,
    ...(who === undefined ? {} : { needsYouFor: [who], openItems: [{ kind: "secret", messageId: `m_${b.id}`, for: who }] as unknown as NonNullable<ProjectChatState["openItems"]> }),
  };
};

/** One phone's prefs, as prefsStore.ts keeps them. */
const phonePrefs = (start: Partial<Prefs> = {}) => {
  let prefs: Prefs = { ...noPrefs, ...start };
  const listeners = new Set<(now: Prefs, was: Prefs) => void>();
  const dispatch = (a: PrefsAction) => {
    const was = prefs;
    // As it comes back from disk.
    prefs = parsePrefs(JSON.parse(JSON.stringify(reducePrefs(prefs, a))));
    for (const l of listeners) l(prefs, was);
  };
  const onPrefs = (l: (now: Prefs, was: Prefs) => void) => {
    listeners.add(l);
    return () => listeners.delete(l);
  };
  const storeFor = (owner: string) => ownReadStore(() => prefs, dispatch, onPrefs, owner);
  return { get: () => prefs, dispatch, storeFor, store: storeFor("") };
};

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** The phone on a hub with these bots, once the hub said who the person is and answered for their marks. */
const open = async (bots: readonly Bot[], prefs: ReturnType<typeof phonePrefs>, onHub: Readonly<Record<string, number>> | "from before the marks" = {}, reads = prefs.store, features?: string[]) => {
  const hub = fakeHub();
  const session = new Session({ hub: "http://devbox:4790", key: "key_abc", transport: hub.transport, reads });
  session.start();
  hub.ready(features);
  /** The chats the hub keeps marked unread by hand, where it does. */
  const byHand = new Set<string>();
  const marks = new Map(Object.entries(onHub === "from before the marks" ? {} : onHub));
  const snapshot = (now: readonly Bot[]) => hub.link.frame({ t: "snapshot", cursor: 1, projects: now.map(project), tasks: [], chats: now.map(chat) });
  const answerReads = async () => {
    if (onHub === "from before the marks") hub.fail("chat_reads_get", "not_found", "no such tool");
    else hub.answer("chat_reads_get", { reads: [...marks].map(([id, seq]) => ({ projectRef: ref(id), seq, ...(byHand.has(id) ? { unread: true } : {}) })) });
    await flush();
  };
  hub.answer("hub_info", { me: { personId: ME, name: "Ada" }, admin: false });
  snapshot(bots);
  await flush();
  await answerReads();
  const sets = () => hub.links.flatMap((l) => l.sent).filter((m) => m.t === "call" && m.tool === "chat_reads_set") as Array<{ input: { reads: Array<{ projectRef: { projectId: string }; seq: number; unread?: boolean }> } }>;
  /** The hub takes the newest chat_reads_set, forward only. */
  const take = async () => {
    const { reads } = sets().at(-1)!.input;
    for (const { projectRef: { projectId: id }, seq, unread } of reads) {
      if (unread ?? (byHand.has(id) && seq <= (marks.get(id) ?? -1))) byHand.add(id);
      else byHand.delete(id);
      marks.set(id, Math.max(seq, marks.get(id) ?? -1));
    }
    hub.answer("chat_reads_set", { reads: reads.map((r) => ({ projectRef: r.projectRef, seq: marks.get(r.projectRef.projectId)! })) });
    await flush();
  };
  const rows = () => [...(chatList(session.state, prefs.get(), "all") ?? []), ...(chatList(session.state, prefs.get(), "archived") ?? [])];
  /** The icon's number as the hub counts it, from the marks it holds and what this phone says of its chats. */
  const number = (hidden: readonly string[] = []) => {
    const said = chatsFor(prefs.get(), (k) => session.state.projects?.[k] !== undefined);
    const has = (list: typeof said.muted, id: string) => list.some((r) => r.projectId === id);
    return Object.entries(session.state.chatStates).filter(([k, c]) => {
      const id = c.projectRef.projectId;
      const quiet = session.state.projects?.[k]?.archivedAt !== undefined || hidden.includes(id) || has(said.muted, id);
      return countsOnIcon(c, { me: ME, seen: marks.get(id), quiet, markedUnread: byHand.has(id) || has(said.unread, id) });
    }).length;
  };
  /** Another device of theirs moved a mark: the hub says so, and answers with what it holds. */
  const elsewhere = async () => {
    hub.link.frame({ t: "event", seq: ++events, at: AT, type: "chat.reads", data: { personId: ME } });
    await answerReads();
  };
  return { hub, session, marks, byHand, sets, take, rows, number, snapshot, answerReads, elsewhere };
};

const message = (id: string, seq: number, extra: Partial<ChatMessage> = {}): ChatMessage => ({ messageId: `m_${id}_${String(seq)}`, projectRef: ref(id), seq, author: "lead", text: "Done.", state: "final", createdAt: AT, ...extra });
let events = 10;
const says = (m: ChatMessage) => ({ t: "event", seq: ++events, at: AT, type: "chat.message", data: { projectRef: m.projectRef, seq: m.seq, messageId: m.messageId, author: m.author, state: m.state, message: m } });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("the shared cases", () => {
  const cases = [...UNSEEN_CASES, ...PHONE_CASES];
  const id = (i: number) => `bot${String(i)}`;
  const seenOf = (c: UnseenCase) => (c.seen === "none known" ? undefined : c.seen === "all" ? c.messages : c.messages - 1);
  const bots = cases.map((c, i): Bot => ({ id: id(i), lastSeq: c.messages, ...(c.question === undefined ? {} : { question: c.question }), ...(c.card === undefined ? {} : { card: c.card }), ...(c.archived === undefined ? {} : { archived: c.archived }) }));
  const of = (pick: (c: UnseenCase) => boolean | undefined) => cases.flatMap((c, i) => (pick(c) === true ? [key(id(i))] : []));

  it("each add one to the icon or not, and the list marks each that does", async () => {
    const prefs = phonePrefs({ muted: of((c) => c.muted), unread: of((c) => c.markedUnread), unreadPending: of((c) => c.markedUnread) });
    // What was seen, half of it known to the hub alone and half to this phone alone: the two meet.
    const seen = cases.flatMap((c, i) => (seenOf(c) === undefined ? [] : [[i, seenOf(c)!] as const]));
    for (const [i, seq] of seen) if (i % 2 === 1) prefs.dispatch({ t: "reads", marks: { [key(id(i))]: seq } });
    const phone = await open(bots, prefs, Object.fromEntries(seen.filter(([i]) => i % 2 === 0).map(([i, seq]) => [id(i), seq])));
    await vi.advanceTimersByTimeAsync(1_000);
    await phone.take();

    const hidden = cases.flatMap((c, i) => (c.hidden === true ? [id(i)] : []));
    expect(phone.number(hidden)).toBe(cases.filter((c) => c.counts).length);

    const all = phone.rows();
    for (const [i, c] of cases.entries()) {
      const row = all.find((r) => r.key === key(id(i)))!;
      const marked = row.unread > 0 || row.markedUnread;
      // A quiet one's new messages show in the list, and don't count.
      const quiet = c.hidden === true || c.muted === true || c.archived === true;
      expect((marked && !quiet) || c.card === "mine", c.name).toBe(c.counts);
      // A bot with a card is never only under Archived, where nobody would find it.
      expect(chatList(phone.session.state, prefs.get(), "archived")!.some((r) => r.key === row.key), c.name).toBe(c.archived === true && c.card !== "mine");
      if (c.card === "mine") expect(row.waiting, c.name).toBeDefined();
    }
  });
});

describe("read marks", () => {
  it("send what was read here in one call a moment later, and only what the hub lacks", async () => {
    const prefs = phonePrefs({ read: { [key("ada")]: 1, [key("shop")]: 1 } });
    const phone = await open([{ id: "ada", lastSeq: 5 }, { id: "shop", lastSeq: 3 }], prefs, { ada: 1, shop: 1 });
    expect(phone.number()).toBe(2);
    for (let seq = 2; seq <= 5; seq++) prefs.dispatch({ t: "read", key: key("ada"), seq });
    prefs.dispatch({ t: "read", key: key("shop"), seq: 3 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(phone.sets().map((m) => m.input.reads)).toEqual([[{ projectRef: ref("ada"), seq: 5 }, { projectRef: ref("shop"), seq: 3 }]]);
    await phone.take();
    expect(phone.number()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(phone.sets()).toHaveLength(1);
  });

  it("go at once as the app goes behind, before the icon's number is asked for", async () => {
    const prefs = phonePrefs({ read: { [key("ada")]: 1 } });
    const phone = await open([{ id: "ada", lastSeq: 2 }], prefs, { ada: 1 });
    prefs.dispatch({ t: "read", key: key("ada"), seq: 2 });
    const said: unknown[] = [];
    await phone.session.sendReads(((tool: string, input: unknown) => {
      said.push([tool, input]);
      return Promise.resolve({ ok: true, output: { reads: [{ projectRef: ref("ada"), seq: 2 }] } });
    }) as Parameters<Session["sendReads"]>[0]);
    expect(said).toEqual([["chat_reads_set", { reads: [{ projectRef: ref("ada"), seq: 2 }] }]]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(phone.sets()).toEqual([]);
  });

  it("take over what another device read, never moving back, and leave a chat marked unread by hand so", async () => {
    const prefs = phonePrefs({ read: { [key("ada")]: 1, [key("shop")]: 4 }, unread: [key("ada")], unreadPending: [key("ada")] });
    const phone = await open([{ id: "ada", lastSeq: 3 }, { id: "shop", lastSeq: 4 }], prefs, { ada: 1, shop: 4 });
    phone.marks.set("ada", 3).set("shop", 2);
    await phone.elsewhere();
    expect(prefs.get().read).toEqual({ [key("ada")]: 3, [key("shop")]: 4 });
    expect(phone.rows().map((r) => [r.key, r.unread, r.markedUnread])).toEqual(expect.arrayContaining([[key("ada"), 0, true], [key("shop"), 0, false]]));
    // The phone's number says so too, until it is opened here.
    phone.marks.set("shop", 4);
    expect(phone.number()).toBe(1);
    prefs.dispatch({ t: "read", key: key("ada"), seq: 3 });
    expect(phone.number()).toBe(0);
  });

  it("are read up to what the person wrote on another device, not up to a teammate's", async () => {
    const prefs = phonePrefs({ read: { [key("ada")]: 1, [key("shop")]: 1 } });
    const phone = await open([{ id: "ada", lastSeq: 1 }, { id: "shop", lastSeq: 1 }], prefs, { ada: 1, shop: 1 });
    phone.hub.link.frame(says(message("ada", 2, { author: "human", person: { personId: ME, name: "Ada" } })));
    phone.hub.link.frame(says(message("shop", 2, { author: "human", person: { personId: "pr_bob", name: "Bob" } })));
    expect(prefs.get().read).toEqual({ [key("ada")]: 2, [key("shop")]: 1 });
    expect(Object.fromEntries(phone.rows().map((r) => [r.key, r.unread]))).toEqual({ [key("ada")]: 0, [key("shop")]: 1 });
  });

  it("after an update: this phone's own go up, the rest start read, and only what comes next is unread", async () => {
    const prefs = phonePrefs({ read: { [key("ada")]: 3 } });
    const phone = await open([{ id: "ada", lastSeq: 5, question: true }, { id: "shop", lastSeq: 40, question: true }, { id: "new", lastSeq: 0 }], prefs);
    await vi.advanceTimersByTimeAsync(1_000);
    await phone.take();
    expect(Object.fromEntries(phone.marks)).toEqual({ ada: 3, shop: 40, new: 0 });
    expect(phone.number()).toBe(1);
    phone.hub.link.frame(says(message("shop", 41)));
    expect(phone.number()).toBe(2);
    expect(phone.rows().find((r) => r.key === key("shop"))?.unread).toBe(1);
  });

  it("don't start a chat read before the hub has said whether another device has read it", async () => {
    const prefs = phonePrefs();
    const hub = fakeHub();
    const session = new Session({ hub: "http://devbox:4790", key: "key_abc", transport: hub.transport, reads: prefs.store });
    session.start();
    hub.ready();
    hub.link.frame({ t: "snapshot", cursor: 1, projects: [project({ id: "ada", lastSeq: 5 })], tasks: [], chats: [chat({ id: "ada", lastSeq: 5 })] });
    await flush();
    expect(prefs.get().read).toEqual({});
    hub.answer("chat_reads_get", { reads: [{ projectRef: ref("ada"), seq: 3 }] });
    await flush();
    expect(prefs.get().read).toEqual({ [key("ada")]: 3 });
    session.stop();
  });

  it("stay on this phone with a hub from before them, as today", async () => {
    const prefs = phonePrefs({ read: { [key("ada")]: 1 } });
    const phone = await open([{ id: "ada", lastSeq: 2 }, { id: "shop", lastSeq: 7 }], prefs, "from before the marks");
    expect(prefs.get().read).toEqual({ [key("ada")]: 1, [key("shop")]: 7 });
    expect(phone.rows().find((r) => r.key === key("ada"))?.unread).toBe(1);
    prefs.dispatch({ t: "read", key: key("ada"), seq: 2 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(phone.sets()).toEqual([]);
  });
});

describe("a chat marked unread by hand", () => {
  const bots: readonly Bot[] = [{ id: "ada", lastSeq: 3 }, { id: "shop", lastSeq: 4 }];
  const all = { ada: 3, shop: 4 };
  const start = (prefs: ReturnType<typeof phonePrefs>) => open(bots, prefs, all, prefs.store, ["chat_unread"]);
  const marked = (phone: Awaited<ReturnType<typeof start>>) => phone.rows().filter((r) => r.markedUnread).map((r) => r.key);

  it("here is so on every device, until it is opened on this one or another", async () => {
    const prefs = phonePrefs();
    const phone = await start(prefs);
    prefs.dispatch({ t: "unread", key: key("ada") });
    expect(marked(phone)).toEqual([key("ada")]);
    // Before the hub has it, the phone says so for its icon; after, the hub counts it itself.
    expect(chatsFor(prefs.get(), () => true).unread).toEqual([ref("ada")]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(phone.sets().at(-1)?.input.reads).toEqual([{ projectRef: ref("ada"), seq: 3, unread: true }]);
    await phone.take();
    expect([...phone.byHand]).toEqual(["ada"]);
    expect(chatsFor(prefs.get(), () => true).unread).toEqual([]);
    expect(phone.number()).toBe(1);

    prefs.dispatch({ t: "read", key: key("ada"), seq: 3 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(phone.sets().at(-1)?.input.reads).toEqual([{ projectRef: ref("ada"), seq: 3, unread: false }]);
    await phone.take();
    expect([phone.byHand.size, phone.number()]).toEqual([0, 0]);

    phone.byHand.add("shop");
    await phone.elsewhere();
    expect(marked(phone)).toEqual([key("shop")]);
    phone.byHand.clear();
    await phone.elsewhere();
    expect(marked(phone)).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(phone.sets()).toHaveLength(2);
  });

  it("offline goes up once back, and isn't undone by what the hub said before it had it", async () => {
    const prefs = phonePrefs();
    const phone = await start(prefs);
    phone.hub.link.close(1006);
    prefs.dispatch({ t: "unread", key: key("ada") });
    await vi.advanceTimersByTimeAsync(5_000);
    phone.hub.ready(["chat_unread"]);
    phone.snapshot(bots);
    await flush();
    await phone.answerReads();
    expect(marked(phone)).toEqual([key("ada")]);
    await vi.advanceTimersByTimeAsync(1_000);
    await phone.take();
    expect([...phone.byHand]).toEqual(["ada"]);
  });

  it("while this phone was away, on another device, is so once back, and so is one opened there", async () => {
    const prefs = phonePrefs();
    const phone = await start(prefs);
    phone.byHand.add("ada");
    await phone.elsewhere();
    phone.hub.link.close(1006);
    phone.byHand.delete("ada");
    phone.byHand.add("shop");
    await vi.advanceTimersByTimeAsync(5_000);
    phone.hub.ready(["chat_unread"]);
    phone.snapshot(bots);
    await flush();
    await phone.answerReads();
    expect(marked(phone)).toEqual([key("shop")]);
  });

  it("by an older build goes up after the update, and stays on the phone with an older hub", async () => {
    const before = parsePrefs({ readOwner: "", read: { [key("ada")]: 3, [key("shop")]: 4 }, unread: [key("ada")] });
    const updated = await start(phonePrefs(before));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updated.sets().at(-1)?.input.reads).toEqual([{ projectRef: ref("ada"), seq: 3, unread: true }]);

    const prefs = phonePrefs(before);
    const old = await open(bots, prefs, all);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(old.sets()).toEqual([]);
    await old.elsewhere();
    expect(old.rows().filter((r) => r.markedUnread).map((r) => r.key)).toEqual([key("ada")]);
    expect(chatsFor(prefs.get(), () => true).unread).toEqual([ref("ada")]);
  });

  it("is read once this person writes in it on another device", async () => {
    const prefs = phonePrefs();
    const phone = await start(prefs);
    phone.byHand.add("ada");
    await phone.elsewhere();
    phone.hub.link.frame(says(message("ada", 4, { author: "human", person: { personId: ME, name: "Ada" } })));
    phone.byHand.clear();
    phone.marks.set("ada", 4);
    await phone.answerReads();
    expect(marked(phone)).toEqual([]);
  });
});

it("starts the count after anyone's own message only while it isn't known who the person is", () => {
  const read = { ...noPrefs, read: { [key("ada")]: 1 } };
  const bob = message("ada", 2, { author: "human", person: { personId: "pr_bob", name: "Bob" } });
  expect(unreadCount(read, key("ada"), 3, [bob, message("ada", 3)], undefined)).toBe(1);
  expect(unreadCount(read, key("ada"), 3, [bob, message("ada", 3)], ME)).toBe(2);
});

it("the phone registers once the hub's list came, with its muted and unread chats of that hub and no other hub's", async () => {
  const hub = fakeHub();
  const prefs = { ...noPrefs, muted: [key("ada"), "elsewhere/secret"], unread: ["elsewhere/plan", key("shop")], unreadPending: ["elsewhere/plan", key("shop")] };
  const push: PushDeps = {
    platform: "ios",
    deviceName: "Ada's iPhone",
    keys: async () => keyPairOf(new Uint8Array(32).fill(7)),
    token: async () => "a1b2c3",
    onToken: () => () => undefined,
    saveDevice: async () => undefined,
    loadDevice: async () => null,
    chats: () => chatsFor(prefs, (k) => session.state.projects?.[k] !== undefined),
  };
  // As after a switch of workspace: nothing kept of this one's list.
  const session = new Session({ hub: "http://devbox:4790", key: "key_abc", transport: hub.transport, push });
  const said = () => hub.link.sent.flatMap((m) => (m.t === "call" && m.tool === "push_device_register" ? [m.input] : []));
  const bots = [{ id: "ada", lastSeq: 1 }, { id: "shop", lastSeq: 1 }];
  const snapshot = () => hub.link.frame({ t: "snapshot", cursor: 1, projects: bots.map(project), tasks: [], chats: bots.map(chat) });
  session.start();
  hub.ready();
  await flush();
  expect(said()).toEqual([]);
  snapshot();
  await flush();
  expect(said()).toMatchObject([{ chats: { muted: [ref("ada")], unread: [ref("shop")] } }]);
  snapshot();
  await flush();
  expect(said()).toHaveLength(1);
  session.stop();
});

it("shows a bot that wasn't in its list once a card opens there, so what the icon counts can be found", async () => {
  const ada: Bot = { id: "ada", lastSeq: 1 };
  const phone = await open([ada], phonePrefs(), { ada: 1 });
  const asks = () => phone.hub.links.flatMap((l) => l.sent).filter((m) => m.t === "snapshot").length;
  const waits = (seq: number, b: Bot) => phone.hub.link.frame({ t: "event", seq, at: AT, type: "chat.waiting", data: chat(b) });
  const before = asks();
  waits(2, { ...ada, card: "mine" });
  waits(3, { id: "old", lastSeq: 7 });
  expect(asks()).toBe(before);
  const old: Bot = { id: "old", lastSeq: 8, card: "mine", archived: true };
  waits(4, old);
  expect(asks()).toBe(before + 1);
  phone.snapshot([ada, old]);
  expect(phone.rows().map((r) => r.key)).toContain(key("old"));
  waits(5, old);
  expect(asks()).toBe(before + 1);
  phone.session.stop();
});

it("read marks stay with the sign-in they were made on: another person on this phone, or a workspace with bots of the same names, gets none", async () => {
  const [ada, bo] = [readOwner("http://devbox:4790", "key_ada"), readOwner("http://devbox:4790", "key_bo")];
  expect(readOwner("http://devbox:4791", "key_ada")).not.toBe(ada);
  expect(ada).not.toContain("key_ada");
  // From before the update: the marks are the sign-in's that shows first.
  const prefs = phonePrefs({ read: { [key("shop")]: 9 } });
  const bots = [{ id: "shop", lastSeq: 9 }];
  prefs.dispatch({ t: "readAs", owner: ada });
  const first = await open(bots, prefs, {}, prefs.storeFor(ada));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(first.sets().at(-1)?.input.reads).toEqual([{ projectRef: ref("shop"), seq: 9 }]);

  // Bo signs in, who read up to 4 on another device. Ada's session, not quite gone, is none of theirs.
  prefs.dispatch({ t: "readAs", owner: bo });
  prefs.storeFor(ada).forward({ [key("shop")]: 9 });
  const second = await open(bots, prefs, { shop: 4 }, prefs.storeFor(bo));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(second.sets()).toEqual([]);
  expect(second.number()).toBe(1);
  expect(second.rows().map((r) => r.unread)).toEqual([5]);

  // Ada again: what was read before is still read.
  prefs.dispatch({ t: "readAs", owner: ada });
  expect(prefs.get().read).toEqual({ [key("shop")]: 9 });
  expect(prefs.get().kept).toEqual({ [bo]: { read: { [key("shop")]: 4 }, muted: [], unread: [], unreadPending: [] } });
  first.session.stop();
  second.session.stop();
});

it("what one person muted or marked unread isn't the next one's on the same phone, and is theirs again when they are back", async () => {
  const [ada, bo] = [readOwner("http://devbox:4790", "key_ada"), readOwner("http://devbox:4790", "key_bo")];
  const prefs = phonePrefs();
  prefs.dispatch({ t: "readAs", owner: ada });
  prefs.dispatch({ t: "unread", key: key("shop") });
  prefs.dispatch({ t: "mute", key: key("site"), on: true });
  prefs.dispatch({ t: "readAs", owner: "nobody" });
  prefs.dispatch({ t: "readAs", owner: bo });
  // Bo read everything in shop, and has a new reply in site.
  const phone = await open([{ id: "shop", lastSeq: 1 }, { id: "site", lastSeq: 1 }], prefs, { shop: 1, site: 0 }, prefs.storeFor(bo));
  expect(phone.number()).toBe(1);
  expect(phone.rows().map((r) => [r.key, r.unread, r.markedUnread, r.muted])).toEqual(expect.arrayContaining([[key("shop"), 0, false, false], [key("site"), 1, false, false]]));
  prefs.dispatch({ t: "readAs", owner: ada });
  expect(prefs.get()).toMatchObject({ unread: [key("shop")], muted: [key("site")] });
  expect(parsePrefs(JSON.parse(JSON.stringify(prefs.get())))).toEqual(prefs.get());
  phone.session.stop();
});

it("what an older build muted for every workspace stays muted in each one saved, and in none added later", () => {
  const [home, work, later] = ["a", "b", "c"].map((k) => readOwner("http://devbox:4790", `key_${k}`)) as [string, string, string];
  let p = parsePrefs({ muted: [key("shop"), "work/plan"], unread: [key("ada")], read: { "work/plan": 3 } });
  for (const a of [{ t: "readAs", owner: home }, { t: "share", owners: [home, work] }, { t: "readAs", owner: work }] as const) p = reducePrefs(p, a);
  expect(p).toMatchObject({ muted: [key("shop"), "work/plan"], unread: [key("ada")], read: {}, old: null });
  p = reducePrefs(p, { t: "readAs", owner: later });
  expect(p).toMatchObject({ muted: [], unread: [] });
  p = reducePrefs(p, { t: "readAs", owner: home });
  // Another workspace's name isn't told to this one's hub.
  expect(chatsFor(p, (k) => k === key("shop")).muted).toEqual([ref("shop")]);
});

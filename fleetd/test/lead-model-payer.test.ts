// Whoever asks pays on a lead beside Claude: each turn of a Codex lead carries its payer's own ChatGPT sign-in
// (`send.modelAccount`), and the node moves the session to it between turns, as a Claude lead's. Two members with fake
// sign-ins on a throwaway hub: one member's turn never runs on the other's sign-in, work no person asked for never on a
// member's, and a payer with none waits with one plain line.
import { afterEach, expect, test } from "bun:test";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { chat } from "../src/hub/chat/index.ts";
import { chatState, send, sendHeld } from "../src/hub/chat/flow.ts";
import { executors } from "../src/hub/executor/index.ts";
import { sendBrief, sendRunId, sendWith } from "../src/hub/executor/sessions.ts";
import { bindInput, chatInput, type LeadInput } from "../src/hub/leads/inputs.ts";
import { LeadRecords } from "../src/hub/leads/records.ts";
import { link } from "../src/hub/link/server.ts";
import { forLaunch, ModelAccountStore, PROVIDERS } from "../src/hub/model_accounts/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { SessionCall } from "../src/shared/sessions.ts";
import { CAP_ACCOUNT_SLOTS, CAP_CLAUDE_ACCOUNTS, CAP_CODEX, CAP_LAUNCH_AHEAD, CAP_MODEL_ACCOUNTS, CAP_MODEL_TURN_ACCOUNT, CAP_SESSION_RESTORE } from "../src/shared/node_link.ts";
import { writeQueue } from "../src/hub/queue/index.ts";
import { queuePorts } from "../src/hub/leads/seams.ts";
import { leadLogin } from "../src/hub/leads/usage.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { nodeRuns } from "./lead-input.ts";
import { leads } from "../src/hub/leads/index.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { workstream } from "./work-kit.ts";
import { setFact } from "../src/hub/chat/asks.ts";
import { dueAskOf } from "../src/hub/chat/unanswered.ts";
import { byAsker, turnPayer } from "../src/hub/leads/payer.ts";
import { switches } from "../src/hub/projects/models.ts";
import { picks } from "../src/hub/projects/picks.ts";
import type { Whose } from "../src/hub/claude_accounts/index.ts";
import { events } from "../src/hub/store/events.ts";
import { wireUsage } from "../src/hub/usage/loops.ts";
import { usage } from "../src/hub/usage/wire.ts";
import { signedInAgain } from "../src/hub/leads/signed_in.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { wire } from "../src/hub/leads/wiring.ts";
import { queuedDropped } from "../src/hub/leads/lead_wakes.ts";

type Wakes = { flush: (r: typeof bot, triggers: unknown[]) => Promise<void> };
/** A wake of the lead as its batch flushes. */
const flush = (area: ReturnType<typeof leads>, triggers: unknown[]) => (area.wakes as unknown as Wakes).flush(bot, triggers);

const bot = PROJECT;
const machine = bot.machineId;
const thread = { machineId: machine, threadId: "lead" };
const MODEL = "gpt-6.3-astra";
const ola = { personId: "p_olaolaol", name: "Ola" };
const ada = { personId: "p_adaadaad", name: "Ada" };
const bo = { personId: "p_bobobobo", name: "Bo" };
const AT = "2026-11-08T10:00:00.000Z";
const signin = { connectedAt: AT, sealedOn: [{ machineId: machine, fingerprint: "ab12cd34" }] };
const openai = PROVIDERS.find((p) => p.name === "openai")!;

let done: (() => void) | undefined;
afterEach(() => {
  done?.();
  done = undefined;
});

/** Ola the owner, Ada and Bo members; Ada's Codex lead on her ChatGPT sign-in; members may not use a workspace key. */
function hubOf(o: { boSignedIn?: boolean; oldNode?: boolean; machineLogin?: boolean; model?: string } = {}) {
  const t = testHub(Date.parse(AT));
  done = t.done;
  const { hub } = t;
  store(hub).machineUpsert({ machineId: machine, name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT });
  for (const [p, role] of [[ola, "owner"], [ada, "member"], [bo, "member"]] as const) {
    hub.db.conn.query("INSERT INTO people (person_id, name, role, created_ms) VALUES (?, ?, ?, 0)").run(p.personId, p.name, role);
  }
  new ClaudeAccountStore(hub.db).setSettings({ membersUseHubApi: false });
  const signins = new ModelAccountStore(hub.db, openai);
  signins.putSubscription(ada.personId, signin);
  if (o.boSignedIn !== false) signins.putSubscription(bo.personId, signin);
  const caps = [CAP_CLAUDE_ACCOUNTS, CAP_CODEX, CAP_MODEL_ACCOUNTS, ...(o.oldNode ? [] : [CAP_MODEL_TURN_ACCOUNT, CAP_ACCOUNT_SLOTS])];
  link(hub).can = (_, cap) => caps.includes(cap);
  link(hub).lacks = (_, cap) => !caps.includes(cap);
  new LeadRecords(hub.db).leadPut({ projectRef: bot, threadId: thread.threadId, sessionGeneration: 1, startedAt: AT });
  nodeRuns(hub, thread, o.model ?? MODEL, [{ id: "r0", ordinal: 1, status: "completed" }]);
  if (!o.machineLogin) new ClaudeAccountStore(hub.db).setThreadAccountKey(machine, thread.threadId, `openai:${ada.personId}`);
  const sends: SessionCall[] = [];
  executors(hub).call = async (_m, _operation, call) => {
    sends.push(call);
    return { kind: "sent" } as never;
  };
  const said = (p: typeof ada) => chat(hub).add(bot, { author: "human", person: p, text: "Run the report", delivery: "turn" }).message;
  const turn = async (input: LeadInput) => {
    const id = crypto.randomUUID();
    bindInput(hub, bot, thread, sendRunId(thread, id), input);
    await sendBrief(hub, thread, "Go on", id);
  };
  const key = () => new ClaudeAccountStore(hub.db).threadAccountKey(machine, thread.threadId);
  const on = (call: SessionCall | undefined) => (call as { modelAccount?: unknown } | undefined)?.modelAccount;
  return { hub, sends, said, turn, key, on };
}

const person = (p: typeof ada) => ({ provider: "openai", account: { kind: "person", personId: p.personId } });

for (const provider of PROVIDERS) {
  for (const hits of [1, 2]) test(`${provider.name}: a first message keeps its payer's plain wait after ${hits} limit reports`, async () => {
    const model = provider.name === "google" ? "gemini-4-argon" : MODEL;
    const { hub } = hubOf({ model });
    try {
      hub.db.conn.query("DELETE FROM leads").run();
      new ModelAccountStore(hub.db, provider).putSubscription(bo.personId, signin);
      switches(hub).set(model, true);
      picks(hub).set(bot, "leads", { model, reasoning: "high" });
      wire(hub);
      wireUsage(hub);
      executors(hub).isConnected = () => true;
      link(hub).can = () => true;
      link(hub).lacks = () => false;
      const meter = usage(hub);
      for (let index = 0; index < hits; index++) {
        events(hub).append({ type: "thread.usage_limited", machineId: machine, threadId: `elsewhere${index}`, at: AT, summary: "hit limit", data: { model, usageClass: "usage_limit", usageAccount: `${provider.name}:${bo.personId}`, resumeAt: "2026-11-08T11:00:00.000Z" } });
      }
      await meter.drain();
      const { message, leadWaiting } = await send(hub, caller("operate", true, bo), { projectRef: bot, text: "Hello", clientRequestId: "hi" });
      const payerWait = `Waiting for Bo's ${provider.name === "google" ? "Google" : "ChatGPT"} account: at its limit until Sun 11:00 UTC.`;
      expect(message.payerWait).toBe(payerWait);
      expect(chat(hub).held(bot)).toMatchObject([{ messageId: message.messageId, payerWait }]);
      expect(leadWaiting).toBeUndefined();
    } finally {
      writeQueue(hub).stop();
    }
  });

  test(`${provider.name}: a usage pause moves the next turn to the same member's other sign-in`, async () => {
    const model = provider.name === "google" ? "gemini-4-argon" : MODEL;
    const { hub, turn, said, sends, key, on } = hubOf({ model });
    const meter = usage(hub);
    const signins = new ModelAccountStore(hub.db, provider);
    const accountId = `${bo.personId}.${"c".repeat(32)}`;
    for (const id of [ada.personId, bo.personId, accountId]) signins.putSubscription(id, signin);
    await turn(chatInput(said(bo)));
    expect(key()).toBe(`${provider.name}:${bo.personId}`);
    executors(hub).callPatient = executors(hub).call;
    queuePorts(hub).send = async (target, message, id) => {
      await sendWith(hub, target, message, id);
      return {} as never;
    };
    events(hub).append({ type: "thread.usage_limited", ...thread, at: AT, summary: "hit limit", data: { model, usageClass: "usage_limit", usageAccount: key(), resumeAt: "2026-11-08T11:00:00.000Z" } });
    await meter.drain();
    if (provider.name === "google") expect(sends.at(-1)).toMatchObject({ usageRetry: true });
    expect(on(sends.at(-1))).toEqual({ provider: provider.name, account: { kind: "person", personId: bo.personId, accountId } });
    expect(key()).toBe(`${provider.name}:${accountId}`);
    expect(leadLogin(hub, bot, machine, model, { person: bo.personId }).account).toBe(key());
    expect(leadLogin(hub, bot, machine, model, { person: ada.personId }).account).toBe(`${provider.name}:${ada.personId}`);
    expect(signins.setup().room({ kind: "person", personId: bo.personId }, machine)?.limited).toBe(true);
  });
}

test("each turn of a Codex lead carries its payer's own sign-in, and the session moves to it", async () => {
  const { sends, said, turn, key, on } = hubOf();
  // Ada's turn goes on in her session; Bo's carries his sign-in, recorded as the thread's before it goes.
  await turn(chatInput(said(ada)));
  expect(on(sends.at(-1))).toEqual(person(ada));
  await turn(chatInput(said(bo)));
  expect(on(sends.at(-1))).toEqual(person(bo));
  expect(key()).toBe(`openai:${bo.personId}`);
  // A turn that says nothing of who asked goes on as whose the session is; a reminder of Ada's ask is hers.
  await turn({ kind: "unknown" });
  expect(on(sends.at(-1))).toBeUndefined();
  await turn({ kind: "unknown", asked: [said(ada).messageId] });
  expect(on(sends.at(-1))).toEqual(person(ada));
  // Work no person asked for, with no key and no owner's sign-in: it waits, never on Ada's session.
  const before = sends.length;
  await expect(turn({ kind: "background" })).rejects.toThrow("Waiting for the workspace's OpenAI key or the owner's sign-in");
  expect(sends.length).toBe(before);
  expect(key()).toBe(`openai:${ada.personId}`);
});

test("a Codex lead on the machine's own sign-in moves to the payer's at their turn", async () => {
  const { sends, said, turn, key, on } = hubOf({ machineLogin: true });
  await turn(chatInput(said(bo)));
  expect(on(sends.at(-1))).toEqual(person(bo));
  expect(key()).toBe(`openai:${bo.personId}`);
});

test("a Codex lead's payer with no sign-in of their own waits with one plain line, never on a teammate's", async () => {
  const { hub, sends, said, turn } = hubOf({ boSignedIn: false });
  await expect(turn(chatInput(said(bo)))).rejects.toThrow("Waiting for Bo's ChatGPT sign-ins: none is connected.");
  expect(sends.length).toBe(0);
  expect(forLaunch(hub.db, MODEL, undefined, machine, () => "runs", { person: bo.personId })).toMatchObject({ message: "Waiting for Bo's ChatGPT sign-ins: none is connected." });
});

test("a node that can't take each turn's account never runs another person's turn on the session's sign-in", async () => {
  const { sends, said, turn, key, on } = hubOf({ oldNode: true });
  await turn(chatInput(said(ada)));
  expect(sends.length).toBe(1);
  expect(on(sends[0])).toEqual(person(ada));
  await expect(turn(chatInput(said(bo)))).rejects.toThrow("too old to run this turn on the account of who asked for it");
  expect(sends.length).toBe(1);
  expect(key()).toBe(`openai:${ada.personId}`);
});

test("a lead's launch is held by the usage pause of the login its first turn runs on: its payer's, else the hub's", () => {
  const { hub } = hubOf();
  new ModelAccountStore(hub.db, openai).putSubscription(ola.personId, signin);
  expect(leadLogin(hub, bot, machine, MODEL, { person: bo.personId }).account).toBe(`openai:${bo.personId}`);
  expect(leadLogin(hub, bot, machine, MODEL).account).toBe(`openai:${ola.personId}`);
});

test("another person's order wake while a turn runs waits for that turn's end, then goes on its payer's sign-in", async () => {
  const { hub, sends, on } = hubOf();
  const area = leads(hub);
  const wire = leadWiring(hub);
  wire.ports.send = async (target, text, id) => {
    await sendBrief(hub, target, text, id);
    return false;
  };
  const order = workstream(hub, bot, "Ship web");
  area.records.workstreamPut({ ...order, startedBy: bo, source: { ...order.source, text: "Ship web", at: order.createdAt } });
  nodeRuns(hub, thread, MODEL, [{ id: "r1", status: "running", ordinal: 2 }]);
  store(hub).threadUpsert({ thread: { ...thread, projectId: bot.projectId, status: "running", model: MODEL, title: "Lead", headline: "", latestMessageTail: "", lastProgressAt: AT, stale: false, asOf: AT } });
  await flush(area, [{ kind: "line", line: "task_result", workstreamId: order.workstreamId, text: "Result" }]);
  // It goes to the node with Bo's sign-in, never dropped; the node holds it for the turn's end and moves the session
  // first (test/node/sessions_antigravity.test.ts, "queued behind Ada's").
  expect(sends.map(on)).toEqual([person(bo)]);
});

test("Ada's and Bo's unanswered messages are asked one person's at a time, each on their own sign-in", async () => {
  const { hub, sends, said, on } = hubOf();
  const area = leads(hub);
  const wire = leadWiring(hub);
  const ids = [said(ada).messageId, said(bo).messageId];
  setFact(hub, bot, ids, "queued");
  wire.hooks.unansweredAsk = () => dueAskOf(hub, bot, false);
  wire.ports.send = async (target, text, id) => {
    await sendBrief(hub, target, text, id);
    return false;
  };
  store(hub).threadUpsert({ thread: { ...thread, projectId: bot.projectId, status: "idle", model: MODEL, title: "Lead", headline: "", latestMessageTail: "", lastProgressAt: AT, stale: false, asOf: AT } });
  expect(dueAskOf(hub, bot, false)?.ids).toEqual([ids[0]!]);
  await flush(area, [{ kind: "line", line: "unanswered", text: "unanswered" }]);
  expect(sends.map(on)).toEqual([person(ada)]);
  // Bo's is still owed, for the next reminder.
  expect(dueAskOf(hub, bot, false)?.ids).toEqual([ids[1]!]);
});

test("Ada's reminder and Bo's cut-off message in one wake go as two turns, each on their own sign-in, neither waiting", async () => {
  const { hub, sends, said, on } = hubOf();
  const area = leads(hub);
  const wire = leadWiring(hub);
  const mine = said(ada).messageId;
  const theirs = said(bo).messageId;
  setFact(hub, bot, [mine], "queued");
  wire.hooks.unansweredAsk = () => dueAskOf(hub, bot, false);
  wire.ports.send = async (target, text, id) => {
    await sendBrief(hub, target, text, id);
    return false;
  };
  store(hub).threadUpsert({ thread: { ...thread, projectId: bot.projectId, status: "idle", model: MODEL, title: "Lead", headline: "", latestMessageTail: "", lastProgressAt: AT, stale: false, asOf: AT } });
  const cut = { kind: "line", line: "cut_off", text: "Your turn was cut off.", cutOff: { thread, runId: "r0", messageIds: [theirs] } } as const;
  await flush(area, [{ kind: "line", line: "unanswered", text: "unanswered" }, cut]);
  expect(sends.map(on)).toEqual([person(ada)]);
  expect(area.wakes.pending(bot, (t) => t.kind === "line" && JSON.stringify(t.cutOff?.messageIds) === JSON.stringify([theirs]))).toBe(true);
  (hub.clock as unknown as { ms: number }).ms += 1_000;
  await flush(area, [cut]);
  expect(sends.map(on)).toEqual([person(ada), person(bo)]);
});

test("Ada's reminder and the result of Bo's order in one wake go as two turns: his order's never on her sign-in", async () => {
  const { hub, sends, said, on } = hubOf();
  const area = leads(hub);
  const wire = leadWiring(hub);
  setFact(hub, bot, [said(ada).messageId], "queued");
  wire.hooks.unansweredAsk = () => dueAskOf(hub, bot, false);
  wire.ports.send = async (target, text, id) => {
    await sendBrief(hub, target, text, id);
    return false;
  };
  const order = workstream(hub, bot, "Ship web");
  area.records.workstreamPut({ ...order, startedBy: bo, source: { ...order.source, text: "Ship web", at: order.createdAt } });
  store(hub).threadUpsert({ thread: { ...thread, projectId: bot.projectId, status: "idle", model: MODEL, title: "Lead", headline: "", latestMessageTail: "", lastProgressAt: AT, stale: false, asOf: AT } });
  const result = { kind: "line", line: "task_result", workstreamId: order.workstreamId, text: "Bo's agent is done" } as const;
  await flush(area, [{ kind: "line", line: "unanswered", text: "unanswered" }, result]);
  expect(sends.map(on)).toEqual([person(ada)]);
  expect(JSON.stringify(sends[0])).not.toContain("Bo's agent is done");
  expect(area.wakes.pending(bot, (t) => t.workstreamId === order.workstreamId)).toBe(true);
  (hub.clock as unknown as { ms: number }).ms += 1_000;
  await flush(area, [result]);
  expect(sends.map(on)).toEqual([person(ada), person(bo)]);
});

test("a restart's cut-off messages of Ada and Bo go in one turn each, on their own sign-ins; the hub's own token's goes on its own, on the hub's", async () => {
  const { hub, sends, said, on } = hubOf();
  const area = leads(hub);
  leadWiring(hub).ports.send = async (target, text, id) => {
    await sendBrief(hub, target, text, id);
    return false;
  };
  store(hub).threadUpsert({ thread: { ...thread, projectId: bot.projectId, status: "idle", model: MODEL, title: "Lead", headline: "", latestMessageTail: "", lastProgressAt: AT, stale: false, asOf: AT } });
  const ids = [said(ada).messageId, said(bo).messageId];
  const cut = (messageIds: string[]) => ({ kind: "line", line: "cut_off", text: "Your turn was cut off.", cutOff: { thread, runId: "r0", messageIds } });
  await flush(area, [cut(ids)]);
  // Ada's goes now, on hers; Bo's is woken again for a turn of its own.
  expect(sends.map(on)).toEqual([person(ada)]);
  expect(area.wakes.pending(bot, (t) => t.kind === "line" && JSON.stringify(t.cutOff?.messageIds) === JSON.stringify([ids[1]]))).toBe(true);
  (hub.clock as unknown as { ms: number }).ms += 1_000;
  await flush(area, [cut([ids[1]!])]);
  expect(sends.map(on)).toEqual([person(ada), person(bo)]);
  // The one payer function never guesses: several people's waits with a plain line; the hub's own token's is the hub's.
  expect(turnPayer(hub, bot, { kind: "unknown", cutOff: ids })).toMatchObject({ removed: true, why: { message: expect.stringContaining("several people's messages") } });
  const unnamed = chat(hub).add(bot, { author: "human", text: "Run it", delivery: "turn" }).message.messageId;
  expect(turnPayer(hub, bot, { kind: "unknown", cutOff: [unnamed] })).toEqual({ hub: true });
  expect(byAsker(hub, bot, [unnamed, ids[0]!])).toEqual({ now: [unnamed], later: [ids[0]!], unnamed: true });
});

test("a member's first turn deferred behind their own pending order launches on their sign-in, its usage checked only there", async () => {
  const { hub, said } = hubOf();
  new ModelAccountStore(hub.db, openai).putSubscription(ola.personId, signin);
  const area = leads(hub);
  const wire = leadWiring(hub);
  const order = workstream(hub, bot, "Ship web");
  area.records.workstreamPut({ ...order, startedBy: bo, source: { ...order.source, text: "Ship web", at: order.createdAt } });
  // Its old session is gone: Bo's message starts a fresh one.
  store(hub).threadUpsert({ thread: { ...thread, projectId: bot.projectId, status: "idle", model: MODEL, title: "Lead", headline: "", latestMessageTail: "", lastProgressAt: AT, stale: true, asOf: AT } });
  switches(hub).set(MODEL, true);
  picks(hub).set(bot, "leads", { model: MODEL, reasoning: "high" });
  const gated: (Whose | undefined)[] = [];
  wire.hooks.usageGate = (_r, _m, _model, payer) => void gated.push(payer);
  const launched: { payer?: Whose; on: unknown }[] = [];
  wire.ports.launch = async (_m, req) => {
    const on = forLaunch(hub.db, req.choice.model, undefined, machine, () => "runs", req.payer);
    launched.push({ ...(req.payer ? { payer: req.payer } : {}), on });
    return "new-lead";
  };
  await area.freshIfDue(bot, "yes", chatInput(said(bo)));
  // The launch carries Bo's pending order ahead of his message: both his, so it starts on his sign-in.
  expect(launched).toEqual([{ payer: { person: bo.personId }, on: person(bo) }]);
  // No usage pause but his was asked about: never the owner's login for his turn.
  expect(gated.length).toBeGreaterThan(0);
  expect(gated).toEqual(gated.map(() => ({ person: bo.personId })));
});

test("a fresh launch carrying Ada's and Bo's pending orders starts on Bo's for his message and his order; Ada's wakes the lead in a turn of its own, hers", async () => {
  const { hub, said, sends, on } = hubOf();
  new ModelAccountStore(hub.db, openai).putSubscription(ola.personId, signin);
  const area = leads(hub);
  const orders = new Map<string, string>();
  for (const p of [ada, bo]) {
    const order = workstream(hub, bot, `${p.name} report`);
    area.records.workstreamPut({ ...order, startedBy: p, source: { ...order.source, text: `Work on ${p.name}'s report`, at: order.createdAt } });
    orders.set(p.personId, order.workstreamId);
  }
  store(hub).threadUpsert({ thread: { ...thread, projectId: bot.projectId, status: "idle", model: MODEL, title: "Lead", headline: "", latestMessageTail: "", lastProgressAt: AT, stale: true, asOf: AT } });
  switches(hub).set(MODEL, true);
  picks(hub).set(bot, "leads", { model: MODEL, reasoning: "high" });
  const launched: { payer?: Whose; prompt: string }[] = [];
  leadWiring(hub).ports.launch = async (_m, req) => {
    launched.push({ ...(req.payer ? { payer: req.payer } : {}), prompt: req.prompt });
    return "new-lead";
  };
  await area.freshIfDue(bot, "yes", chatInput(said(bo)));
  expect(launched.map((l) => l.payer)).toEqual([{ person: bo.personId }]);
  expect(launched[0]!.prompt).toContain("Work on Bo's report");
  expect(launched[0]!.prompt).not.toContain("Ada report");
  // Ada's order is left to a wake of its own, which goes on her sign-in.
  const hers = orders.get(ada.personId)!;
  const left = { kind: "intent", workstreamId: hers, text: "Work on Ada's report" } as const;
  expect(area.wakes.pending(bot, (t) => t.kind === "intent" && t.workstreamId === hers)).toBe(true);
  sendsOnWake(hub);
  await flush(area, [left]);
  expect(sends.map(on)).toEqual([person(ada)]);
  expect(JSON.stringify(sends[0])).toContain("Work on Ada's report");
  expect(JSON.stringify(sends[0])).not.toContain("Bo report");
});

/** Wakes go straight to the node, each carrying its payer's account. */
function sendsOnWake(hub: ReturnType<typeof hubOf>["hub"]) {
  leadWiring(hub).ports.send = async (target, text, id) => {
    await sendBrief(hub, target, text, id);
    return false;
  };
}

test("a Codex lead on a member's sign-in isn't started again only because the hub's own way would pick another", () => {
  const { hub } = hubOf();
  // The owner's sign-in is what work no person asked for would run on; the lead's thread is on Ada's.
  new ModelAccountStore(hub.db, openai).putSubscription(ola.personId, signin);
  store(hub).threadUpsert({ thread: { ...thread, projectId: bot.projectId, status: "idle", model: MODEL, title: "Lead", headline: "", latestMessageTail: "", lastProgressAt: AT, stale: false, asOf: AT } });
  const moved = () => (leads(hub) as unknown as { accountMoved(r: typeof bot): boolean }).accountMoved(bot);
  expect(moved()).toBe(false);
});

/** Ola the owner rate-limited on her ChatGPT sign-in, Bo's own clear; launches record their payer. */
async function olaPaused(o: { oldNode?: boolean } = {}) {
  // The lead's thread so far ran Ola's work, on her own sign-in.
  const k = hubOf(o);
  const { hub } = k;
  new ModelAccountStore(hub.db, openai).putSubscription(ola.personId, signin);
  new ClaudeAccountStore(hub.db).setThreadAccountKey(machine, thread.threadId, `openai:${ola.personId}`);
  store(hub).threadUpsert({ thread: { ...thread, projectId: bot.projectId, status: "idle", model: MODEL, title: "Lead", headline: "", latestMessageTail: "", lastProgressAt: AT, stale: false, asOf: AT } });
  wireUsage(hub);
  const meter = usage(hub);
  await meter.drain();
  switches(hub).set(MODEL, true);
  picks(hub).set(bot, "leads", { model: MODEL, reasoning: "high" });
  for (const threadId of ["first", "second"]) {
    new ClaudeAccountStore(hub.db).setThreadAccountKey(machine, threadId, `openai:${ola.personId}`);
    events(hub).append({ type: "thread.usage_limited", machineId: machine, threadId, at: AT, summary: "rate limited", data: { usageClass: "rate_limit", proxy: true, model: MODEL } });
  }
  await meter.drain();
  expect(meter.gateFor(machine, `openai:${ola.personId}`)).toBeDefined();
  expect(meter.gateFor(machine, `openai:${bo.personId}`)).toBeUndefined();
  const payers: unknown[] = [];
  leadWiring(hub).ports.launch = async (_, req) => {
    payers.push((req as { payer?: unknown }).payer);
    return "new-lead";
  };
  return { ...k, payers };
}

test("Bo's turn is held by his own sign-in's usage pause, never by the owner's the lead's thread last ran on", async () => {
  const { hub } = await olaPaused();
  const gate = leadWiring(hub).hooks.usageGate!;
  // No payer: the turn goes on as the thread is, on Ola's paused sign-in. Bo's own turn: his, which is clear.
  expect(gate(bot, machine, undefined, undefined)).toContain("p_olaolaol's ChatGPT sign-in");
  expect(gate(bot, machine, undefined, { person: bo.personId })).toBeUndefined();
});

test("a restart with Bo's message waiting is held by his own sign-in's usage pause, never by the owner's", async () => {
  const { hub, said, payers } = await olaPaused();
  said(bo);
  await leads(hub).restart(bot);
  expect(payers).toEqual([{ person: bo.personId }]);
});

test("Restart lead with Bo's message waiting is held by his own sign-in's usage pause, never by the owner's", async () => {
  const { hub, said, payers } = await olaPaused();
  said(bo);
  expect(await leads(hub).switchSoon(bot)).toBe(true);
  expect(payers).toEqual([{ person: bo.personId }]);
});

/** Ada's and Bo's pending orders, the lead's old session gone: Bo's message starts a fresh one. */
function twoOrders(o: { boSignedIn?: boolean } = {}) {
  const k = hubOf(o);
  const { hub } = k;
  new ModelAccountStore(hub.db, openai).putSubscription(ola.personId, signin);
  const area = leads(hub);
  const orders = new Map<string, string>();
  for (const p of [ada, bo]) {
    const order = workstream(hub, bot, `${p.name} report`);
    area.records.workstreamPut({ ...order, startedBy: p, source: { ...order.source, text: `Work on ${p.name}'s report`, at: order.createdAt } });
    orders.set(p.personId, order.workstreamId);
  }
  store(hub).threadUpsert({ thread: { ...thread, projectId: bot.projectId, status: "idle", model: MODEL, title: "Lead", headline: "", latestMessageTail: "", lastProgressAt: AT, stale: true, asOf: AT } });
  switches(hub).set(MODEL, true);
  picks(hub).set(bot, "leads", { model: MODEL, reasoning: "high" });
  const prompts: string[] = [];
  const queue = writeQueue(hub);
  return { ...k, area, orders, prompts, queue, stop: () => queue.stop() };
}

test("Ada's order left out of Bo's fresh launch keeps one wake of its own: a move adds none, and closed it never goes", async () => {
  const { hub, said, sends, area, orders, prompts, stop } = twoOrders();
  try {
    leadWiring(hub).ports.launch = async (_m, req) => (prompts.push(req.prompt), "new-lead");
    await area.freshIfDue(bot, "yes", chatInput(said(bo)));
    const hers = orders.get(ada.personId)!;
    const mine = (t: { kind: string; workstreamId?: string }) => t.kind === "intent" && t.workstreamId === hers;
    expect(area.wakes.pending(bot, mine)).toBe(true);
    // The lead moves before her wake goes: its first message leaves her order out still, and her one wake stays.
    const other = "other";
    store(hub).machineUpsert({ machineId: other, name: other, nodeVersion: "1", status: "online", lastSeenAt: AT });
    const signins = new ModelAccountStore(hub.db, openai);
    for (const who of [ada, bo, ola]) signins.putSubscription(who.personId, { ...signin, sealedOn: [...signin.sealedOn, { machineId: other, fingerprint: "ab12cd34" }] });
    leadWiring(hub).ports.launch = async (_m, req) => (prompts.push(req.prompt), "moved");
    expect(await area.moveLead(bot, other, "offline")).toBe(true);
    expect(prompts.at(-1)).not.toContain("Work on Ada's report");
    expect(hub.db.all<{ message: string }>("SELECT message FROM queued_writes").some((row) => row.message.includes("Work on Ada's report"))).toBe(false);
    // Closed before it goes, it never does.
    area.records.workstreamPut({ ...area.records.workstreamGet(hers)!, state: "stopped" });
    sendsOnWake(hub);
    const before = sends.length;
    await flush(area, [{ kind: "intent", workstreamId: hers, text: "Work on Ada's report" }]);
    expect(sends.length).toBe(before);
  } finally {
    stop();
  }
});

/** The wake lines in the bot's chat about `title`. */
const linesAbout = (hub: ReturnType<typeof hubOf>["hub"], title: string) =>
  events(hub).page(0).events.flatMap((e) => (e.type === "chat.activity" ? [(e.data as { label: string }).label] : [])).filter((label) => label.includes(title));

test("Bo's order, with no sign-in of his, waits for him with one line: never in Ada's launch, never queued to expire, and goes on his once he signs in", async () => {
  const { hub, said, sends, on, area, orders, stop } = twoOrders({ boSignedIn: false });
  try {
    leadWiring(hub).ports.launch = async () => "new-lead";
    await area.freshIfDue(bot, "yes", chatInput(said(ada)));
    const his = orders.get(bo.personId)!;
    const wake = { kind: "intent", workstreamId: his, text: "Work on Bo's report" } as const;
    // No wake for it: it stays as it is, and one line names whose sign-in it needs.
    expect(area.wakes.pending(bot, (t) => t.kind === "intent" && t.workstreamId === his)).toBe(false);
    sendsOnWake(hub);
    // A wake of it that comes anyway sends nothing and says nothing again.
    await flush(area, [wake]);
    expect(sends.some((s) => JSON.stringify(s).includes("Work on Bo's report"))).toBe(false);
    expect(hub.db.all<{ message: string }>("SELECT message FROM queued_writes").some((row) => row.message.includes("Work on Bo's report"))).toBe(false);
    expect(linesAbout(hub, "Bo report")).toEqual(["Waiting for Bo's ChatGPT sign-ins: none is connected. “Bo report” waits for them."]);
    expect(area.wakes.digest(bot)).not.toContain("Bo report");
    // He signs in: his wake goes again, on his sign-in.
    new ModelAccountStore(hub.db, openai).putSubscription(bo.personId, signin);
    signedInAgain(hub);
    expect(area.wakes.pending(bot, (t) => t.kind === "intent" && t.workstreamId === his)).toBe(true);
    (hub.clock as unknown as { ms: number }).ms += 1_000;
    await flush(area, [wake]);
    const theirs = sends.filter((s) => JSON.stringify(s).includes("Work on Bo's report"));
    expect(theirs.map(on)).toEqual([person(bo)]);
  } finally {
    stop();
  }
});

test("Restart lead for Ada's waiting message, Bo signed in, never tells her turn of his order: it wakes the lead on its own, his", async () => {
  const { hub, said, area, orders, stop } = twoOrders();
  try {
    store(hub).threadUpsert({ thread: { ...thread, projectId: bot.projectId, status: "idle", model: MODEL, title: "Lead", headline: "", latestMessageTail: "", lastProgressAt: AT, stale: false, asOf: AT } });
    said(ada);
    const restarts: { payer?: Whose; prompt: string }[] = [];
    leadWiring(hub).ports.launch = async (_m, req) => (restarts.push({ ...(req.payer ? { payer: req.payer } : {}), prompt: req.prompt }), "restarted");
    expect(await area.switchSoon(bot)).toBe(true);
    expect(restarts.map((l) => l.payer)).toEqual([{ person: ada.personId }]);
    expect(restarts[0]!.prompt).toContain("Work on Ada's report");
    expect(restarts[0]!.prompt).not.toContain("Bo report");
    const his = orders.get(bo.personId)!;
    expect(area.wakes.pending(bot, (t) => t.kind === "intent" && t.workstreamId === his)).toBe(true);
    // A wake of Ada's own shows her none of his either.
    expect(area.wakes.digestToSend(bot, false, true, true, undefined, { person: ada.personId }).text).not.toContain("Bo report");
  } finally {
    stop();
  }
});

test("a Claude lead switched to Codex never takes Bo's order on his Claude sign-in alone: his wake waits for his ChatGPT one, out of Ada's launch", async () => {
  const { hub, said, sends, area, orders, stop } = twoOrders({ boSignedIn: false });
  try {
    // Everyone has a Claude sign-in, Bo no ChatGPT one; the lead's Claude pick is out of capacity, so it starts on Codex.
    const claude = "claude-opus-5-5";
    for (const p of [ola, ada, bo]) new ClaudeAccountStore(hub.db).putSubscription(p.personId, signin);
    switches(hub).set(claude, true);
    picks(hub).set(bot, "leads", { model: claude, reasoning: "high" });
    picks(hub).set(bot, "agents", { model: MODEL, reasoning: "high" });
    usage(hub).outOfCapacity = (_m, _a, chosen) => chosen === claude;
    nodeRuns(hub, { machineId: machine, threadId: "new-lead" }, MODEL, [{ id: "r1", ordinal: 1, status: "completed" }]);
    const prompts: string[] = [];
    const models: string[] = [];
    leadWiring(hub).ports.launch = async (_m, req) => (prompts.push(req.prompt), models.push(req.choice.model ?? ""), "new-lead");
    await area.freshIfDue(bot, "yes", chatInput(said(ada)));
    expect(models).toEqual([MODEL]);
    expect(prompts[0]).toContain("Work on Ada's report");
    expect(prompts[0]).not.toContain("Bo report");
    const his = orders.get(bo.personId)!;
    sendsOnWake(hub);
    await flush(area, [{ kind: "intent", workstreamId: his, text: "Work on Bo's report" }]);
    expect(sends.some((s) => JSON.stringify(s).includes("Work on Bo's report"))).toBe(false);
    expect(hub.db.all<{ message: string }>("SELECT message FROM queued_writes").some((row) => row.message.includes("Work on Bo's report"))).toBe(false);
    expect(linesAbout(hub, "Bo report")).toEqual(["Waiting for Bo's ChatGPT sign-ins: none is connected. “Bo report” waits for them."]);
  } finally {
    stop();
  }
});

test("a queued send dropped undelivered gives back the pending orders it carried: each wakes the lead again", () => {
  const { hub, area, orders, stop } = twoOrders();
  try {
    const his = orders.get(bo.personId)!;
    bindInput(hub, bot, thread, sendRunId(thread, "dropped"), { kind: "background", continuations: [his], intents: [his] });
    hub.db.conn.query("UPDATE lead_run_inputs SET owes = ?1 WHERE run_id = ?2").run(JSON.stringify([his]), sendRunId(thread, "dropped"));
    queuedDropped(hub, thread, "dropped");
    area.wakes.givenBack(thread, "dropped");
    expect(area.wakes.pending(bot, (t) => t.kind === "intent" && t.workstreamId === his)).toBe(true);
  } finally {
    stop();
  }
});

/** The lead's session is live: a wake goes to it, not to a fresh one. */
const live = (hub: ReturnType<typeof hubOf>["hub"]) =>
  store(hub).threadUpsert({ thread: { ...thread, projectId: bot.projectId, status: "idle", model: MODEL, title: "Lead", headline: "", latestMessageTail: "", lastProgressAt: AT, stale: false, asOf: AT } });

/** The wake pending for the bot's lead, taken out of its batch to flush by hand. */
function takeWake(area: ReturnType<typeof leads>): unknown[] {
  const items: unknown[] = [];
  area.wakes.debouncer.drop(`${bot.machineId}/${bot.projectId}`, (t) => (items.push(t), true));
  return items;
}

/** Ada's launch left `ids` out: a turn of their own payer's owes them (as `launch` records). */
const leftOut = (area: ReturnType<typeof leads>, ids: string[]) => area.wakes.owe(ids);

const about = (title: string) => (s: SessionCall) => JSON.stringify(s).includes(title);

test("Bo's order waiting for his sign-in holds back only itself: a line with no order in the same wake reaches the lead", async () => {
  const { hub, sends, area, orders, stop } = twoOrders({ boSignedIn: false });
  try {
    live(hub);
    leftOut(area, [orders.get(bo.personId)!]);
    sendsOnWake(hub);
    await flush(area, [
      { kind: "intent", workstreamId: orders.get(bo.personId)!, text: "Work on Bo's report" },
      { kind: "line", line: "human", text: "Another bot says: the deploy is broken" },
    ]);
    expect(sends.filter(about("the deploy is broken"))).toHaveLength(1);
    expect(sends.some(about("Work on Bo's report"))).toBe(false);
    expect(linesAbout(hub, "Bo report")).toEqual(["Waiting for Bo's ChatGPT sign-ins: none is connected. “Bo report” waits for them."]);
  } finally {
    stop();
  }
});

test("Bo signing in while Ada's lead waits for her sign-in: his order goes in a turn of its own on his sign-in, never in her recovery", async () => {
  const { hub, sends, on, area, orders, stop } = twoOrders({ boSignedIn: false });
  try {
    live(hub);
    sendsOnWake(hub);
    const his = orders.get(bo.personId)!;
    leftOut(area, [his]);
    await flush(area, [{ kind: "intent", workstreamId: his, text: "Work on Bo's report" }]);
    events(hub).append({ ...bot, ...thread, type: "thread.failed", at: AT, summary: "signed out", data: { error: { class: "auth" } } });
    new ModelAccountStore(hub.db, openai).putSubscription(bo.personId, signin);
    signedInAgain(hub);
    const batch = takeWake(area);
    expect(batch.some((t) => (t as { line?: string }).line === "cut_off")).toBe(true);
    expect(batch.some((t) => (t as { workstreamId?: string }).workstreamId === his)).toBe(true);
    // Each payer's in a turn of its own, one wake after another.
    for (let wake = batch; wake.length > 0; wake = takeWake(area)) {
      await flush(area, wake);
      (hub.clock as unknown as { ms: number }).ms += 1_000;
    }
    expect(sends.filter(about("Work on Bo's report")).map(on)).toEqual([person(bo)]);
    expect(sends.filter(about("was reconnected")).every((s) => !about("Work on Bo's report")(s))).toBe(true);
  } finally {
    stop();
  }
});

test("Bo's order waiting for a ChatGPT sign-in wakes the lead once it changes to Claude, which he has", async () => {
  const { hub, said, area, orders, stop } = twoOrders({ boSignedIn: false });
  try {
    live(hub);
    const claude = "claude-opus-5-5";
    for (const p of [ola, ada, bo]) new ClaudeAccountStore(hub.db).putSubscription(p.personId, signin);
    const his = orders.get(bo.personId)!;
    leftOut(area, [his]);
    await flush(area, [{ kind: "intent", workstreamId: his, text: "Work on Bo's report" }]);
    expect(linesAbout(hub, "Bo report")).toEqual(["Waiting for Bo's ChatGPT sign-ins: none is connected. “Bo report” waits for them."]);
    switches(hub).set(claude, true);
    picks(hub).set(bot, "leads", { model: claude, reasoning: "high" });
    said(ada);
    leadWiring(hub).ports.launch = async () => "new-lead";
    expect(await area.switchSoon(bot)).toBe(true);
    expect(area.wakes.pending(bot, (t) => t.kind === "intent" && t.workstreamId === his)).toBe(true);
  } finally {
    stop();
  }
});

test("Ada and Bo with no sign-in each get one line naming only their own order", async () => {
  const { hub, area, orders, stop } = twoOrders({ boSignedIn: false });
  try {
    live(hub);
    new ModelAccountStore(hub.db, openai).removeSubscription(ada.personId);
    leftOut(area, [...orders.values()]);
    for (const who of [bo, ada]) await flush(area, [{ kind: "intent", workstreamId: orders.get(who.personId)!, text: `Work on ${who.name}'s report` }]);
    expect(linesAbout(hub, "report")).toEqual([
      "Waiting for Bo's ChatGPT sign-ins: none is connected. “Bo report” waits for them.",
      "Waiting for Ada's ChatGPT sign-ins: none is connected. “Ada report” waits for them.",
    ]);
  } finally {
    stop();
  }
});

test("an automation's order with no workspace key or owner sign-in waits with one line, and goes once the owner signs in", async () => {
  const { hub, sends, area, stop } = twoOrders();
  try {
    live(hub);
    new ModelAccountStore(hub.db, openai).removeSubscription(ola.personId);
    sendsOnWake(hub);
    const order = workstream(hub, bot, "Daily report");
    area.records.workstreamPut({ ...order, source: { channel: "automation", by: "automation:daily", text: "Do the daily report", at: AT } });
    leftOut(area, [order.workstreamId]);
    await flush(area, [{ kind: "intent", workstreamId: order.workstreamId, text: "Do the daily report" }]);
    expect(sends.some(about("Do the daily report"))).toBe(false);
    expect(linesAbout(hub, "Daily report")).toHaveLength(1);
    new ModelAccountStore(hub.db, openai).putSubscription(ola.personId, signin);
    signedInAgain(hub);
    expect(area.wakes.pending(bot, (t) => t.kind === "intent" && t.workstreamId === order.workstreamId)).toBe(true);
    (hub.clock as unknown as { ms: number }).ms += 1_000;
    await flush(area, takeWake(area));
    expect(sends.filter(about("Do the daily report"))).toHaveLength(1);
  } finally {
    stop();
  }
});

test("Bo's order waiting for his sign-in across a hub restart wakes the lead once he signs in", async () => {
  const { hub, area, orders, stop } = twoOrders({ boSignedIn: false });
  const next = new Hub(hub.config, hub.db, hub.clock);
  link(next).can = link(hub).can;
  link(next).lacks = link(hub).lacks;
  try {
    live(hub);
    const his = orders.get(bo.personId)!;
    leftOut(area, [his]);
    await flush(area, [{ kind: "intent", workstreamId: his, text: "Work on Bo's report" }]);
    expect(linesAbout(hub, "Bo report")).toHaveLength(1);
    hub.shutdown.abort();
    new ModelAccountStore(next.db, openai).putSubscription(bo.personId, signin);
    signedInAgain(next);
    expect(leads(next).wakes.pending(bot, (t) => t.kind === "intent" && t.workstreamId === his)).toBe(true);
  } finally {
    next.shutdown.abort();
    stop();
  }
});

test("a held message keeps its payer's reset in chat until the lead takes it", async () => {
  const { hub, stop } = twoOrders();
  try {
    live(hub);
    executors(hub).isConnected = () => true;
    executors(hub).callPatient = executors(hub).call;
    wireUsage(hub);
    const meter = usage(hub);
    const resumeAt = "2026-11-08T11:00:00.000Z";
    events(hub).append({ type: "thread.usage_limited", machineId: machine, threadId: "bo-elsewhere", at: AT, summary: "hit limit", data: { model: MODEL, usageClass: "usage_limit", usageAccount: `openai:${bo.personId}`, resumeAt } });
    await meter.drain();
    const { message } = chat(hub).add(bot, { author: "human", person: bo, text: "What did it find?", delivery: "queued", held: true });
    const read = () => chat(hub).byId(message.messageId)!;
    await sendHeld(hub, bot);
    expect(read().payerWait).toBe("Waiting for Bo's ChatGPT account: at its limit until Sun 11:00 UTC.");
    const stamp = read().updatedAt;
    await sendHeld(hub, bot);
    expect(read().updatedAt).toBe(stamp);
    (hub.clock as unknown as { ms: number }).ms = Date.parse(resumeAt) + 1;
    await meter.drain();
    await sendHeld(hub, bot);
    expect(chat(hub).isHeld(read())).toBe(false);
    expect(read().payerWait).toBeUndefined();
  } finally {
    stop();
  }
});

test("Bo's order waiting for his ChatGPT limit to reset wakes the lead once it resets", async () => {
  const { hub, area, orders, stop } = twoOrders();
  try {
    live(hub);
    wireUsage(hub);
    const meter = usage(hub);
    // Bo hit his limit on another thread: his only sign-in is limited until 11:00.
    const resumeAt = "2026-11-08T11:00:00.000Z";
    events(hub).append({ type: "thread.usage_limited", machineId: machine, threadId: "bo-elsewhere", at: AT, summary: "hit limit", data: { model: MODEL, usageClass: "usage_limit", usageAccount: `openai:${bo.personId}`, resumeAt } });
    await meter.drain();
    const his = orders.get(bo.personId)!;
    leftOut(area, [his]);
    await flush(area, [{ kind: "intent", workstreamId: his, text: "Work on Bo's report" }]);
    const line = "Waiting for Bo's ChatGPT account: at its limit until Sun 11:00 UTC.";
    expect(chatState(hub, bot).orderWait).toBe(line);
    expect(linesAbout(hub, "Bo report")).toEqual([`${line} “Bo report” waits for them.`]);
    expect(area.wakes.pending(bot, (t) => t.kind === "intent" && t.workstreamId === his)).toBe(false);
    // The limit resets: the usage meter's tick at the reset wakes the lead for his order, on his sign-in.
    (hub.clock as unknown as { ms: number }).ms = Date.parse(resumeAt) + 1;
    await (meter as unknown as { tick: () => Promise<void> }).tick();
    expect(area.wakes.pending(bot, (t) => t.kind === "intent" && t.workstreamId === his)).toBe(true);
    sendsOnWake(hub);
    await flush(area, takeWake(area));
    expect(chatState(hub, bot).orderWait).toBeUndefined();
  } finally {
    stop();
  }
});

test("Bo's owed order while the lead's machine is offline goes to its queue, never waits for the machine as his", async () => {
  const { hub, area, orders, stop } = twoOrders();
  try {
    live(hub);
    const his = orders.get(bo.personId)!;
    leftOut(area, [his]);
    link(hub).can = link(hub).lacks = () => false;
    area.wakes.wakeOwed(bot);
    expect(linesAbout(hub, "Bo report")).toEqual([]);
    expect(area.wakes.pending(bot, (t) => t.kind === "intent" && t.workstreamId === his)).toBe(true);
  } finally {
    stop();
  }
});

test("Bo's agent's question while he has no sign-in waits with one line, and wakes the lead once he signs in", async () => {
  const { hub, sends, area, orders, stop } = twoOrders({ boSignedIn: false });
  try {
    live(hub);
    sendsOnWake(hub);
    const his = orders.get(bo.personId)!;
    area.records.workstreamPut({ ...area.records.workstreamGet(his)!, brief: { goal: "Report", doneWhen: [] } as never });
    await flush(area, [{ kind: "line", line: "task_waiting", text: "Which report format?", workstreamId: his, ask: { taskId: "T5", questionId: "q" } }]);
    expect(sends).toHaveLength(0);
    expect(linesAbout(hub, "Bo report")).toEqual(["Waiting for Bo's ChatGPT sign-ins: none is connected. “Bo report” waits for them."]);
    new ModelAccountStore(hub.db, openai).putSubscription(bo.personId, signin);
    signedInAgain(hub);
    const wake = takeWake(area) as { workstreamId?: string; line?: string }[];
    expect(wake.some((t) => t.workstreamId === his && t.line === "task_waiting")).toBe(true);
    (hub.clock as unknown as { ms: number }).ms += 1_000;
    await flush(area, wake);
    expect(sends.filter(about("Bo report")).map(on => (on as { modelAccount?: unknown }).modelAccount)).toEqual([person(bo)]);
  } finally {
    stop();
  }
});

test("a restart for Bo whose first message carries his waiting order owes it no second turn", async () => {
  const { hub, said, area, orders, stop } = twoOrders({ boSignedIn: false });
  try {
    live(hub);
    const his = orders.get(bo.personId)!;
    leftOut(area, [his]);
    area.wakes.wakeOwed(bot);
    expect(linesAbout(hub, "Bo report")).toHaveLength(1);
    const claude = "claude-opus-5-5";
    for (const p of [ola, ada, bo]) new ClaudeAccountStore(hub.db).putSubscription(p.personId, signin);
    switches(hub).set(claude, true);
    picks(hub).set(bot, "leads", { model: claude, reasoning: "high" });
    said(bo);
    (hub.clock as unknown as { ms: number }).ms += 1_000;
    const prompts: string[] = [];
    leadWiring(hub).ports.launch = async (_m, req) => {
      prompts.push(req.prompt);
      new ClaudeAccountStore(hub.db).setThreadAccount(machine, "restarted", { kind: "person", personId: bo.personId });
      return "restarted";
    };
    expect(await area.switchSoon(bot)).toBe(true);
    expect(prompts.some((p) => p.includes("Work on Bo's report"))).toBe(true);
    expect(area.wakes.pending(bot, (t) => t.kind === "intent" && t.workstreamId === his)).toBe(false);
  } finally {
    stop();
  }
});

test("Bo's waiting order is woken on his sign-in even behind 100 newer open orders", async () => {
  const { hub, area, orders, stop } = twoOrders({ boSignedIn: false });
  try {
    live(hub);
    const his = orders.get(bo.personId)!;
    leftOut(area, [his]);
    area.wakes.wakeOwed(bot);
    expect(linesAbout(hub, "Bo report")).toHaveLength(1);
    for (let i = 0; i < 100; i++) workstream(hub, bot, `later ${i}`);
    new ModelAccountStore(hub.db, openai).putSubscription(bo.personId, signin);
    signedInAgain(hub);
    expect(area.wakes.pending(bot, (t) => t.kind === "intent" && t.workstreamId === his)).toBe(true);
  } finally {
    stop();
  }
});

test("Bo's order waiting for a limit replayed at hub start, with no thread parked, wakes the lead at the reset's timer", async () => {
  const { hub, area, orders, stop } = twoOrders();
  try {
    live(hub);
    wireUsage(hub);
    const meter = usage(hub);
    const his = orders.get(bo.personId)!;
    const resumeAt = "2026-11-08T11:00:00.000Z";
    // Before the restart, Bo hit his limit on a thread no lead or agent owns now.
    events(hub).append({ type: "thread.usage_limited", machineId: machine, threadId: "bo-elsewhere", at: AT, summary: "hit limit", data: { model: MODEL, usageClass: "usage_limit", usageAccount: `openai:${bo.personId}`, resumeAt } });
    const timers: { ms: number; fire: () => void }[] = [];
    (meter as unknown as { deps: { sleep: (ms: number) => Promise<void> } }).deps.sleep = (ms) => new Promise<void>((fire) => timers.push({ ms, fire }));
    await meter.serve(AbortSignal.abort());
    leftOut(area, [his]);
    area.wakes.wakeOwed(bot);
    expect(linesAbout(hub, "Bo report")).toEqual(["Waiting for Bo's ChatGPT account: at its limit until Sun 11:00 UTC. “Bo report” waits for them."]);
    const reset = timers.filter((t) => t.ms === Date.parse(resumeAt) - Date.parse(AT));
    expect(reset).toHaveLength(1);
    (hub.clock as unknown as { ms: number }).ms = Date.parse(resumeAt) + 1;
    reset[0]!.fire();
    await new Promise((resolve) => setImmediate(resolve));
    await meter.drain();
    expect(area.wakes.pending(bot, (t) => t.kind === "intent" && t.workstreamId === his)).toBe(true);
  } finally {
    stop();
  }
});

test("a restart for Bo whose first message leaves out his waiting short order, past the digest's cap, still owes it a turn", async () => {
  const { hub, said, area, orders, stop } = twoOrders({ boSignedIn: false });
  try {
    live(hub);
    const his = orders.get(bo.personId)!;
    const old = area.records.workstreamGet(his)!;
    area.records.workstreamPut({ ...old, source: { ...old.source, text: old.title } });
    leftOut(area, [his]);
    area.wakes.wakeOwed(bot);
    expect(linesAbout(hub, "Bo report")).toHaveLength(1);
    for (let i = 0; i < 20; i++) {
      const newer = workstream(hub, bot, `later ${i}`);
      area.records.workstreamPut({ ...newer, brief: { goal: "Other", doneWhen: [] } as never });
    }
    const claude = "claude-opus-5-5";
    for (const p of [ola, ada, bo]) new ClaudeAccountStore(hub.db).putSubscription(p.personId, signin);
    switches(hub).set(claude, true);
    picks(hub).set(bot, "leads", { model: claude, reasoning: "high" });
    said(bo);
    (hub.clock as unknown as { ms: number }).ms += 1_000;
    const prompts: string[] = [];
    leadWiring(hub).ports.launch = async (_m, req) => {
      prompts.push(req.prompt);
      new ClaudeAccountStore(hub.db).setThreadAccount(machine, "restarted", { kind: "person", personId: bo.personId });
      return "restarted";
    };
    expect(await area.switchSoon(bot)).toBe(true);
    expect(prompts.some((p) => p.includes(`{workstreamId: "${his}"}`))).toBe(false);
    expect(area.wakes.pending(bot, (t) => t.kind === "intent" && t.workstreamId === his)).toBe(true);
  } finally {
    stop();
  }
});

test("a move that restores the transcript for Bo's unanswered message still owes his separately waiting order a turn", async () => {
  const { hub, area, orders, said, stop } = twoOrders({ boSignedIn: false });
  try {
    live(hub);
    const his = orders.get(bo.personId)!;
    leftOut(area, [his]);
    area.wakes.wakeOwed(bot);
    expect(linesAbout(hub, "Bo report")).toHaveLength(1);
    const other = "other";
    store(hub).machineUpsert({ machineId: other, name: other, nodeVersion: "1", status: "online", lastSeenAt: AT } as never);
    for (const who of [ada, bo, ola]) new ModelAccountStore(hub.db, openai).putSubscription(who.personId, { ...signin, sealedOn: [{ machineId: other, fingerprint: "ab12cd34" }] });
    const can = link(hub).can;
    link(hub).can = (m, c) => c === CAP_SESSION_RESTORE || can(m, c);
    link(hub).lacks = (m, c) => !link(hub).can(m, c);
    (hub.config as { home: string }).home = "";
    hub.area("lead_sync_store", () => ({ transcripts: new Map([[`${machine}/${bot.projectId}`, new TextEncoder().encode("old conversation")]]) }));
    executors(hub).isConnected = () => true;
    (hub.clock as unknown as { ms: number }).ms += 1_000;
    const msg = said(bo);
    const launches: { restore?: true; prompt: string }[] = [];
    leadWiring(hub).ports.launch = async (_m, req) => {
      launches.push(req);
      return "moved";
    };
    await (area as unknown as { launch: (...a: unknown[]) => Promise<unknown> }).launch(bot, store(hub).projectGet(bot), 2, msg.text, false,
      { move: true, targetMachine: other, unanswered: [msg.messageId], transfer: { ids: new Set(), replacements: new Map() } });
    expect(launches.map((l) => l.restore)).toEqual([true]);
    expect(launches[0]!.prompt).not.toContain("Work on Bo's report");
    expect(area.wakes.pending(bot, (t) => t.kind === "intent" && t.workstreamId === his)).toBe(true);
  } finally {
    stop();
  }
});

test("Bo signing in while another agent's result for his order is on its way still tells the lead to check his order's agents", async () => {
  const { hub, area, orders, sends, stop } = twoOrders({ boSignedIn: false });
  try {
    live(hub);
    sendsOnWake(hub);
    const his = orders.get(bo.personId)!;
    area.records.workstreamPut({ ...area.records.workstreamGet(his)!, brief: { goal: "Report", doneWhen: [] } as never });
    await flush(area, [{ kind: "line", line: "task_waiting", text: "Which report format?", workstreamId: his, ask: { taskId: "T5", questionId: "q" } }]);
    expect(linesAbout(hub, "Bo report")).toHaveLength(1);
    area.wakes.trigger(bot, { kind: "line", line: "task_result", text: "Another agent finished", workstreamId: his });
    new ModelAccountStore(hub.db, openai).putSubscription(bo.personId, signin);
    signedInAgain(hub);
    (hub.clock as unknown as { ms: number }).ms += 1_000;
    await flush(area, takeWake(area));
    expect(sends.some((s) => JSON.stringify(s).includes("Check its agents"))).toBe(true);
    expect(hub.db.all<{ t: string | null }>("SELECT payer_turn AS t FROM workstreams WHERE n = 2")).toEqual([{ t: null }]);
  } finally {
    stop();
  }
});

test("Bo's reminder queued for the lead's offline machine and expired undelivered wakes the lead again", async () => {
  const { hub, area, orders, queue, stop } = twoOrders({ boSignedIn: false });
  try {
    live(hub);
    wire(hub);
    const his = orders.get(bo.personId)!;
    area.records.workstreamPut({ ...area.records.workstreamGet(his)!, brief: { goal: "Report", doneWhen: [] } as never });
    await flush(area, [{ kind: "line", line: "task_waiting", text: "Which report format?", workstreamId: his, ask: { taskId: "T5", questionId: "q" } }]);
    link(hub).can = link(hub).lacks = () => false;
    new ModelAccountStore(hub.db, openai).putSubscription(bo.personId, signin);
    signedInAgain(hub);
    (hub.clock as unknown as { ms: number }).ms += 1_000;
    await flush(area, takeWake(area));
    const row = hub.db.all<{ message: string; expires_ms: number; client_request_id: string }>("SELECT * FROM queued_writes")[0]!;
    expect(row.message).toContain("Check its agents");
    (hub.clock as unknown as { ms: number }).ms = row.expires_ms + 1;
    (queue as unknown as { expired: (row: unknown, reason: string) => void }).expired(row, "ttl");
    area.wakes.givenBack(thread, row.client_request_id);
    const wake = takeWake(area) as { workstreamId?: string; line?: string }[];
    expect(wake.some((t) => t.workstreamId === his && t.line === "task_waiting")).toBe(true);
  } finally {
    stop();
  }
});

test("Bo's unanswered message and his order's reminder queued together for the offline machine and expired wake the lead again for his order", async () => {
  const { hub, area, orders, queue, said, stop } = twoOrders({ boSignedIn: false });
  try {
    live(hub);
    wire(hub);
    const his = orders.get(bo.personId)!;
    area.records.workstreamPut({ ...area.records.workstreamGet(his)!, brief: { goal: "Report", doneWhen: [] } as never });
    await flush(area, [{ kind: "line", line: "task_waiting", text: "Which report format?", workstreamId: his, ask: { taskId: "T5", questionId: "q" } }]);
    link(hub).can = link(hub).lacks = () => false;
    new ModelAccountStore(hub.db, openai).putSubscription(bo.personId, signin);
    setFact(hub, bot, [said(bo).messageId], "queued");
    leadWiring(hub).hooks.unansweredAsk = () => dueAskOf(hub, bot, false);
    area.wakes.trigger(bot, { kind: "line", line: "unanswered", text: "unanswered" });
    signedInAgain(hub);
    (hub.clock as unknown as { ms: number }).ms += 1_000;
    await flush(area, takeWake(area));
    const row = hub.db.all<{ message: string; expires_ms: number; client_request_id: string }>("SELECT * FROM queued_writes")[0]!;
    expect(row.message).toContain("Check its agents");
    // Queued, not delivered: the order stays owed, and nothing asks for it again meanwhile.
    expect(hub.db.all<{ t: string | null }>("SELECT payer_turn AS t FROM workstreams WHERE n = 2")).not.toEqual([{ t: null }]);
    area.wakes.wakeOwed(bot);
    expect(area.wakes.pending(bot, (t) => t.workstreamId === his)).toBe(false);
    (hub.clock as unknown as { ms: number }).ms = row.expires_ms + 1;
    (queue as unknown as { expired: (row: unknown, reason: string) => void }).expired(row, "ttl");
    area.wakes.givenBack(thread, row.client_request_id);
    const wake = takeWake(area) as { workstreamId?: string; line?: string }[];
    expect(wake.some((t) => t.workstreamId === his && t.line === "task_waiting")).toBe(true);
  } finally {
    stop();
  }
});

test("Bo's order's reminder queued for the offline machine is owed no second turn once it's delivered", async () => {
  const { hub, area, orders, queue, stop } = twoOrders({ boSignedIn: false });
  try {
    live(hub);
    wire(hub);
    const his = orders.get(bo.personId)!;
    area.records.workstreamPut({ ...area.records.workstreamGet(his)!, brief: { goal: "Report", doneWhen: [] } as never });
    await flush(area, [{ kind: "line", line: "task_waiting", text: "Which report format?", workstreamId: his, ask: { taskId: "T5", questionId: "q" } }]);
    link(hub).can = link(hub).lacks = () => false;
    new ModelAccountStore(hub.db, openai).putSubscription(bo.personId, signin);
    signedInAgain(hub);
    (hub.clock as unknown as { ms: number }).ms += 1_000;
    await flush(area, takeWake(area));
    const row = hub.db.all("SELECT * FROM queued_writes")[0]!;
    // A reconnect's scan right after the queue delivers it, before the chat follower sees write.delivered: no second turn.
    (queue as unknown as { delivered: (row: unknown, sent: unknown, accepted: () => void) => void }).delivered(row, {}, () => {});
    expect(hub.db.all<{ t: string | null }>("SELECT payer_turn AS t FROM workstreams WHERE n = 2")).toEqual([{ t: null }]);
    area.wakes.wakeOwed(bot);
    expect(area.wakes.pending(bot, (t) => t.workstreamId === his)).toBe(false);
  } finally {
    stop();
  }
});

test("Bo's agent's question queued for the offline machine and expired after he signed out waits for him and wakes the lead once he signs in", async () => {
  const { hub, area, orders, queue, stop } = twoOrders({ boSignedIn: true });
  try {
    live(hub);
    wire(hub);
    const his = orders.get(bo.personId)!;
    area.records.workstreamPut({ ...area.records.workstreamGet(his)!, brief: { goal: "Report", doneWhen: [] } as never });
    await flush(area, [{ kind: "line", line: "task_waiting", text: "Which report format?", workstreamId: his, ask: { taskId: "T5", questionId: "q" } }]);
    const row = hub.db.all<{ message: string; expires_ms: number; client_request_id: string }>("SELECT * FROM queued_writes")[0]!;
    expect(row.message).toContain("Which report format?");
    const accounts = new ModelAccountStore(hub.db, openai);
    accounts.removeSubscription(bo.personId);
    (hub.clock as unknown as { ms: number }).ms = row.expires_ms + 1;
    (queue as unknown as { expired: (row: unknown, reason: string) => void }).expired(row, "ttl");
    area.wakes.givenBack(thread, row.client_request_id);
    expect(linesAbout(hub, "Bo report").length).toBe(1);
    accounts.putSubscription(bo.personId, signin);
    signedInAgain(hub);
    const wake = takeWake(area) as { workstreamId?: string; line?: string }[];
    expect(wake.some((t) => t.workstreamId === his && t.line === "task_waiting")).toBe(true);
  } finally {
    stop();
  }
});

test("Bo's agent's question queued behind an earlier queued result for his order, expired after the result was delivered and he signed out, waits for him and wakes the lead once he signs in", async () => {
  const { hub, area, orders, queue, stop } = twoOrders({ boSignedIn: true });
  try {
    live(hub);
    wire(hub);
    const his = orders.get(bo.personId)!;
    area.records.workstreamPut({ ...area.records.workstreamGet(his)!, brief: { goal: "Report", doneWhen: [] } as never });
    await flush(area, [{ kind: "line", line: "task_result", text: "Another agent finished", workstreamId: his }]);
    (hub.clock as unknown as { ms: number }).ms += 60_000;
    await flush(area, [{ kind: "line", line: "task_waiting", text: "Which report format?", workstreamId: his, ask: { taskId: "T5", questionId: "q" } }]);
    const rows = hub.db.all<{ message: string; expires_ms: number; client_request_id: string }>("SELECT * FROM queued_writes ORDER BY write_id");
    expect(rows.map((row) => row.message.includes("Which report format?"))).toEqual([false, true]);
    const q = queue as unknown as { delivered: (row: unknown, sent: unknown, accepted: () => void) => void; expired: (row: unknown, reason: string) => void };
    q.delivered(rows[0], {}, () => {});
    const accounts = new ModelAccountStore(hub.db, openai);
    accounts.removeSubscription(bo.personId);
    (hub.clock as unknown as { ms: number }).ms = rows[1]!.expires_ms + 1;
    q.expired(rows[1], "ttl");
    area.wakes.givenBack(thread, rows[1]!.client_request_id);
    expect(linesAbout(hub, "Bo report").length).toBe(1);
    accounts.putSubscription(bo.personId, signin);
    signedInAgain(hub);
    const wake = takeWake(area) as { workstreamId?: string; line?: string }[];
    expect(wake.some((t) => t.workstreamId === his && t.line === "task_waiting")).toBe(true);
  } finally {
    stop();
  }
});

test("Bo's agent's result and question queued apart for his order, both expired while he's signed out, tell the chat once that it waits for him", async () => {
  const { hub, area, orders, queue, stop } = twoOrders({ boSignedIn: true });
  try {
    live(hub);
    wire(hub);
    const his = orders.get(bo.personId)!;
    area.records.workstreamPut({ ...area.records.workstreamGet(his)!, brief: { goal: "Report", doneWhen: [] } as never });
    await flush(area, [{ kind: "line", line: "task_result", text: "Another agent finished", workstreamId: his }]);
    (hub.clock as unknown as { ms: number }).ms += 60_000;
    await flush(area, [{ kind: "line", line: "task_waiting", text: "Which report format?", workstreamId: his, ask: { taskId: "T5", questionId: "q" } }]);
    const rows = hub.db.all<{ expires_ms: number; client_request_id: string }>("SELECT * FROM queued_writes ORDER BY write_id");
    expect(rows.length).toBe(2);
    const accounts = new ModelAccountStore(hub.db, openai);
    accounts.removeSubscription(bo.personId);
    (hub.clock as unknown as { ms: number }).ms = rows[1]!.expires_ms + 1;
    for (const row of rows) {
      (queue as unknown as { expired: (row: unknown, reason: string) => void }).expired(row, "ttl");
      area.wakes.givenBack(thread, row.client_request_id);
    }
    expect(linesAbout(hub, "Bo report").length).toBe(1);
    accounts.putSubscription(bo.personId, signin);
    signedInAgain(hub);
    const wake = takeWake(area) as { workstreamId?: string; line?: string }[];
    expect(wake.some((t) => t.workstreamId === his && t.line === "task_waiting")).toBe(true);
  } finally {
    stop();
  }
});

test("Bo's agent's question queued for the offline machine stays owed once the queue drops it, even if the hub restarts before the chat hears of it", async () => {
  const { hub, area, orders, queue, stop } = twoOrders({ boSignedIn: true });
  try {
    live(hub);
    wire(hub);
    const his = orders.get(bo.personId)!;
    area.records.workstreamPut({ ...area.records.workstreamGet(his)!, brief: { goal: "Report", doneWhen: [] } as never });
    await flush(area, [{ kind: "line", line: "task_waiting", text: "Which report format?", workstreamId: his, ask: { taskId: "T5", questionId: "q" } }]);
    const row = hub.db.all<{ expires_ms: number; client_request_id: string }>("SELECT * FROM queued_writes")[0]!;
    const accounts = new ModelAccountStore(hub.db, openai);
    accounts.removeSubscription(bo.personId);
    (hub.clock as unknown as { ms: number }).ms = row.expires_ms + 1;
    // Only the queue's own transaction runs: the chat follower never sees write.expired (`givenBack` isn't called).
    (queue as unknown as { expired: (row: unknown, reason: string) => void }).expired(row, "refused");
    expect(hub.db.all<{ t: string | null }>("SELECT payer_turn AS t FROM workstreams WHERE n = 2")).toEqual([{ t: "owed" }]);
    // The restarted hub's scan of owed orders.
    area.wakes.wakeOwed(bot);
    expect(linesAbout(hub, "Bo report").length).toBe(1);
    accounts.putSubscription(bo.personId, signin);
    signedInAgain(hub);
    const wake = takeWake(area) as { workstreamId?: string; line?: string }[];
    expect(wake.some((t) => t.workstreamId === his && t.line === "task_waiting")).toBe(true);
  } finally {
    stop();
  }
});

test("Bo's agent's question in one queued write, expired while another queued write carries his order's reminder, stays owed once that one is delivered", async () => {
  const { hub, area, orders, queue, stop } = twoOrders({ boSignedIn: true });
  try {
    live(hub);
    wire(hub);
    const his = orders.get(bo.personId)!;
    area.records.workstreamPut({ ...area.records.workstreamGet(his)!, brief: { goal: "Report", doneWhen: [] } as never });
    await flush(area, [{ kind: "line", line: "task_waiting", owedTurn: true, text: "“Bo report”: check its agents.", workstreamId: his }]);
    (hub.clock as unknown as { ms: number }).ms += 60_000;
    await flush(area, [{ kind: "line", line: "task_waiting", text: "Which report format?", workstreamId: his, ask: { taskId: "T5", questionId: "q" } }]);
    const rows = hub.db.all<{ message: string; expires_ms: number; client_request_id: string }>("SELECT * FROM queued_writes ORDER BY write_id");
    expect(rows.map((row) => row.message.includes("Which report format?"))).toEqual([false, true]);
    const marker = () => hub.db.all<{ t: string | null }>("SELECT payer_turn AS t FROM workstreams WHERE n = 2")[0]!.t;
    expect(marker()).toBe(`queued:${rows[0]!.client_request_id}`);
    const q = queue as unknown as { delivered: (row: unknown, sent: unknown, accepted: () => void) => void; expired: (row: unknown, reason: string) => void };
    const accounts = new ModelAccountStore(hub.db, openai);
    accounts.removeSubscription(bo.personId);
    (hub.clock as unknown as { ms: number }).ms = rows[1]!.expires_ms + 1;
    q.expired(rows[1], "ttl");
    area.wakes.givenBack(thread, rows[1]!.client_request_id);
    q.delivered(rows[0], {}, () => {});
    expect(marker()).not.toBeNull();
    expect(linesAbout(hub, "Bo report").length).toBe(1);
    accounts.putSubscription(bo.personId, signin);
    signedInAgain(hub);
    const wake = takeWake(area) as { workstreamId?: string; line?: string }[];
    expect(wake.some((t) => t.workstreamId === his && t.line === "task_waiting")).toBe(true);
  } finally {
    stop();
  }
});

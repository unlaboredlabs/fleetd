// Whoever asks pays on a lead beside Claude: each turn of a Codex lead carries its payer's own ChatGPT sign-in
// (`send.modelAccount`), and the node moves the session to it between turns, as a Claude lead's. Two members with fake
// sign-ins on a throwaway hub: one member's turn never runs on the other's sign-in, work no person asked for never on a
// member's, and a payer with none waits with one plain line.
import { afterEach, expect, test } from "bun:test";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { chat } from "../src/hub/chat/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { sendBrief, sendRunId } from "../src/hub/executor/sessions.ts";
import { bindInput, chatInput, type LeadInput } from "../src/hub/leads/inputs.ts";
import { LeadRecords } from "../src/hub/leads/records.ts";
import { link } from "../src/hub/link/server.ts";
import { forLaunch, ModelAccountStore, PROVIDERS } from "../src/hub/model_accounts/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { SessionCall } from "../src/shared/sessions.ts";
import { CAP_CLAUDE_ACCOUNTS, CAP_CODEX, CAP_LAUNCH_AHEAD, CAP_MODEL_ACCOUNTS, CAP_MODEL_TURN_ACCOUNT } from "../src/shared/node_link.ts";
import { writeQueue } from "../src/hub/queue/index.ts";
import { leadLogin } from "../src/hub/leads/usage.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";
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
function hubOf(o: { boSignedIn?: boolean; oldNode?: boolean; machineLogin?: boolean } = {}) {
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
  const caps = [CAP_CLAUDE_ACCOUNTS, CAP_CODEX, CAP_MODEL_ACCOUNTS, ...(o.oldNode ? [] : [CAP_MODEL_TURN_ACCOUNT])];
  link(hub).can = (_, cap) => caps.includes(cap);
  link(hub).lacks = (_, cap) => !caps.includes(cap);
  new LeadRecords(hub.db).leadPut({ projectRef: bot, threadId: thread.threadId, sessionGeneration: 1, startedAt: AT });
  nodeRuns(hub, thread, MODEL, [{ id: "r0", ordinal: 1, status: "completed" }]);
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

test("a fresh launch carrying Ada's and Bo's pending orders starts on Bo's for his message and his order; Ada's goes in a turn of its own, hers", async () => {
  const { hub, said } = hubOf();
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
  expect(launched[0]!.prompt).not.toContain("Work on Ada's report");
  // Ada's order waits in the queue for a turn of its own, bound to her order: her accounts.
  const queued = hub.db.all<{ client_request_id: string; message: string }>("SELECT client_request_id, message FROM queued_writes ORDER BY write_id");
  const hers = queued.find((row) => row.message.includes("Work on Ada's report"));
  expect(hers).toBeDefined();
  const inputs = hub.db.all<{ input: string }>("SELECT input FROM lead_run_inputs").map((row) => JSON.parse(row.input) as LeadInput);
  const bound = inputs.find((input) => input.kind === "background" && input.continuations?.includes(orders.get(ada.personId)!));
  expect(bound && turnPayer(hub, bot, bound)).toEqual({ person: ada.personId });
});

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

test("Ada's order left out of Bo's fresh launch is a draft the queue tracks: a move carries it once, never in Bo's turn", async () => {
  const { hub, said, area, orders, prompts, queue, stop } = twoOrders();
  try {
    leadWiring(hub).ports.launch = async (_m, req) => (prompts.push(req.prompt), "new-lead");
    await area.freshIfDue(bot, "yes", chatInput(said(bo)));
    const hers = orders.get(ada.personId)!;
    expect(queue.queuedDrafts(bot, { machineId: machine, threadId: "new-lead" })).toEqual(new Set([hers]));
    // The lead moves before her turn reaches the node: its first message leaves her order to her own turn, moved along.
    const other = "other";
    store(hub).machineUpsert({ machineId: other, name: other, nodeVersion: "1", status: "online", lastSeenAt: AT });
    const signins = new ModelAccountStore(hub.db, openai);
    for (const who of [ada, bo, ola]) signins.putSubscription(who.personId, { ...signin, sealedOn: [...signin.sealedOn, { machineId: other, fingerprint: "ab12cd34" }] });
    const can = link(hub).can;
    link(hub).can = (m, c) => c === CAP_LAUNCH_AHEAD || can(m, c);
    leadWiring(hub).ports.launch = async (_m, req) => (prompts.push(req.prompt), "moved");
    expect(await area.moveLead(bot, other, "offline")).toBe(true);
    expect(prompts.at(-1)).not.toContain("Work on Ada's report");
    const moved = hub.db.all<{ id: string; message: string }>("SELECT client_request_id AS id, message FROM queued_writes WHERE thread_id = 'moved'");
    const theirs = moved.filter((row) => row.message.includes("Work on Ada's report"));
    expect(theirs).toHaveLength(1);
    const input = hub.db.all<{ input: string }>("SELECT input FROM lead_run_inputs WHERE run_id = ?", [sendRunId({ machineId: other, threadId: "moved" }, theirs[0]!.id)])[0];
    expect(turnPayer(hub, bot, JSON.parse(input!.input) as LeadInput)).toEqual({ person: ada.personId });
  } finally {
    stop();
  }
});

test("Ada's order left out of Bo's fresh launch and closed before her turn goes is never sent", async () => {
  const { hub, said, sends, area, orders, queue, stop } = twoOrders();
  try {
    queue.writer.isConnected = () => true;
    executors(hub).callPatient = executors(hub).call;
    leadWiring(hub).ports.launch = async () => {
      const hers = area.records.workstreamGet(orders.get(ada.personId)!)!;
      area.records.workstreamPut({ ...hers, state: "stopped" });
      return "new-lead";
    };
    await area.freshIfDue(bot, "yes", chatInput(said(bo)));
    await new Promise((resolve) => setImmediate(resolve));
    expect(sends.length).toBeGreaterThan(0);
    expect(sends.some((s) => JSON.stringify(s).includes("Work on Ada's report"))).toBe(false);
    expect(hub.db.all("SELECT 1 FROM queued_writes")).toEqual([]);
  } finally {
    stop();
  }
});

test("Bo's order, with no sign-in of his, waits open for him with one line naming his: never in Ada's launch, restart or wake", async () => {
  const { hub, said, area, orders, queue, stop } = twoOrders({ boSignedIn: false });
  try {
    leadWiring(hub).ports.launch = async () => "new-lead";
    await area.freshIfDue(bot, "yes", chatInput(said(ada)));
    // Never queued to be refused and dropped: it stays open, unqueued, for a turn of his once he can pay for it.
    expect(hub.db.all<{ message: string }>("SELECT message FROM queued_writes").some((row) => row.message.includes("Work on Bo's report"))).toBe(false);
    expect(area.records.workstreamGet(orders.get(bo.personId)!)!.state).toBe("open");
    const lines = events(hub).page(0).events.flatMap((e) => (e.type === "chat.activity" ? [(e.data as { label: string }).label] : []))
      .filter((label) => label.includes("Bo report"));
    expect(lines).toEqual(["Waiting for Bo's ChatGPT sign-ins: none is connected. “Bo report” waits for them."]);
    // It waits for him: no other payer's turn is told to take it up, a wake's digest or a restart for Ada's message.
    expect(area.wakes.digest(bot)).not.toContain("Bo report");
    const restarts: { payer?: Whose; prompt: string }[] = [];
    leadWiring(hub).ports.launch = async (_m, req) => (restarts.push({ ...(req.payer ? { payer: req.payer } : {}), prompt: req.prompt }), "restarted");
    expect(await area.switchSoon(bot)).toBe(true);
    expect(restarts.map((l) => l.payer)).toEqual([{ person: ada.personId }]);
    expect(restarts[0]!.prompt).toContain("Work on Ada's report");
    expect(restarts[0]!.prompt).not.toContain("Bo report");
    expect(restarts[0]!.prompt).not.toContain("Work on Bo's report");
    // Once he signs in, it is his to run again.
    new ModelAccountStore(hub.db, openai).putSubscription(bo.personId, signin);
    expect(area.wakes.digest(bot)).toContain("Bo report");
  } finally {
    stop();
  }
});

// Whoever asks pays on a lead beside Claude: each turn of a Codex lead carries its payer's own ChatGPT sign-in
// (`send.modelAccount`), and the node moves the session to it between turns, as a Claude lead's. Two members with fake
// sign-ins on a throwaway hub: one member's turn never runs on the other's sign-in, work no person asked for never on a
// member's, and a payer with none waits with one plain line.
import { afterEach, expect, test } from "bun:test";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { chat } from "../src/hub/chat/index.ts";
import { send } from "../src/hub/chat/flow.ts";
import { executors } from "../src/hub/executor/index.ts";
import { sendBrief, sendRunId, sendWith } from "../src/hub/executor/sessions.ts";
import { bindInput, chatInput, type LeadInput } from "../src/hub/leads/inputs.ts";
import { LeadRecords } from "../src/hub/leads/records.ts";
import { link } from "../src/hub/link/server.ts";
import { forLaunch, ModelAccountStore, PROVIDERS } from "../src/hub/model_accounts/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { SessionCall } from "../src/shared/sessions.ts";
import { CAP_ACCOUNT_SLOTS, CAP_CLAUDE_ACCOUNTS, CAP_CODEX, CAP_MODEL_ACCOUNTS, CAP_MODEL_TURN_ACCOUNT } from "../src/shared/node_link.ts";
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

test("Grok Build pauses the workspace's key until reset, not the payer's other accounts", async () => {
  const model = "grok-4.7";
  const { hub } = hubOf({ model });
  const accounts = new ClaudeAccountStore(hub.db);
  expect(leadLogin(hub, bot, machine, model, { person: ola.personId }).account).toBeUndefined();
  accounts.putXaiKey({ updatedAt: AT, updatedBy: ola, sealedOn: signin.sealedOn });
  const account = leadLogin(hub, bot, machine, model, { person: ola.personId }).account;
  expect(account).toBe("xai:hub");
  const meter = usage(hub);
  const resumeAt = "2026-11-08T11:00:00.000Z";
  events(hub).append({ type: "thread.usage_limited", machineId: machine, threadId: "elsewhere", at: AT, summary: "hit limit", data: { model, usageClass: "usage_limit", usageAccount: account, resumeAt } });
  await meter.drain();
  expect(meter.outOfCapacity(machine, account, model)).toBe(true);
  expect(meter.outOfCapacity(machine, "openai:hub", model)).toBe(false);
  (hub.clock as unknown as { ms: number }).ms = Date.parse(resumeAt) + 1;
  expect(meter.outOfCapacity(machine, account, model)).toBe(false);
});

for (const provider of PROVIDERS.filter((entry) => entry.name !== "xai")) {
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

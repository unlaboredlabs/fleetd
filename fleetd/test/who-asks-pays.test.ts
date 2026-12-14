// Whoever asks pays: two members with fake Claude accounts and a fake usage limit, on throwaway hubs. Each member's
// work runs on their own account, never on the other's or the owner's; work no person asked for runs on the workspace's
// key, else the owner's; a payer with no account waits with one plain line, and one at a limit waits it out. A person's
// yes opens the order as theirs whatever else happened in the turn. No node, model, credentials or external service.
import { afterEach, expect, test } from "bun:test";
import { accountKey, ClaudeAccountStore, Setup, type Whose, whoseForTask } from "../src/hub/claude_accounts/index.ts";
import { chat } from "../src/hub/chat/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { sendBrief, sendRunId } from "../src/hub/executor/sessions.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { registerLeadCalls } from "../src/hub/leads/calls.ts";
import { bindInput, chatInput, type LeadInput } from "../src/hub/leads/inputs.ts";
import { turnPayer } from "../src/hub/leads/payer.ts";
import { LeadWakes } from "../src/hub/leads/lead_wakes.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { automations } from "../src/hub/automations/index.ts";
import { CAPABILITIES } from "../src/node/index.ts";
import { LeadRecords, readWorkstream } from "../src/hub/leads/records.ts";
import { queuePorts } from "../src/hub/leads/seams.ts";
import { link } from "../src/hub/link/server.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { isoMs } from "../src/hub/store/time.ts";
import { classifyLimit, limitData } from "../src/hub/usage/classify.ts";
import { usage } from "../src/hub/usage/wire.ts";
import type { ClaudeAccount, ClaudeSubscription } from "../src/shared/contracts.ts";
import type { SessionCall } from "../src/shared/sessions.ts";
import { CAP_ACCOUNT_SLOTS, CAP_TURN_ACCOUNT, CAP_CLAUDE_ACCOUNTS, CAP_CODEX } from "../src/shared/node_link.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";
import { nodeRuns, nodeTurn } from "./lead-input.ts";

const bot = PROJECT;
const machine = bot.machineId;
const thread = { machineId: machine, threadId: "lead" };
const ola = { personId: "p_olaolaol", name: "Ola" };
const ada = { personId: "p_adaadaad", name: "Ada" };
const bo = { personId: "p_bobobobo", name: "Bo" };
const AT = "2026-11-08T10:00:00.000Z";
const sealed = [{ machineId: machine, fingerprint: "ab12cd34" }];
const sub = (connectedAt = AT): ClaudeSubscription => ({ connectedAt, sealedOn: sealed });
const key = { sealedOn: sealed, updatedAt: AT, updatedBy: ola };
const person = (personId: string): ClaudeAccount => ({ kind: "person", personId });

let done: (() => void) | undefined;
afterEach(() => {
  done?.();
  done = undefined;
});

/** A setup with Ola the owner, Ada and Bo members, each with an account (but those `without`). */
function setupOf(o: { key?: boolean; membersUseKey?: boolean; without?: string[] } = {}) {
  const subs = new Map<string, ClaudeSubscription>([ada, bo, ola].filter((p) => !o.without?.includes(p.personId)).map((p) => [p.personId, sub()]));
  return new Setup(
    o.key === false ? undefined : key,
    { membersUseHubApi: o.membersUseKey ?? true },
    subs,
    ola.personId,
    new Map([[ola.personId, "owner"], [ada.personId, "member"], [bo.personId, "member"]]),
    undefined,
    new Map([ola, ada, bo].map((p) => [p.personId, p.name])),
  );
}

/** What `whose` work runs on on the machine: an account's key, or the line it waits with. */
function runs(s: Setup, whose: Whose): string {
  const on = s.runsOn(whose, machine);
  return on.kind === "account" ? accountKey(on.account) : on.kind === "refused" ? on.message : on.kind;
}

test("a person's work runs on their own account, never anyone else's; work no one asked for on the key or the owner's", () => {
  const A = { person: ada.personId };
  const B = { person: bo.personId };
  expect(runs(setupOf(), A)).toBe(ada.personId);
  expect(runs(setupOf(), B)).toBe(bo.personId);
  // Without one of their own, the workspace's key where it is theirs to use (key-only teams keep working)...
  expect(runs(setupOf({ without: [bo.personId] }), B)).toBe("hub");
  // ...else one plain line naming whose accounts it needs: never Ada's or the owner's.
  expect(runs(setupOf({ membersUseKey: false, without: [bo.personId] }), B)).toBe("Waiting for Bo's Claude accounts: none is connected.");
  expect(runs(setupOf({ key: false, without: [bo.personId] }), B)).toBe("Waiting for Bo's Claude accounts: none is connected.");
  // Work no person asked for: the workspace's key, else the owner's account, never a member's.
  expect(runs(setupOf(), { hub: true })).toBe("hub");
  expect(runs(setupOf({ key: false }), { hub: true })).toBe(ola.personId);
  expect(runs(setupOf({ key: false, without: [ola.personId] }), { hub: true })).toBe("machine_login");
});

/** A hub with Ola, Ada and Bo; their accounts held on the machine; a node that takes each turn's account. */
function hubOf(o: { membersUseKey?: boolean; oldNode?: boolean } = {}) {
  const t = testHub(Date.parse(AT));
  done = t.done;
  const { hub } = t;
  store(hub).machineUpsert({ machineId: machine, name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT });
  for (const [p, role] of [[ola, "owner"], [ada, "member"], [bo, "member"]] as const) {
    hub.db.conn.query("INSERT INTO people (person_id, name, role, created_ms) VALUES (?, ?, ?, 0)").run(p.personId, p.name, role);
  }
  const accounts = new ClaudeAccountStore(hub.db);
  accounts.putHubApi(key);
  accounts.setSettings({ membersUseHubApi: o.membersUseKey ?? true });
  accounts.putSubscription(ada.personId, sub());
  accounts.putSubscription(bo.personId, sub());
  accounts.putSubscription(ola.personId, sub());
  const caps = [...(o.oldNode ? [] : [CAP_TURN_ACCOUNT, CAP_ACCOUNT_SLOTS]), CAP_CLAUDE_ACCOUNTS, CAP_CODEX];
  link(hub).can = (_, cap) => caps.includes(cap);
  link(hub).lacks = (_, cap) => !caps.includes(cap);
  new LeadRecords(hub.db).leadPut({ projectRef: bot, threadId: thread.threadId, sessionGeneration: 1, startedAt: AT });
  const sends: SessionCall[] = [];
  executors(hub).call = async (_m, _operation, call) => {
    sends.push(call);
    return { kind: "sent" } as never;
  };
  const said = (p: typeof ada, text = "Run the report") => chat(hub).add(bot, { author: "human", person: p, text, delivery: "turn" }).message;
  /** A lead turn dispatched with `input` bound to it: the account its send names. */
  const turn = async (input: LeadInput) => {
    const id = crypto.randomUUID();
    bindInput(hub, bot, thread, sendRunId(thread, id), input);
    await sendBrief(hub, thread, "Go on", id);
    return (sends.at(-1) as { claudeAccount?: ClaudeAccount }).claudeAccount;
  };
  return { hub, accounts, sends, said, turn };
}

test("who asks pays: each member's lead turns run on their own accounts, everything else on the key or the owner's", async () => {
  const { hub, accounts, said, turn } = hubOf();
  // Bo's message: Bo's account, recorded as the thread's; the reply to Ada's next: Ada's.
  expect(await turn(chatInput(said(bo)))).toEqual(person(bo.personId));
  expect(accounts.threadAccountKey(machine, thread.threadId)).toBe(bo.personId);
  expect(await turn(chatInput(said(ada)))).toEqual(person(ada.personId));
  expect(accounts.threadAccountKey(machine, thread.threadId)).toBe(ada.personId);
  // A wake Bo scheduled is Bo's ask; another bot's message or housekeeping is no one's: the workspace's key.
  expect(await turn({ kind: "wake", personId: bo.personId })).toEqual(person(bo.personId));
  expect(await turn({ kind: "background" })).toEqual({ kind: "hub" });
  // With no key, work no person asked for runs on the owner's account, never a member's.
  accounts.removeHubApi();
  expect(await turn({ kind: "background" })).toEqual(person(ola.personId));
  // An input that says nothing of who asked (a usage "continue") goes on as whose the thread already is.
  expect(turnPayer(hub, bot, undefined)).toBeUndefined();
  expect(await turn({ kind: "unknown" })).toEqual(person(ola.personId));
});

test("a payer with no usable account waits with one plain line, never on a teammate's account", async () => {
  const { hub, accounts, said, sends, turn } = hubOf({ membersUseKey: false });
  accounts.removeSubscription(bo.personId);
  const before = sends.length;
  await expect(turn(chatInput(said(bo)))).rejects.toThrow("Waiting for Bo's Claude accounts: none is connected.");
  expect(sends.length).toBe(before);
  // Orders follow their starter: Ada's order runs on Ada's, Bo's waits on Bo's.
  const setup = accounts.setup();
  const order = (p: typeof ada) => {
    const w = new LeadRecords(hub.db).workstreamCreate({
      projectRef: bot, title: "Report", text: "Report", channel: "lead", by: "lead", at: AT, clientRequestId: crypto.randomUUID(),
      startedBy: p,
    } as never).workstream;
    return w.workstreamId;
  };
  expect(runs(setup, whoseForTask(hub.db, setup, order(ada)))).toBe(ada.personId);
  expect(runs(setup, whoseForTask(hub.db, setup, order(bo)))).toBe("Waiting for Bo's Claude accounts: none is connected.");
  // An order whose starter left waits: its follow-ups never move to the key or the owner's account.
  const adas = order(ada);
  hub.db.conn.query("UPDATE people SET removed_ms = 1 WHERE person_id = ?").run(ada.personId);
  expect(turnPayer(hub, bot, { kind: "order", workstreamId: adas })).toEqual({ removed: true });
  const sent = sends.length;
  await expect(turn({ kind: "order", workstreamId: adas })).rejects.toThrow("no longer on this workspace");
  expect(sends.length).toBe(sent);
});

test("with every account removed, a member's turn waits for their own sign-in, never running on the machine's login", async () => {
  const { accounts, said, sends, turn } = hubOf();
  accounts.removeHubApi();
  for (const p of [ola, ada, bo]) accounts.removeSubscription(p.personId);
  const before = sends.length;
  await expect(turn(chatInput(said(bo)))).rejects.toThrow("Waiting for Bo's Claude accounts: none is connected.");
  expect(sends.length).toBe(before);
  // The machine's own login is the owner's: their turns and the hub's keep running on it, as before anything was set up.
  expect(await turn(chatInput(said(ola)))).toBeUndefined();
  expect(await turn({ kind: "background" })).toBeUndefined();
  expect(sends.length).toBe(before + 2);
});

test("a turn keeps its account until a limit, then continues on the same person's roomiest account", async () => {
  const { hub, accounts, said, turn } = hubOf({ membersUseKey: false });
  const meter = usage(hub);
  const second = `${bo.personId}.${"a".repeat(32)}`;
  const third = `${bo.personId}.${"b".repeat(32)}`;
  accounts.putSubscription(second, sub());
  accounts.putSubscription(third, sub());
  expect(await turn(chatInput(said(bo)))).toEqual(person(bo.personId));
  const window = (account: string, utilization: number, limitType = "five_hour") => ({ account, utilization, limitType, status: "allowed" });
  link(hub).accountLimits = () => [window(bo.personId, 0.9), window(second, 0.1), window(second, 0.8, "seven_day"), window(third, 0.3), window(ada.personId, 0)];
  expect(runs(accounts.setup(), { person: bo.personId })).toBe(third);
  expect(await turn(chatInput(said(bo)))).toEqual(person(bo.personId));
  const continued: (ClaudeAccount | undefined)[] = [];
  queuePorts(hub).send = async () => {
    continued.push(await turn({ kind: "unknown" }));
    return {} as never;
  };
  const hit = async (usageAccount: string) => {
    events(hub).append({ at: AT, type: "thread.usage_limited", ...thread, summary: "hit limit", data: { usageAccount, usageClass: "usage_limit", resumeAt: isoMs(Date.parse(AT) + 3600000) } });
    await meter.drain();
  };
  await hit(bo.personId);
  expect(continued).toEqual([{ kind: "person", personId: bo.personId, accountId: third }]);
  expect(accounts.threadAccountKey(machine, thread.threadId)).toBe(third);
  expect(meter.parkedOf(thread)).toBeUndefined();
  await hit(third);
  expect(continued[1]).toEqual({ kind: "person", personId: bo.personId, accountId: second });
  await hit(second);
  expect(continued).toHaveLength(2);
  expect(meter.parkedOf(thread)).toBeDefined();
  expect(runs(accounts.setup(), { person: bo.personId })).toContain("Waiting for Bo's Claude accounts");
  accounts.setSettings({ membersUseHubApi: true });
  expect(runs(accounts.setup(), { person: bo.personId })).toBe("hub");
});

test("without a reset time the current account waits for the meter's check, not an ordinary send", async () => {
  const { hub, accounts, said, turn } = hubOf({ membersUseKey: false });
  const meter = usage(hub);
  await turn(chatInput(said(bo)));
  events(hub).append({ at: AT, type: "thread.usage_limited", ...thread, summary: "hit limit", data: { usageAccount: bo.personId, usageClass: "usage_limit" } });
  await meter.drain();
  const payer = { person: bo.personId };
  expect(accounts.setup().runsOn(payer, machine, bo.personId).kind).toBe("refused");
  expect(accounts.setup().runsOn(payer, machine, { retry: bo.personId })).toEqual({ kind: "account", account: person(bo.personId) });
  expect(accounts.setup().runsOn(payer, machine, { retry: ada.personId }).kind).toBe("refused");
  const checkAt = meter.parkedOf(thread)!.checkAt!;
  (hub.clock as unknown as { ms: number }).ms = Date.parse(checkAt);
  expect(runs(accounts.setup(), payer)).toBe(bo.personId);
});

test("a payer at their usage limit waits it out, never going on on a teammate's account", async () => {
  const { hub, accounts, sends } = hubOf({ membersUseKey: false });
  const u = usage(hub);
  const continued: string[] = [];
  queuePorts(hub).send = async (t) => {
    continued.push(t.threadId);
    return {} as never;
  };
  // Bo's lead turn on his account hits its limit; he may not use the key: it waits, on nobody else's account.
  accounts.setThreadAccount(machine, thread.threadId, person(bo.personId));
  const before = sends.length;
  const limit = classifyLimit({ errorClass: "usage_limit", resetAt: isoMs(Date.parse(AT) + 3_600_000), at: AT, model: "claude-opus-5-5" });
  events(hub).append({
    at: AT, type: "thread.usage_limited", machineId: machine, threadId: thread.threadId, summary: "lead hit a usage limit",
    data: { error: { class: "usage_limit", message: "Claude usage limit reached." }, ...limitData(limit!) },
  });
  await u.drain();
  expect(continued).toEqual([]);
  expect(sends.length).toBe(before);
  expect(u.parkedOf(thread)).toBeDefined();
  expect(accounts.threadAccountKey(machine, thread.threadId)).toBe(bo.personId);
});

/** A linked lead's turn on `model` with `runs` and a person's chat, its lead calls answered. */
function leadHub() {
  const t = testHub(Date.parse(AT));
  done = t.done;
  const { hub } = t;
  for (const p of [ola, ada, bo]) {
    hub.db.conn.query("INSERT INTO people (person_id, name, role, created_ms) VALUES (?, ?, ?, 0)").run(p.personId, p.name, p === ola ? "owner" : "member");
  }
  registerLeadCalls(hub);
  new LeadRecords(hub.db).leadPut({ projectRef: bot, threadId: thread.threadId, sessionGeneration: 1, startedAt: AT });
  const said = (p: typeof ada, text: string) => chat(hub).add(bot, { author: "human", person: p, text, delivery: "turn" }).message;
  const bind = (input: LeadInput) => {
    const run = crypto.randomUUID();
    bindInput(hub, bot, thread, run, input);
    return run;
  };
  const brief = (requestedBy?: string) =>
    leadCalls(hub).answer(bot.machineId, {
      id: crypto.randomUUID(), cwd: "/srv/shop", threadId: thread.threadId,
      call: { op: "brief_create", text: "Export", ...(requestedBy === undefined ? {} : { requestedBy }), brief: { goal: "Export", why: "Asked", constraints: [], pointers: [], doneWhen: ["Ready"] } },
    });
  return { hub, said, bind, brief };
}

test("Tern's case: a timestamp-only update on a linked Codex lead, then the lead briefs from the person's yes", async () => {
  const { hub, said, bind, brief } = leadHub();
  const yes = said(bo, "Yes, go ahead");
  const model = "gpt-6.3-astra";
  nodeRuns(hub, thread, model, [{ id: bind(chatInput(yes)), ordinal: 1, status: "running" }]);
  // The node's next frame only moves the session's timestamp; the hub hasn't applied it yet.
  const tracked = executors(hub).tracked(thread)!.summary;
  const later = new Date(Date.parse(AT) + 1000).toISOString();
  (executors(hub) as unknown as { slot(m: string): { inbox: unknown[] } }).slot(machine).inbox.push({
    seq: 2, at: later, event: { type: "session_updated", ...tracked, sessionId: thread.threadId, updatedAt: later },
  });
  expect(await brief(yes.messageId)).toMatchObject({ result: { workstreamId: "W1" } });
  expect(readWorkstream(hub.db.conn, "W1")?.startedBy).toEqual(bo);
});

test("a delayed yes: the person's reply in an earlier turn opens the order as theirs in a later, unattended one", async () => {
  const { hub, said, bind, brief } = leadHub();
  const yes = said(ada, "Yes, do the export");
  nodeTurn(hub, thread, [bind(chatInput(yes))]);
  // The lead briefs a turn later, woken by an agent's result: no person's words are in that turn.
  nodeTurn(hub, thread, [bind({ kind: "background" })]);
  expect(await brief(yes.messageId)).toMatchObject({ result: { workstreamId: "W1" } });
  expect(readWorkstream(hub.db.conn, "W1")?.startedBy).toEqual(ada);
  const setup = new ClaudeAccountStore(hub.db).setup();
  expect(whoseForTask(hub.db, setup, "W1")).toEqual({ person: ada.personId });
});

test("a delayed yes opens the order as theirs even when another person spoke in the briefing turn", async () => {
  const { hub, said, bind, brief } = leadHub();
  const yes = said(ada, "Yes, do the export");
  nodeTurn(hub, thread, [bind(chatInput(yes))]);
  // The lead briefs Ada's export while answering Bo's next message.
  nodeTurn(hub, thread, [bind(chatInput(said(bo, "How is the build?")))]);
  expect(await brief(yes.messageId)).toMatchObject({ result: { workstreamId: "W1" } });
  expect(readWorkstream(hub.db.conn, "W1")?.startedBy).toEqual(ada);
});

test("with no message named, the one person who asked in the turn is who asked, whatever else came in with it", async () => {
  const { hub, said, bind, brief } = leadHub();
  // Bo's ask batched with an agent's result: Bo's order, never a shared one on the key or the owner's account.
  nodeTurn(hub, thread, [bind(chatInput(said(bo, "Export the list"))), bind({ kind: "background" })]);
  expect(await brief()).toMatchObject({ result: { workstreamId: "W1" } });
  expect(readWorkstream(hub.db.conn, "W1")?.startedBy).toEqual(bo);
  // A turn no person's word entered opens shared work.
  nodeTurn(hub, thread, [bind({ kind: "background" })]);
  expect(await brief()).toMatchObject({ result: { workstreamId: "W2" } });
  expect(readWorkstream(hub.db.conn, "W2")?.startedBy).toBeUndefined();
  // One that can't be read (a run dispatch bound nothing to) opens nothing until the lead names whose ask it is.
  said(ada, "Export it too");
  nodeTurn(hub, thread, ["unbound"]);
  expect(JSON.stringify(await brief())).toContain("can't be read whole");
  expect(readWorkstream(hub.db.conn, "W3")).toBeUndefined();
});

test("a person's scheduled wake, or a recovery of their unanswered message, opens the order as theirs with no message named", async () => {
  const { hub, said, bind, brief } = leadHub();
  // Bo's wake fires on the lead's thread: there is no chat message to cite, and the order is still Bo's.
  nodeTurn(hub, thread, [bind({ kind: "wake", personId: bo.personId })]);
  expect(await brief()).toMatchObject({ result: { workstreamId: "W1" } });
  expect(readWorkstream(hub.db.conn, "W1")?.startedBy).toEqual(bo);
  // After a restart, the recovery hands the lead Ada's unanswered ask: hers, never shared on the owner's plan.
  const ask = said(ada, "Export the list");
  nodeTurn(hub, thread, [bind({ kind: "unknown", unanswered: [ask.messageId] })]);
  expect(await brief()).toMatchObject({ result: { workstreamId: "W2" } });
  expect(readWorkstream(hub.db.conn, "W2")?.startedBy).toEqual(ada);
  // One that hands back two people's asks opens nothing until the lead names whose ask it is.
  const bos = said(bo, "Export mine too");
  nodeTurn(hub, thread, [bind({ kind: "unknown", unanswered: [said(ada, "And the totals").messageId, bos.messageId] })]);
  expect(JSON.stringify(await brief())).toContain("say whose ask this order is");
  expect(readWorkstream(hub.db.conn, "W3")).toBeUndefined();
  expect(await brief(bos.messageId)).toMatchObject({ result: { workstreamId: "W3" } });
  expect(readWorkstream(hub.db.conn, "W3")?.startedBy).toEqual(bo);
});

test("an automation's orders are its maker's: they run on that person's accounts", () => {
  const { hub } = hubOf();
  const [made] = automations(hub).create({ projectRef: bot, name: "Report", prompt: "Report", by: "human", person: ada, webhook: false, confirmed: true });
  expect(made.askedBy).toEqual(ada);
  const [, run] = automations(hub).open(made.automationId, { kind: "manual", by: "human" });
  expect(readWorkstream(hub.db.conn, run.workstreamId!)?.startedBy).toEqual(ada);
  const setup = new ClaudeAccountStore(hub.db).setup();
  expect(whoseForTask(hub.db, setup, run.workstreamId!)).toEqual({ person: ada.personId });
  // One made before its maker was recorded stays shared, as it was.
  const [older] = automations(hub).create({ projectRef: bot, name: "Digest", prompt: "Digest", by: "human", webhook: false, confirmed: true });
  const [, shared] = automations(hub).open(older.automationId, { kind: "manual", by: "human" });
  expect(readWorkstream(hub.db.conn, shared.workstreamId!)?.startedBy).toBeUndefined();
});

test("two members' order results in one wake wake the lead once per payer, never on the hub's account", async () => {
  const { hub } = hubOf();
  const order = (p: typeof ada | undefined) =>
    new LeadRecords(hub.db).workstreamCreate({
      projectRef: bot, title: "Report", text: "Report", channel: "lead", by: "lead", at: AT, clientRequestId: crypto.randomUUID(),
      ...(p ? { startedBy: p } : {}),
    } as never).workstream.workstreamId;
  const [a, b, shared] = [order(ada), order(bo), order(undefined)];
  const wakes = new LeadWakes(hub);
  const later: unknown[] = [];
  wakes.trigger = (_r, t) => void later.push(t);
  const sent: string[] = [];
  leadWiring(hub).ports.send = async (_t, message) => {
    sent.push(message);
    return false;
  };
  const result = (workstreamId: string) => ({ kind: "line", line: "task_result", workstreamId, text: `${workstreamId} is done` }) as const;
  await wakes["flushInner"](bot, [result(a), result(b), result(shared)]);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain(`${a} is done`);
  expect(sent[0]).not.toContain(`${b} is done`);
  expect(later).toEqual([result(b), result(shared)]);
});

test("a node that can't take each turn's account never runs another person's turn on the lead's account", async () => {
  expect(CAPABILITIES).toContain(CAP_TURN_ACCOUNT);
  const { accounts, said, sends, turn } = hubOf({ oldNode: true });
  accounts.removeHubApi();
  accounts.setThreadAccount(machine, thread.threadId, person(ola.personId));
  // The owner's own turn goes on as before, on the account its session runs on...
  expect(await turn(chatInput(said(ola)))).toBeUndefined();
  // ...but Bo's waits for the node's update, never running on the owner's.
  const before = sends.length;
  await expect(turn(chatInput(said(bo)))).rejects.toThrow("too old");
  expect(sends.length).toBe(before);
});

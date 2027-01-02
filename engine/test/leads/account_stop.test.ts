// A model's account refused for something only a person can end (src/vault/account_stop.ts): out of credit, a key
// revoked, a person's sign-in gone. The bot needs whoever can fix it, its row and its key's say why, fleetd looks at the
// key by itself without starting anything, and every bot stopped on it goes on once when it answers. Two instances run
// everything; the write queue, the launch and the machine's link are fakes that record what they were asked.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { ClaudeTest, PersonId } from "fleetd/contracts";
import { CAP_ACCOUNT_SLOTS, CAP_CLAUDE_ACCOUNTS, CAP_CODEX, CAP_KEY_FALLBACK, CAP_MODEL_TURN_ACCOUNT, CAP_OPENAI_KEY_TEST, CAP_TURN_ACCOUNT, CAP_XAI_KEY_TEST } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Tx } from "../../src/area.ts";
import { TurnFailed, turns } from "../../src/artifacts/turn.ts";
import { stopOf } from "../../src/chat/activity.ts";
import { add, state } from "../../src/chat/messages.ts";
import type { Instance } from "../../src/instance.ts";
import { check, startsSettled } from "../../src/leads/follow.ts";
import { wakeLead } from "../../src/leads/lead_wakes.ts";
import { ports, STARTS } from "../../src/leads/ports.ts";
import { goesOn, signedInAgain } from "../../src/leads/signed_in.ts";
import { links } from "../../src/link/area.ts";
import { statusRows } from "../../src/status/rows.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { hold, limitHit } from "../../src/tasks/usage/usage.ts";
import { LOOK_JOB, type RowStop, tested, waitsWords } from "../../src/vault/account_stop.ts";
import { directTurn } from "../../src/vault/turn_account.ts";
import { byPerson, viewing } from "../../src/viewer.ts";
import { limitBot, project, type TestDb, team, stopCluster, startPair, whole } from "../harness.ts";
import { settleLeadChecks } from "./turn.ts";

const START = Date.UTC(2031, 4, 6, 7, 8, 9);
const MIN = 60_000;
let now = START;
const clock = { now: () => now };
const iso = (ms: number) => new Date(ms).toISOString();

const CREDIT = { class: "invalid_request", message: 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}' };
const REVOKED = { class: "auth", message: 'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}' };
const QUOTA = { class: "usage_limit", message: "You exceeded your current quota, please check your plan and billing details. (insufficient_quota)" };
const HELD = [{ machineId: RUNNER_ID, fingerprint: "ab12cd34" }];
const LINE = "Claude key is out of credit";

let db: TestDb;
let one: Instance;
let two: Instance;
let t: string;
let teams = 0;
const sent: { team: string; thread: string; message: string }[] = [];
const launched: string[] = [];
/** Every call the machine's link carried, and what the key's test answers. */
const asked: string[] = [];
let answers = false;

const as = <T>(work: (tx: Bun.SQL) => Promise<T>): Promise<T> =>
  db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${t}, true)`;
    return await work(tx as unknown as Bun.SQL);
  });
const inTx = <T>(work: (tx: Tx) => Promise<T>) => whole(one.service.db, t, work);

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
  for (const inst of [one, two]) {
    Object.assign(executors(inst.service).views, { messages: async () => [], runs: async () => [] });
    ports(inst.service).turns = {
      send: async (run, thread, message) => {
        sent.push({ team: run.team, thread: thread.threadId, message });
        return { queued: false };
      },
      usageHold: async () => undefined,
    };
    ports(inst.service).starts = { ...STARTS, launch: async (_s, _t, _m, input) => (launched.push(input.projectId), `th-new-${launched.length}`) };
    links(inst.service).request = (async (_team: string, _machine: string, frame: { call: { op: string } }) => {
      asked.push(frame.call.op);
      return { result: { ok: { kind: "tested", ok: answers, ...(answers ? {} : { error: "HTTP 400: Your credit balance is too low" }) } } };
    }) as never;
  }
});
afterAll(() => stopCluster(db, one, two));
/** A team of its own: Ada its owner, Bo a member, fleetd's computers holding its Claude and OpenAI keys. */
beforeEach(async () => {
  now = START;
  answers = false;
  sent.length = launched.length = asked.length = 0;
  t = await team(db, `t${++teams}`);
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t}, 'p_owneraaa', 'Ada', 'owner', 0), (${t}, 'p_memberbb', 'Bo', 'member', 1)`;
  await as(async (tx) => {
    const [c] = await tx<{ connection_id: string }[]>`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', ${RUNNER_ID}) returning connection_id`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner, capabilities)
      values (${RUNNER_ID}, ${c!.connection_id}, 1, 0, '{}'::jsonb, ${[CAP_CLAUDE_ACCOUNTS, CAP_OPENAI_KEY_TEST, CAP_CODEX, CAP_TURN_ACCOUNT, CAP_XAI_KEY_TEST]}::jsonb)`;
    const key = { sealedOn: HELD, updatedAt: iso(START - MIN), lastTest: { at: iso(START - MIN), machineId: RUNNER_ID, ok: true } };
    await tx`insert into claude_accounts (account, data) values ('hub', ${key}::jsonb), ('openai', ${key}::jsonb)`;
  });
});

/** A bot of the team on `machineId` whose lead's thread runs on `account`. */
async function bot(projectId: string, account = "hub", machineId: string = RUNNER_ID) {
  const r = { machineId, projectId };
  const thread = { machineId, threadId: `th-${projectId}` };
  await project(db, t, r.machineId, projectId);
  await as(async (tx) => {
    await tx`update projects set data = ${{ ...r, title: projectId, workspaceRoot: `/work/${projectId}`, kind: "project" }}::jsonb where project_id = ${projectId}`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values (${r.machineId}, ${projectId}, ${thread.threadId}, '2030-01-01T00:00:00.000Z', 1)`;
    await tx`insert into thread_accounts (machine_id, thread_id, account) values (${thread.machineId}, ${thread.threadId}, ${account})`;
  });
  const event = (type: string, data: Record<string, unknown> = {}) =>
    as((tx) => tx`insert into events (created_ms, type, machine_id, data) values (${now}, ${type}, ${thread.machineId}, ${{ at: iso(now), type, summary: type, ...thread, data }}::jsonb)`);
  let runs = 0;
  return {
    r,
    thread,
    event,
    /** A turn that begins now and ends `type` a second later. */
    turn: async (type: string, error?: { class: string; message: string }) => {
      const runId = `${projectId}-run-${++runs}`;
      await event("thread.started", { runId });
      now += 1000;
      await event(type, { runId, ...(error ? { endCause: "failed", error } : {}) });
      await settle();
    },
    state: () => inTx((tx) => state(tx, clock, r, false)),
    row: async () => (await inTx((tx) => statusRows(one.service, tx, CALLER, clock))).find((x) => x.projectRef.projectId === projectId),
    told: () => sent.filter((s) => s.thread === thread.threadId).map((s) => s.message),
    say: (author: "human" | "lead", text: string) => inTx((tx) => add(tx, clock, r, { author, text })),
  };
}
const CALLER = { keyId: "K", name: "k", prefix: "fld_", grants: [{ role: "read" as const, machines: "*" as const }], createdAt: "" };

/** Both instances follow the team's events and run the leads' jobs; never a look before its time. */
const settle = () => settleLeadChecks(db, [one, two], t, { rounds: 4, scopeTeam: true });
/** Minutes until each queued look. */
const looks = async () => (await db.admin<{ min: number }[]>`select round(extract(epoch from due_at - now()) / 60)::int as min from jobs where team_id = ${t} and kind = ${LOOK_JOB}`).map((j) => j.min);
/** The queued look's time comes, on both instances at once. */
async function look(): Promise<void> {
  const [next] = await looks();
  now += (next ?? 0) * MIN;
  await db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${t} and kind = ${LOOK_JOB}`;
  await Promise.all([one.jobs(), two.jobs()]);
  await settle();
}
const key = async (account = "hub") => (await db.admin<{ data: { lastTest: ClaudeTest; stop?: RowStop } }[]>`select data from claude_accounts where team_id = ${t} and account = ${account}`)[0]!.data;

test("a workspace key out of credit: the bot needs its owners and admins, its row and the key's say why, and the apps are told", async () => {
  const b = await bot("shop");
  await b.say("human", "Build the shop.");
  await b.turn("thread.failed", CREDIT);
  const s = await b.state();
  expect(s).toMatchObject({ needsYou: true, needsYouFor: ["p_owneraaa"], waitEndedNotice: { tone: "danger", stop: { why: "credit", provider: "claude", line: LINE } } });
  expect(s.waitEndedNotice?.label).toStartWith(LINE);
  expect(await b.row()).toMatchObject({ state: "waiting_on_you", blockedReason: LINE, items: [{ group: "waiting_on_you", title: LINE }] });
  expect((await key()).lastTest).toMatchObject({ ok: false, error: expect.stringContaining("This key is out of credit") });
  const [heard] = await db.admin<{ data: unknown }[]>`select data #> '{data}' as data from events where team_id = ${t} and type = 'chat.waiting' order by seq desc limit 1`;
  expect(heard?.data).toMatchObject({ needsYou: true, waitEndedNotice: { stop: { why: "credit", line: LINE } } });
  const [line] = await db.admin<{ data: unknown }[]>`select data #> '{data}' as data from events where team_id = ${t} and type = 'chat.activity' order by seq desc limit 1`;
  expect(line?.data).toMatchObject({ endsWait: true, stop: { why: "credit", provider: "claude", line: LINE } });
  expect(sent).toEqual([]);
});

test("fleetd looks at the key by itself, once for every bot on it, ever less often, and starts nothing; when it answers each goes on once, with what came in meanwhile", async () => {
  const [b, c] = [await bot("shop"), await bot("blog")];
  await b.turn("thread.failed", CREDIT);
  await c.turn("thread.failed", CREDIT);
  // An agent's result comes in while it is stopped: no turn starts to be refused.
  await inTx((tx) => wakeLead(tx, clock, b.r, { kind: "line", line: "task_result", text: "- The checkout page is done." }));
  await settle();
  expect(sent).toEqual([]);
  const waits: number[] = [];
  for (let i = 0; i < 6; i++) {
    const due = await looks();
    expect(due).toHaveLength(1);
    waits.push(due[0]!);
    await look();
  }
  expect(waits).toEqual([1, 2, 5, 10, 15, 15]);
  expect(asked).toEqual(Array(6).fill("claude_account_test"));
  expect([sent, launched]).toEqual([[], []]);
  expect((await b.state()).needsYou).toBe(true);

  answers = true;
  await look();
  expect(b.told()).toHaveLength(1);
  expect(b.told()[0]).toContain("The account you run on works again.");
  expect(b.told()[0]).toContain("The checkout page is done.");
  expect(c.told()).toHaveLength(1);
  expect(await b.state()).toMatchObject({ needsYou: false });
  expect((await b.state()).waitEndedNotice).toBeUndefined();
  expect((await key()).lastTest.ok).toBe(true);
  expect(await looks()).toEqual([]);
  await b.turn("thread.completed");
  expect((await key()).stop).toBeUndefined();
  await settle();
  expect(sent).toHaveLength(2);
  expect(asked).toHaveLength(7);
});

test("a day on, or when the key passes and then can't pay for a turn twice, it is looked at every hour", async () => {
  const b = await bot("shop");
  await b.turn("thread.failed", CREDIT);
  await look();
  now += 25 * 60 * MIN;
  await look();
  expect(await looks()).toEqual([60]);

  const p = await bot("poor", "openai:hub");
  await db.admin`delete from jobs where team_id = ${t} and kind = ${LOOK_JOB}`;
  answers = true;
  for (const next of [1, 1, 60, 60]) {
    await p.turn("thread.usage_limited", QUOTA);
    expect(await looks()).toEqual([next]);
    await look();
  }
  expect(p.told()).toHaveLength(4);
});

test("OpenAI's insufficient quota is the same stop, and the usage layer doesn't go on with it by itself", async () => {
  const b = await bot("shop", "openai:hub");
  await b.turn("thread.usage_limited", QUOTA);
  expect(await b.state()).toMatchObject({ needsYou: true, waitEndedNotice: { stop: { why: "credit", provider: "openai", line: "OpenAI key is out of credit" } } });
  expect((await key("openai")).lastTest.ok).toBe(false);
  await inTx((tx) => limitHit({ tx, team: t, clock, service: one.service }, b.thread.machineId, b.thread.threadId, { seq: 1, at: iso(now), type: "thread.usage_limited", ...b.thread, summary: "limit", data: { error: QUOTA, usageAccount: "openai:hub" } } as never));
  expect(await inTx((tx) => hold(tx, clock, b.thread))).toBeUndefined();
});

/** The team's own computer `m1`, linked, holding the workspace's Claude key, with the `limits` it reports. */
async function machine(limits: unknown[] = []): Promise<void> {
  await as(async (tx) => {
    const [c] = await tx<{ connection_id: string }[]>`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', 'm1') returning connection_id`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner, capabilities, load)
      values ('m1', ${c!.connection_id}, 1, 0, '{}'::jsonb, ${[CAP_CLAUDE_ACCOUNTS, CAP_ACCOUNT_SLOTS, CAP_TURN_ACCOUNT, CAP_MODEL_TURN_ACCOUNT, CAP_KEY_FALLBACK]}::jsonb, ${{ limits }}::jsonb)`;
    await tx`update claude_accounts set data = jsonb_set(data, '{sealedOn}', data -> 'sealedOn' || ${[{ machineId: "m1", fingerprint: "ab12cd34" }]}::jsonb) where account = 'hub'`;
  });
}
/** A person's Claude sign-in `account`, held on `machineId`. */
const signin = (account: string, machineId = "m1") =>
  as((tx) => tx`insert into claude_accounts (account, data) values (${account}, ${{ connectedAt: iso(START - MIN), sealedOn: [{ machineId, fingerprint: "ab12cd34" }] }}::jsonb)`);
const EXPIRED = { class: "auth", message: "OAuth token has expired. Please run /login" };

test("a turn under way as its thread moves to the person's second sign-in ends on the one it began on: that one takes the refusal", async () => {
  const second = `p_memberbb.${"f".repeat(32)}`;
  await machine([{ account: "p_memberbb", observedAt: iso(START), resetsAt: iso(START + 60 * MIN), limitType: "week", utilization: 1, status: "rejected" }]);
  await signin("p_memberbb");
  await signin(second);
  const b = await bot("shop", "p_memberbb", "m1");
  await b.event("thread.started", { runId: "r1", usageAccount: "p_memberbb" });
  expect((await inTx((tx) => directTurn(tx, b.thread))).key).toBe(second);
  now += 1000;
  await b.event("thread.failed", { runId: "r1", endCause: "failed", error: EXPIRED, usageAccount: "p_memberbb" });
  await settle();
  expect((await key(second)).stop).toBeUndefined();
  expect((await key("p_memberbb")).stop).toMatchObject({ why: "signed_out" });
});

test("a turn under way as its person's sign-in is removed: the workspace's key its thread moved to takes no refusal", async () => {
  await machine();
  await signin("p_memberbb");
  const b = await bot("shop", "p_memberbb", "m1");
  await b.event("thread.started", { runId: "r1", usageAccount: "p_memberbb" });
  await as((tx) => tx`delete from claude_accounts where account = 'p_memberbb'`);
  expect((await inTx((tx) => directTurn(tx, b.thread))).key).toBe("hub");
  now += 1000;
  await b.event("thread.failed", { runId: "r1", endCause: "failed", error: EXPIRED, usageAccount: "p_memberbb" });
  await settle();
  expect((await key()).stop).toBeUndefined();
  expect((await key()).lastTest).toMatchObject({ ok: true });
});

test("an account an event names that its machine doesn't hold takes no refusal, and the thread's own neither", async () => {
  await machine();
  await signin("p_memberbb");
  // Ada's sign-in is held on fleetd's computers alone.
  await signin("p_owneraaa", RUNNER_ID);
  const b = await bot("shop", "p_memberbb", "m1");
  await b.event("thread.started", { runId: "named-1" });
  now += 1000;
  await b.event("thread.failed", { runId: "named-1", endCause: "failed", error: EXPIRED, usageAccount: "p_owneraaa" });
  await settle();
  expect((await key("p_owneraaa")).stop).toBeUndefined();
  expect((await key("p_memberbb")).stop).toBeUndefined();
  expect(await looks()).toEqual([]);
});

test("a person's Test that passes, or a new key saved, brings a revoked key's bots back at once and once", async () => {
  const b = await bot("shop");
  await b.turn("thread.failed", REVOKED);
  expect((await b.state()).waitEndedNotice?.stop).toEqual({ why: "key", provider: "claude", line: "Claude key was refused" });
  const pass = { at: iso(now), machineId: RUNNER_ID, ok: true };
  expect(await inTx((tx) => tested(tx, "hub", pass))).toBe(true);
  await Promise.all([one, two].map((i) => signedInAgain({ service: i.service, team: t, clock })));
  await settle();
  expect(b.told()).toHaveLength(1);

  await b.turn("thread.failed", REVOKED);
  await as((tx) => tx`update claude_accounts set data = ${{ sealedOn: HELD, updatedAt: iso(now) }}::jsonb where account = 'hub'`);
  await Promise.all([one, two].map((i) => signedInAgain({ service: i.service, team: t, clock })));
  await settle();
  expect(b.told()).toHaveLength(2);
  expect((await b.state()).needsYou).toBe(false);
});

test("a key that works again brings back a limited bot too, when whoever saved it isn't on that bot", async () => {
  const [open, limited] = [await bot("shop"), await bot("hr")];
  for (const b of [open, limited]) await b.turn("thread.failed", REVOKED);
  await limitBot(db, t, limited.r, []);
  expect(await inTx((tx) => tested(tx, "hub", { at: iso(now), machineId: RUNNER_ID, ok: true }))).toBe(true);
  await viewing(byPerson("p_memberbb" as PersonId), () => signedInAgain({ service: one.service, team: t, clock }));
  await settle();
  expect([open.told().length, limited.told().length]).toEqual([1, 1]);
});

test("a person's own sign-in refused waits on that person alone, and isn't looked at; signed in again during the turn, it goes on", async () => {
  await as((tx) => tx`insert into claude_accounts (account, data) values ('p_memberbb', ${{ connectedAt: iso(START - MIN), sealedOn: HELD }}::jsonb)`);
  const b = await bot("shop", "p_memberbb");
  await b.turn("thread.failed", { class: "auth", message: "OAuth token has expired. Please run /login" });
  expect(await b.state()).toMatchObject({ needsYou: true, needsYouFor: ["p_memberbb"], waitEndedNotice: { stop: { why: "signed_out", line: "Claude sign-in ended", person: "p_memberbb" } } });
  expect(await looks()).toEqual([]);
  // The apps hear whose it is, so that person gets the button to Settings.
  const [heard] = await db.admin<{ data: unknown }[]>`select data #> '{data}' as data from events where team_id = ${t} and type = 'chat.waiting' order by seq desc limit 1`;
  expect(heard?.data).toMatchObject({ waitEndedNotice: { stop: { person: "p_memberbb" } } });

  const c = await bot("blog", "p_memberbb");
  await as((tx) => tx`update claude_accounts set data = ${{ connectedAt: iso(now + 500), sealedOn: HELD }}::jsonb where account = 'p_memberbb'`);
  await c.turn("thread.failed", { class: "auth", message: "OAuth token has expired. Please run /login" });
  expect((await c.state()).needsYou).toBe(false);
  expect(c.told()).toHaveLength(1);
});

test("an agent waiting on a person's second sign-in names that person; once they have left, it is the owners' and admins' to end", async () => {
  const second = `p_memberbb.${"a".repeat(32)}`;
  const stop = { why: "signed_out" as const, provider: "openai", line: "ChatGPT sign-in ended" };
  const b = await bot("shop");
  await as(async (tx) => {
    await tx`insert into model_accounts (provider, account, data) values ('openai', ${second}, ${{ connectedAt: iso(START - MIN), stop: { ...stop, at: iso(now), looks: 0 } }}::jsonb)`;
    await tx`insert into tasks (machine_id, project_id, workstream_id, state, data) values (${b.r.machineId}, 'shop', 'W1', 'queued', ${{ queuedReason: waitsWords(stop) }}::jsonb)`;
  });
  const said = await b.state();
  expect(said.needsYouFor).toEqual(["p_memberbb"]);
  expect(said.waitEndedNotice?.stop).toEqual({ ...stop, person: "p_memberbb" });
  await as((tx) => tx`update people set removed_ms = 1 where person_id = 'p_memberbb'`);
  const left = await b.state();
  expect(left.needsYouFor).toEqual(["p_owneraaa"]);
  expect(left.waitEndedNotice?.stop).toEqual(stop);
});

test("another bot's turn that completes on the key ends the stop for all", async () => {
  const [b, c] = [await bot("shop"), await bot("blog")];
  await b.turn("thread.failed", CREDIT);
  now += MIN;
  await c.turn("thread.completed");
  expect(b.told()).toHaveLength(1);
  expect(await key()).toMatchObject({ lastTest: { ok: true } });
  expect((await key()).stop).toBeUndefined();
});

test("whatever sees the account answer at the same moment on two instances, the stop is taken once", async () => {
  const b = await bot("shop");
  await b.turn("thread.failed", CREDIT);
  const { n } = (await inTx((tx) => stopOf(tx, b.r)))!;
  await Promise.all([one, two].map((i) => i.service.db.transaction(t, (tx) => goesOn(tx, clock, b.r, n))));
  expect(await db.admin`select 1 from lead_triggers where team_id = ${t}`).toHaveLength(1);
});

test("a new bot whose first turn, its greeting, is refused says so, and greets once the key answers", async () => {
  const b = await bot("new");
  await b.turn("thread.failed", CREDIT);
  expect(await b.state()).toMatchObject({ needsYou: true, waitEndedNotice: { stop: { line: LINE } } });
  answers = true;
  await look();
  expect(b.told()).toHaveLength(1);
});

test("a greeting never needs anyone, a question to the person does, and an overloaded provider isn't a stop", async () => {
  const b = await bot("shop");
  await b.say("lead", "Hi! I'm Shop. What should I build first?");
  expect((await b.state()).needsYou).toBe(false);
  await b.say("human", "A shop.");
  now += MIN;
  await b.say("lead", "Which payment provider should I use?");
  expect((await b.state()).needsYou).toBe(true);
  await b.turn("thread.failed", { class: "overloaded", message: "API Error: 529 Overloaded" });
  expect((await b.state()).waitEndedNotice?.stop).toBeUndefined();
  expect((await key()).lastTest.ok).toBe(true);
  expect(await looks()).toEqual([]);
});

test("an xAI key out of credit is looked at only where its test tries a turn, never on a computer whose test lists models", async () => {
  await as(async (tx) => {
    const [c] = await tx<{ connection_id: string }[]>`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${one.id}, 'node', 'devbox') returning connection_id`;
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner, capabilities) values ('devbox', ${c!.connection_id}, 1, 0, '{}'::jsonb, ${[CAP_XAI_KEY_TEST]}::jsonb)`;
    await tx`insert into claude_accounts (account, data) values ('xai', ${{ sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: iso(START - MIN) }}::jsonb)`;
  });
  const b = await bot("shop", "xai:hub");
  await b.turn("thread.failed", CREDIT);
  answers = true;
  await look();
  expect([asked, b.told()]).toEqual([[], []]);
  expect((await key("xai")).stop).toMatchObject({ why: "credit", looks: 1 });
  await as((tx) => tx`update claude_accounts set data = data || ${{ sealedOn: HELD }}::jsonb where account = 'xai'`);
  await look();
  expect(asked).toEqual(["xai_key_test"]);
  expect(b.told()).toHaveLength(1);
});

test("a refusal with no account kept here names the provider or endpoint that refused, never Claude for another", async () => {
  await as((tx) => tx`insert into ai_connections (id, name, address, kinds, key_header, has_key, tested_at, created_at, updated_at, updated_by) values ('abcd2345', 'Local models', 'https://models.example/v1', '["chat"]', 'bearer', 1, 'x', 'x', 'x', '{}')`);
  for (const [name, model, line] of [
    ["endpoint", "@abcd2345/qwen", "Local models key was refused. "],
    ["astra", "gpt-6.3-astra", "This bot has no OpenAI key to run on. "],
  ] as const) {
    const b = await bot(name, "");
    await b.event("thread.failed", { runId: `${name}-run`, model, endCause: "failed", error: { class: "auth", message: "401 Unauthorized" } });
    await settle();
    const notice = (await b.state()).waitEndedNotice;
    expect(notice?.label).toStartWith(line);
    expect(notice?.label).not.toContain("Claude");
    expect(notice?.stop?.line).toBe(line.slice(0, -2));
  }
});

test("auth refusals emitted as thread.usage_limited with a stop still set the account stop and stay out of the usage layer", async () => {
  await as((tx) => tx`insert into claude_accounts (account, data) values ('p_memberbb', ${{ connectedAt: iso(START - MIN), sealedOn: HELD }}::jsonb)`);
  const keyBot = await bot("shop-key");
  await keyBot.event("thread.usage_limited", { runId: "k1", endCause: "failed", usageClass: "usage_limit", error: REVOKED, stop: { why: "key", provider: "claude", line: "Claude key was refused" } });
  await settle();
  expect((await keyBot.state()).waitEndedNotice?.stop).toEqual({ why: "key", provider: "claude", line: "Claude key was refused" });
  await inTx((tx) => limitHit({ tx, team: t, clock, service: one.service }, keyBot.thread.machineId, keyBot.thread.threadId, { seq: 1, at: iso(now), type: "thread.usage_limited", ...keyBot.thread, summary: "limit", data: { usageClass: "usage_limit", error: REVOKED, stop: { why: "key", provider: "claude", line: "Claude key was refused" }, usageAccount: "hub" } } as never));
  expect(await inTx((tx) => hold(tx, clock, keyBot.thread))).toBeUndefined();

  const personBot = await bot("shop-person", "p_memberbb");
  const expired = { class: "auth", message: "OAuth token has expired. Please run /login" };
  await personBot.event("thread.usage_limited", { runId: "p1", endCause: "failed", usageClass: "usage_limit", error: expired, stop: { why: "signed_out", provider: "claude", line: "Claude sign-in ended" } });
  await settle();
  expect(await personBot.state()).toMatchObject({ needsYou: true, needsYouFor: ["p_memberbb"], waitEndedNotice: { stop: { why: "signed_out", line: "Claude sign-in ended", person: "p_memberbb" } } });
  await inTx((tx) => limitHit({ tx, team: t, clock, service: one.service }, personBot.thread.machineId, personBot.thread.threadId, { seq: 2, at: iso(now), type: "thread.usage_limited", ...personBot.thread, summary: "limit", data: { usageClass: "usage_limit", error: expired, stop: { why: "signed_out", provider: "claude", line: "Claude sign-in ended" }, usageAccount: "p_memberbb" } } as never));
  expect(await inTx((tx) => hold(tx, clock, personBot.thread))).toBeUndefined();

  const noKey = await bot("shop-nokey", "");
  await noKey.event("thread.usage_limited", { runId: "n1", model: "gpt-6.3-astra", endCause: "failed", usageClass: "usage_limit", error: { class: "auth", message: "401 Unauthorized" }, stop: { why: "key", provider: "openai", line: "OpenAI key was refused" } });
  await settle();
  expect((await noKey.state()).waitEndedNotice?.stop).toEqual({ why: "key", provider: "openai", line: "This bot has no OpenAI key to run on" });
  await inTx((tx) => limitHit({ tx, team: t, clock, service: one.service }, noKey.thread.machineId, noKey.thread.threadId, { seq: 3, at: iso(now), type: "thread.usage_limited", ...noKey.thread, summary: "limit", data: { usageClass: "usage_limit", error: { class: "auth", message: "401 Unauthorized" }, stop: { why: "key", provider: "openai", line: "OpenAI key was refused" } } } as never));
  expect(await inTx((tx) => hold(tx, clock, noKey.thread))).toBeUndefined();
});

test("a tool-less session turn carries the account stop on TurnFailed and ignores capacity limits", async () => {
  await as((tx) => tx`insert into claude_accounts (account, data) values ('p_memberbb', ${{ connectedAt: iso(START - MIN), sealedOn: HELD }}::jsonb)`);
  const r = { machineId: RUNNER_ID, projectId: "turn-mail" };
  await project(db, t, r.machineId, r.projectId);
  const runCase = async (account: string, error: { class: string; message: string }) => {
    const prev = links(one.service).request;
    links(one.service).request = (async (_team: string, _machine: string, frame: { call: { op: string; sessionId?: string } }) => {
      if (frame.call.op === "read_file") return { result: { ok: { kind: "file", exists: false } } };
      if (frame.call.op !== "launch") return { result: { ok: { kind: "done" } } };
      const id = frame.call.sessionId!;
      await as(async (tx) => {
        await tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values (${r.machineId}, ${id}, ${r.projectId}, ${iso(now)}, '{}') on conflict do nothing`;
        await tx`insert into thread_accounts (machine_id, thread_id, account) values (${r.machineId}, ${id}, ${account}) on conflict (team_id, machine_id, thread_id) do update set account = excluded.account`;
        await tx`insert into events (created_ms, type, machine_id, data) values (${now}, 'thread.started', ${r.machineId}, ${{ at: iso(now), type: "thread.started", summary: "started", machineId: r.machineId, threadId: id, data: { runId: "r1" } }}::jsonb)`;
        await tx`insert into events (created_ms, type, machine_id, data) values (${now + 100}, 'thread.failed', ${r.machineId}, ${{ at: iso(now + 100), type: "thread.failed", summary: "failed", machineId: r.machineId, threadId: id, data: { runId: "r1", endCause: "failed", error } }}::jsonb)`;
      });
      return { result: { ok: { kind: "launched", summary: { sessionId: id } } } };
    }) as never;
    try {
      await turns(one.service).turn.run(one.service, t, r, undefined, { projectId: r.projectId, profile: "legacy", runtimeMode: "approval-required", title: "mail", prompt: "read", clientRequestId: crypto.randomUUID() }, { role: "plain", onlyTools: [] });
      throw new Error("expected turn to fail");
    } catch (e) {
      expect(e).toBeInstanceOf(TurnFailed);
      return (e as TurnFailed).stop;
    } finally {
      links(one.service).request = prev;
    }
  };

  expect(await runCase("p_memberbb", { class: "auth", message: "OAuth token has expired" })).toEqual({ why: "signed_out", provider: "claude", line: "Claude sign-in ended" });
  expect((await key("p_memberbb")).stop).toMatchObject({ why: "signed_out", line: "Claude sign-in ended" });

  expect(await runCase("hub", { class: "overloaded", message: "API Error: 529 Overloaded" })).toBeUndefined();
  expect((await key("hub")).stop).toBeUndefined();

  expect(await runCase("hub", CREDIT)).toEqual({ why: "credit", provider: "claude", line: "Claude key is out of credit" });
  expect((await key("hub")).stop).toMatchObject({ why: "credit", line: "Claude key is out of credit" });
});

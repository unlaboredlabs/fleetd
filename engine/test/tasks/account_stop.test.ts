// An agent whose account its provider refused for something only a person can end (src/vault/account_stop.ts): a
// workspace key out of credit. It never fails for that and uses none of its recoveries: it waits queued saying why, as
// does work not started yet, nothing is started to find out, and it goes on once, in its own thread, when the key
// answers. The node is fleetd's fake with sessions (./machine.ts); no agent runs.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import { CAP_CLAUDE_ACCOUNTS, CAP_CODEX, CAP_OPENAI_KEY } from "fleetd/shared/node_link";
import type { SessionCall, SessionLaunch, SessionSummary } from "fleetd/shared/sessions";
import { chatStates, state } from "../../src/chat/messages.ts";
import type { Instance } from "../../src/instance.ts";
import { signedInAgain } from "../../src/leads/signed_in.ts";
import { seed } from "../../src/projects/profiles.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { stopsSettled } from "../../src/tasks/follow.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import { tested } from "../../src/vault/account_stop.ts";
import { starts } from "../../src/tasks/launch.ts";
import { project, type TestDb, stopCluster, startPair, beatAll } from "../harness.ts";
import { clock, fresh, NOW, until } from "../link/fixtures.ts";
import { type Answer, AT, LATER, type Machine, online, session, snapshot } from "./machine.ts";

const CREDIT = { class: "invalid_request", message: "API Error: 400 Your credit balance is too low to access the Anthropic API." };
const REVOKED = { class: "auth", message: "Failed to authenticate. API Error: 401 invalid x-api-key" };
const QUOTA = { class: "usage_limit", message: "You exceeded your current quota, please check your plan and billing details. (insufficient_quota)" };

let db: TestDb;
let one: Instance;
let two: Instance;

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(() => beatAll(one, two));
afterAll(() => stopCluster(db, one, two));

async function work(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.all([one.jobs(), two.jobs()]);
  for (const i of [one, two]) {
    await retriesSettled(i.service);
    await stopsSettled(i.service);
  }
}

/** A team with a key of the workspace's on its `devbox`, and the task "Dark mode" running there on it. */
async function setUp(name: string, model: string, account: "hub" | "openai") {
  const t = await fresh(db, name, [one.httpPort], one);
  const order = await project(db, t.id, "devbox", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, 'p_owneraaa', 'Ada', 'owner', 0)`;
  await one.service.db.transaction(t.id, async (tx) => {
    await seed(tx, clock);
    await tx`insert into profiles (name, model, effort, is_default, set_at) values ('keyed', ${model}, 'high', 0, ${AT})`;
    await tx`insert into claude_accounts (account, data) values (${account}, ${{ sealedOn: [{ machineId: "devbox", fingerprint: "sha256:key" }], updatedAt: AT, lastTest: { at: AT, machineId: "devbox", ok: true } }}::jsonb)`;
  });
  let seq = 1;
  const on = (sessionId: string, more: Partial<SessionSummary>) => session(sessionId, { model, ...more });
  const say = (m: Machine, summary: SessionSummary) => m.say(++seq, { type: "session_updated", ...summary });
  const runs = (sessionId: string, runId: string) => on(sessionId, { status: "running", activeRunId: runId, latestRun: { id: runId, status: "running", ordinal: 1, startedAt: AT }, updatedAt: AT });
  const answer = (call: SessionCall, m: Machine): Answer => {
    if (call.op === "subscribe") return snapshot(1, [])(call, m);
    if (call.op === "default_branch") return { kind: "default_branch", branch: "main" };
    if (call.op === "stop" || call.op === "release") return { kind: "done" };
    if (call.op !== "send" && call.op !== "launch") return undefined;
    say(m, runs(call.sessionId, call.runId));
    return call.op === "send" ? { kind: "sent", runId: call.runId, queued: false } : { kind: "launched", summary: runs(call.sessionId, call.runId) };
  };
  const m = await online(t, 0, answer, { capabilities: [CAP_CLAUDE_ACCOUNTS, CAP_CODEX, CAP_OPENAI_KEY, "model_accounts"] });
  await until(async () => (await one.service.db.transaction(t.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");
  const make = (title: string) => starts(one.service).create(t.id, { ...order, title, kind: "write", prompt: `Do this: ${title}`, profile: "keyed" });
  const launches = () => m.calls.filter((c) => c.op === "launch") as (SessionLaunch & { op: "launch" })[];
  const sends = () => m.calls.flatMap((c) => (c.op === "send" ? [c] : []));
  const { taskId } = await make("Dark mode");
  expect(await starts(one.service).start(t.id, taskId)).toMatchObject({ state: "running" });
  const launch = launches()[0]!;
  await until(async () => (await t.events()).some((e) => e.startsWith("thread.started")), "its start in the log");
  await work();
  const task = async (n = 1) => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = ${n}`)[0]!.data;
  return {
    t, m, make, launches, sends, launch, task,
    refuse: async (failure: { class: string; message: string }) => {
      say(m, on(launch.sessionId, { status: "failed", latestRun: { id: launch.runId, status: "failed", ordinal: 1, endedAt: LATER, end: "failed", failure: failure as never }, updatedAt: LATER }));
      await until(async () => (await t.events()).filter((e) => e.startsWith("thread.")).length === 2, "its end in the log");
      await work();
    },
    /** The key's look or Test passes, and both instances hear of it. */
    answers: async () => {
      expect(await one.service.db.transaction(t.id, (tx) => tested(tx, account === "hub" ? "hub" : `${account}:hub`, { at: AT, machineId: "devbox", ok: true }))).toBe(true);
      await Promise.all([one, two].map((i) => signedInAgain({ service: i.service, team: t.id, clock })));
      await until(async () => {
        await work();
        return sends().length > 0;
      }, "it goes on");
      await work();
    },
  };
}

test("an agent on a workspace key out of credit waits saying so, using none of its recoveries, and goes on once in its own thread when it answers", async () => {
  const s = await setUp("stop-claude", "claude-opus-5-5", "hub");
  await s.refuse(CREDIT);
  const line = "Claude key is out of credit";
  const waits = `${line}. It goes on by itself once that is fixed.`;
  const stopped = await s.task();
  expect(stopped).toMatchObject({ state: "queued", recovery: { count: 0, mode: "resume" }, queuedReason: waits });
  expect(stopped.result).toBeUndefined();
  const [row] = await db.admin<{ data: { lastTest: unknown; stop: unknown } }[]>`select data from claude_accounts where team_id = ${s.t.id} and account = 'hub'`;
  expect(row?.data).toMatchObject({ lastTest: { ok: false }, stop: { why: "credit", line } });
  // Its bot is stopped with it, though its lead had no turn refused, and the apps hear so.
  const bot = () => one.service.db.transaction(s.t.id, (tx) => state(tx, clock, stopped.projectRef, false));
  const heard = async () => (await db.admin<{ data: unknown }[]>`select data #> '{data}' as data from events where team_id = ${s.t.id} and type = 'chat.waiting' order by seq desc limit 1`)[0]?.data;
  const says = { needsYou: true, needsYouFor: ["p_owneraaa"], waitEndedNotice: { tone: "danger", stop: { why: "credit", provider: "claude", line } } };
  expect(await bot()).toMatchObject(says);
  expect((await one.service.db.transaction(s.t.id, (tx) => chatStates(tx, clock, [stopped.projectRef])))[0]).toMatchObject(says);
  expect(await heard()).toMatchObject(says);

  // However often the queue is tried, nothing is started to be refused again: not it, nor work new on that key.
  const next = await s.make("Light mode");
  for (let i = 0; i < 3; i++) {
    clock.at += 5 * 60_000;
    for (const id of [stopped.taskId, next.taskId]) expect(await starts(one.service).start(s.t.id, id)).toMatchObject({ state: "queued" });
    await work();
  }
  expect([await s.task(), await s.task(2)].map((x) => x.queuedReason)).toEqual([waits, waits]);
  expect([s.launches().length, s.sends().length]).toEqual([1, 0]);

  await s.answers();
  expect(s.sends().map((c) => c.sessionId)).toEqual([s.launch.sessionId]);
  expect(await s.task()).toMatchObject({ state: "running", recovery: { count: 0 } });
  expect((await bot()).waitEndedNotice).toBeUndefined();
  expect(await heard()).toMatchObject({ needsYou: false });
  expect(s.launches().map((l) => l.sessionId)).toHaveLength(2);
  s.m.node.close();
  await s.t.stop();
  clock.at = NOW;
}, 60_000);

test("an agent whose key is out of credit goes on with another provider that is set up, and the key's row still says what is wrong", async () => {
  const s = await setUp("stop-openai", "gpt-6.3-astra", "openai");
  await s.refuse(QUOTA);
  expect(await s.task()).toMatchObject({ queuedReason: expect.stringContaining("The agent switched to"), recovery: { signature: "Capacity" } });
  const [row] = await db.admin<{ data: unknown }[]>`select data from claude_accounts where team_id = ${s.t.id} and account = 'openai'`;
  expect(row?.data).toMatchObject({ lastTest: { ok: false }, stop: { why: "credit", provider: "openai", line: "OpenAI key is out of credit" } });
  s.m.node.close();
  await s.t.stop();
  clock.at = NOW;
}, 60_000);

test("work new on a stopped key starts there only when its refusal would move it to another provider that takes it", async () => {
  const s = await setUp("stop-new", "claude-opus-5-5", "hub");
  await s.refuse(CREDIT);
  const start = async (title: string) => (await starts(one.service).start(s.t.id, (await s.make(title)).taskId)) as Task;
  const sealed = { sealedOn: [{ machineId: "devbox", fingerprint: "sha256:other" }], updatedAt: AT, connectedAt: AT };
  // Another person's sign-in isn't this work's to run on.
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${s.t.id}, 'p_memberbb', 'Bo', 'member', 1)`;
  await db.admin`insert into model_accounts (team_id, provider, account, data) values (${s.t.id}, 'openai', 'p_memberbb', ${sealed}::jsonb)`;
  expect(await start("One")).toMatchObject({ state: "queued", queuedReason: expect.stringContaining("Claude key is out of credit") });
  // Nor is a key that is stopped itself.
  const stop = { why: "credit", provider: "openai", line: "OpenAI key is out of credit", at: AT, looks: 0 };
  await db.admin`insert into claude_accounts (team_id, account, data) values (${s.t.id}, 'openai', ${{ ...sealed, stop }}::jsonb)`;
  expect(await start("Two")).toMatchObject({ state: "queued" });
  expect(s.launches()).toHaveLength(1);
  await db.admin`update claude_accounts set data = data - 'stop' where team_id = ${s.t.id} and account = 'openai'`;
  expect(await start("Three")).toMatchObject({ state: "running" });
  expect(s.launches()).toHaveLength(2);
  s.m.node.close();
  await s.t.stop();
  clock.at = NOW;

  // A revoked key moves nothing to another provider: starting on it would only be refused.
  const r = await setUp("stop-revoked", "claude-opus-5-5", "hub");
  await db.admin`insert into claude_accounts (team_id, account, data) values (${r.t.id}, 'openai', ${sealed}::jsonb)`;
  await r.refuse(REVOKED);
  expect((await r.task()).queuedReason).toStartWith("Claude key was refused");
  const next = await r.make("Light mode");
  expect(await starts(one.service).start(r.t.id, next.taskId)).toMatchObject({ state: "queued", queuedReason: expect.stringContaining("Claude key was refused") });
  expect(r.launches()).toHaveLength(1);
  r.m.node.close();
  await r.t.stop();
  clock.at = NOW;
}, 60_000);

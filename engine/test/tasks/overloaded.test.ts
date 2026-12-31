// A provider at capacity parks its agents instead of failing them (fleetd's tasks/recovery.ts `Overloaded`),
// avoiding exhausting the 3-recovery budget during transient `server_is_overloaded` outages. Here such an agent waits
// queued, using none of its recoveries and waking its lead for none of its parks or retries, goes on in its own thread
// (its work kept) each time its backoff is over, and sooner once another turn gets through that provider; its lead is
// told once, after an hour. The node is fleetd's fake with sessions (./machine.ts); no agent runs.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import { OVERLOADED_ANSWERED_MS } from "fleetd/hub/tasks/recovery";
import { CAP_CODEX } from "fleetd/shared/node_link";
import type { RunFailure, SessionCall, SessionLaunch, SessionSummary } from "fleetd/shared/sessions";
import { addJob, append } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { stopsSettled } from "../../src/tasks/follow.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import { FOLLOW } from "../../src/tasks/tasks.ts";
import { starts } from "../../src/tasks/launch.ts";
import { database, instance, project, type TestDb, stopCluster } from "../harness.ts";
import { clock, fresh, NOW, until } from "../link/fixtures.ts";
import { type Answer, AT, LATER, type Machine, online, session, snapshot, settleTasks, launchAgent } from "./machine.ts";

const MODEL = "gpt-6.3-astra";
// Example overloaded failure payload as the node classes it (fleetd's node/runner/host/codex_usage.ts `codexFailure`).
const OVERLOADED = {
  class: "overloaded",
  message:
    'OpenAI\'s servers are busy; it runs again shortly.\nunexpected status 503 Service Unavailable: {"error":{"code":"server_is_overloaded","message":"auth_unavailable: the server is overloaded"}}',
  retries: 0,
  apiStatus: 503,
} as const;

let db: TestDb;
let one: Instance;

beforeAll(async () => {
  clock.at = NOW;
  db = await database();
  // Every line a lead is raised with, kept: a waking line's flush takes the pending rows, and with no lead here the
  // wake goes nowhere, so those rows alone can't say what was raised (as ./resume.test.ts keeps them).
  await db.admin`create table test_raised (n bigserial primary key, team_id uuid, line text, text text)`;
  await db.admin.unsafe(`create function test_raise() returns trigger language plpgsql security definer as $$
    begin insert into test_raised (team_id, line, text) values (new.team_id, new.trigger ->> 'line', new.trigger ->> 'text'); return new; end $$`);
  await db.admin`create trigger test_raise after insert on lead_triggers for each row execute function test_raise()`;
  one = await instance(db, "one", { clock });
});
beforeEach(async () => {
  await one.beat();
});
afterEach(() => {
  clock.at = NOW;
});
afterAll(() => stopCluster(db, one));

/** The due jobs, the jobs those add, and every start and stop they set off. */
const work = () => settleTasks(one, { db });

const on = (sessionId: string, more: Partial<SessionSummary>) => session(sessionId, { model: MODEL, ...more });
const runningOn = (sessionId: string, runId: string) => on(sessionId, { status: "running", activeRunId: runId, latestRun: { id: runId, status: "running", ordinal: 1, startedAt: AT }, updatedAt: AT });
const failed = (sessionId: string, runId: string, failure: RunFailure) =>
  on(sessionId, { status: "failed", latestRun: { id: runId, status: "failed", ordinal: 1, endedAt: LATER, end: "failed", failure }, updatedAt: LATER });
const completedOn = (sessionId: string, runId: string) =>
  on(sessionId, { latestRun: { id: runId, status: "completed", ordinal: 1, startedAt: AT, endedAt: LATER, end: "completed" }, latestAssistantTail: "Dark mode is in.", updatedAt: LATER });

/** A node with project p1 on `main`, on OpenAI: it starts each session it is asked for, and a message to one starts a run of it. */
const agent = () => launchAgent({ send: true, release: true });
const launches = (m: Machine) => m.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];
const sends = (m: Machine) => m.calls.flatMap((call) => (call.op === "send" ? [call] : []));

/** A team with project p1 on its `devbox`, an order with its brief, a node on OpenAI and the task "Dark mode" running there. */
async function setUp(name: string) {
  const t = await fresh(db, name, [one.httpPort], one);
  const order = await project(db, t.id, "devbox", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  const node = agent();
  const m = await online(t, 0, node.answer, { capabilities: [CAP_CODEX] });
  await until(async () => (await one.service.db.transaction(t.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");
  const { taskId } = await starts(one.service).create(t.id, { ...order, title: "Dark mode", kind: "write", prompt: "Do this: dark mode" });
  expect(await starts(one.service).start(t.id, taskId)).toMatchObject({ state: "running" });
  const launch = launches(m)[0];
  if (!launch) throw new Error("no launch");
  let said = 0;
  const heard = async () => {
    said++;
    await until(async () => (await t.events()).filter((e) => e.startsWith("thread.")).length === said, `${said} thread events`);
    await work();
  };
  await heard();
  const task = async () => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = 1`)[0]?.data as Task;
  return {
    t,
    m,
    node,
    launch,
    task,
    lastError: async () => (await db.admin`select data -> 'lastError' as error from threads
      where team_id = ${t.id} and thread_id = ${launch.sessionId}`)[0]?.error,
    /** What the team's leads were woken with, oldest first. */
    wakes: () => db.admin<{ line: string; text: string }[]>`select line, text from test_raised where team_id = ${t.id} order by n`,
    /** Its run fails, by default with OpenAI overloaded. */
    async fail(runId: string, failure: RunFailure = OVERLOADED) {
      node.say(m, failed(launch.sessionId, runId, failure));
      await heard();
      return task();
    },
    /** Its retry goes out once it is due: the run it goes on in. */
    async retry(parked: Task) {
      clock.at = Date.parse(parked.recovery?.nextAt ?? "") + 1_000;
      const before = sends(m).length;
      expect(await starts(one.service).start(t.id, taskId)).toMatchObject({ state: "running" });
      expect(sends(m)).toHaveLength(before + 1);
      await heard();
      return sends(m).at(-1)!.runId;
    },
    /** A turn of another thread (a lead's) completes on `model`. */
    async answered(model: string, runId: string) {
      await one.service.db.transaction(t.id, async (tx) => {
        await append(tx, clock, { at: LATER, type: "thread.completed", machineId: "devbox", projectId: "p1", threadId: "lead-thread", summary: "the lead's turn completed", data: { status: "completed", runId, endCause: "completed", model } });
        await addJob(tx, FOLLOW, {});
      });
      await heard();
    },
    /** The watchdog stops its run `runId` for its silence (src/tasks/watchdog/watchdog.ts): what the task is then. */
    async silent(runId: string) {
      await one.service.db.transaction(t.id, async (tx) => {
        await append(tx, clock, { at: LATER, type: "thread.failed", machineId: "devbox", projectId: "p1", threadId: launch.sessionId, summary: "stalled", data: { status: "failed", model: MODEL, runId, reason: "stalled", inTool: false, error: { class: "stalled", message: "no progress for 10 min outside a tool" } } });
        await addJob(tx, FOLLOW, {});
      });
      await heard();
      return task();
    },
    /** Its run `runId` completes: OpenAI answered it. */
    async complete(runId: string) {
      node.say(m, completedOn(launch.sessionId, runId));
      await heard();
      return task();
    },
  };
}

test("OpenAI answering only shortens its own waits, even across a managed driver update", async () => {
  const s = await setUp("managed-step");
  try {
    let run = s.launch.runId;
    const failures: RunFailure[] = [
      { class: "overloaded", message: "overloaded: unexpected status 502 Bad Gateway: Could not save this step or reach the model." },
      { class: "managed", message: "saving failed" },
    ];
    for (const [index, failure] of failures.entries()) {
      const parked = await s.fail(run, failure);
      expect(await s.lastError()).toMatchObject({ class: "managed", message: failure.message });
      expect(parked.recovery).toMatchObject({ signature: "Managed", count: 0, streak: index + 1 });
      expect(Date.parse(parked.recovery!.nextAt!) - clock.at).toBeGreaterThanOrEqual(54_000 * (index + 1));
      await s.answered(MODEL, "answer-" + index);
      expect((await s.task()).recovery?.nextAt).toBe(parked.recovery!.nextAt);
      run = await s.retry(parked);
    }
    const provider = await s.fail(run);
    expect(provider.recovery).toMatchObject({ signature: "Overloaded: OpenAI", streak: 1 });
    expect(await s.wakes()).toEqual([]);
  } finally {
    s.m.node.close();
  }
}, 60_000);

test("a host from before the managed class can still read a failure during rollout", async () => {
  const s = await setUp("managed-rollout");
  const old = crypto.randomUUID();
  const last = async () => (await db.admin`select data #> '{data,error}' as error from events
    where team_id = ${s.t.id} and type = 'thread.failed' order by seq desc limit 1`)[0]?.error;
  const failure = { class: "managed", message: "saving failed" } as const;
  try {
    await db.admin`insert into instances (instance_id, name, address, version, abilities)
      select ${old}, 'older', address, version, '{}' from instances limit 1`;
    const parked = await s.fail(s.launch.runId, failure);
    expect(await s.lastError()).toEqual(failure);
    expect(await last()).toEqual({ class: "overloaded", message: "Could not save this step or reach the model." });
    expect(parked.recovery?.signature).toBe("Managed");
    await db.admin`delete from instances where instance_id = ${old}`;
    const next = await s.fail(await s.retry(parked), failure);
    expect(await last()).toEqual(failure);
    expect(next.recovery).toMatchObject({ signature: "Managed", streak: 2 });
  } finally {
    await db.admin`delete from instances where instance_id = ${old}`;
    s.m.node.close();
  }
}, 60_000);

test("an agent overloaded four times in a row stays parked, using none of its recoveries, and goes on in its own thread once OpenAI answers", async () => {
  const s = await setUp("overloaded-four");
  let run = s.launch.runId;
  const parks: Task[] = [];
  for (let i = 1; i <= 4; i++) {
    const parked = await s.fail(run);
    // A cap on how often it waits would end it at the third.
    expect([i, parked.state, parked.result?.tail]).toEqual([i, "queued", undefined]);
    parks.push(parked);
    run = await s.retry(parked);
  }
  parks.forEach((parked, i) => {
    expect(parked.recovery).toMatchObject({ count: 0, streak: i + 1, signature: "Overloaded: OpenAI", lastCauseText: "OpenAI was overloaded", mode: "resume" });
    expect(parked.queuedReason).toStartWith("parked: OpenAI was overloaded; tries again at ");
  });
  // Each retry was a note in its own thread: its worktree and conversation, so its work, are kept.
  expect(launches(s.m)).toHaveLength(1);
  expect(sends(s.m).map((call) => call.sessionId)).toEqual(Array(4).fill(s.launch.sessionId));
  // OpenAI answers: its turn completes and it is done, never failed.
  expect(await s.complete(run)).toMatchObject({ state: "done", result: { status: "done", tail: "Dark mode is in." } });
  // No wake to its lead for any park or resume: only its result.
  expect((await s.wakes()).filter((w) => w.line === "recovery" || w.line === "recovery_paused")).toEqual([]);
  s.m.node.close();
}, 60_000);

test("an agent stopped for its silence waits its backoff out, whatever gets through its provider meanwhile", async () => {
  const s = await setUp("overloaded-silent");
  const parked = await s.silent(s.launch.runId);
  expect(parked).toMatchObject({ state: "queued", recovery: { count: 0, lastCause: "stalled" } });
  expect(parked.queuedReason).toMatch(/^parked: no answer came from OpenAI; tries again at \d\d:\d\d:\d\d UTC \(uses no recoveries\)$/);
  await s.answered(MODEL, "x1");
  expect((await s.task()).recovery?.nextAt).toBe(parked.recovery?.nextAt);
  s.m.node.close();
}, 60_000);

test("a turn through OpenAI brings the agents parked on it forward to within a minute; one through Claude leaves them; parked an hour, its lead is told once", async () => {
  const s = await setUp("overloaded-answered");
  // No other provider available, even after the first ten minutes.
  await db.admin`update machine_links set runner = '{"cause":"claude_login"}' where team_id = ${s.t.id}`;
  let run = s.launch.runId;
  let parked = await s.fail(run);
  // Parked long: its next retry is the ceiling away.
  for (let i = 0; i < 5; i++) {
    run = await s.retry(parked);
    parked = await s.fail(run);
  }
  expect(parked.recovery?.streak).toBe(6);
  expect(Date.parse(parked.recovery?.nextAt ?? "") - clock.at).toBeGreaterThan(10 * 60_000);

  // A Claude turn says nothing of OpenAI.
  await s.answered("claude-opus-5-5", "x1");
  expect((await s.task()).recovery?.nextAt).toBe(parked.recovery?.nextAt);
  // A lead's turn gets through OpenAI: it goes on within a minute, in its own thread.
  await s.answered(MODEL, "x2");
  const sooner = await s.task();
  expect(sooner.state).toBe("queued");
  expect(Date.parse(sooner.recovery?.nextAt ?? "") - clock.at).toBeLessThanOrEqual(OVERLOADED_ANSWERED_MS);
  expect(sooner.queuedReason).toStartWith("parked: OpenAI was overloaded; tries again at ");
  expect((await db.admin`select 1 from jobs where team_id = ${s.t.id} and kind = 'tasks.retry' and due_at <= now() + interval '31 seconds'`).length).toBeGreaterThan(0);
  run = await s.retry(sooner);
  expect(sends(s.m).at(-1)?.sessionId).toBe(s.launch.sessionId);
  expect(await s.wakes()).toEqual([]);

  // Still overloaded for over an hour: its lead hears so once, and only that.
  const since = Date.parse(parked.recovery?.parkedSince ?? "");
  parked = await s.fail(run);
  while (clock.at - since < 90 * 60_000) {
    run = await s.retry(parked);
    parked = await s.fail(run);
  }
  expect(parked).toMatchObject({ state: "queued", recovery: { count: 0, parkedTold: true } });
  const wakes = await s.wakes();
  expect(wakes).toHaveLength(1);
  expect(wakes[0]?.line).toBe("recovery");
  expect(wakes[0]?.text).toMatch(/^- T1 parked for \d+ min \(OpenAI was overloaded\): Dark mode.*goes on by itself once OpenAI answers, its work kept, so nothing for you to do$/);
  s.m.node.close();
}, 60_000);

// The stall watchdog, with two instances: a running task's thread with no frame for 10 min is told stalled once and
// interrupted once, whichever instance runs the loop and wherever its machine's socket is; the task's follower takes
// the stall as its run's death; another team's thread of the same id, still talking, is left alone; so is a thread
// waiting on a person, and one whose start waits at capacity until that wait ends, while a start that hangs is
// stopped; an interrupt the node refused is asked again; and the loop comes back after its job failed. A deploy, after
// which the other instance has the machine's socket, starts no thread's quiet anew, and stops none that works.
// The node is fleetd's fake with sessions (./machine.ts); time is the test's clock. No `claude` runs.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import type { SessionCall, SessionLaunch, SessionSummary, ThreadItem } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import * as plugs from "../../src/plugs.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { stopsSettled } from "../../src/tasks/follow.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import { HEARD_MS, interruptsSettled, ORPHAN_PROMPT_RETRY_MS, STALL_MS, WATCHDOG } from "../../src/tasks/watchdog/watchdog.ts";
import { PROMPT_JOB } from "../../src/chat/prompts.ts";
import { PROMPT_ANSWER_JOB } from "../../src/chat/requests.ts";
import { PROPOSAL_JOB } from "../../src/projects/proposal.ts";
import { starts } from "../../src/tasks/launch.ts";
import { isoMs } from "fleetd/hub/store/time";
import { instance, jobsUntil, project, type TestDb, stopTeamsCluster, startPair, beatAll } from "../harness.ts";
import { standIn } from "../stand_in.ts";
import { AT, type Answer, type Machine, online, running, snapshot } from "./machine.ts";
import { CLOSE } from "fleetd/shared/node_link";
import { links } from "../../src/link/links.ts";
import { fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";

/** This file's own clock: the fixtures' is shared with the files run after this one. */
const clock = { at: NOW, now: () => clock.at };
let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(async () => {
  clock.at = NOW;
  await beatAll(one, two);
});
afterAll(() => stopTeamsCluster(teams, db, one, two));

async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  // The order has its brief, so the machine coming online starts no lead for it: only tasks launch here.
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  return {
    ...t,
    ...order,
    add: (title: string) => starts(two.service).create(t.id, { ...order, title, kind: "write", prompt: `Do this: ${title}` }),
    task: async () => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = 1`)[0]?.data as Task,
    stalls: async () => (await t.events()).filter((e) => e.startsWith("thread.failed")),
  };
}

/**
 * A node with project p1 that starts each session it is asked for, says so on its stream, and answers a follow with
 * the running session. `interrupts` says how it answers each interrupt in turn (true: taken).
 */
function agent(interrupts: boolean[] = [true], start: (s: SessionSummary) => SessionSummary = (s) => s) {
  let seq = 1;
  let last: SessionSummary | undefined;
  return (call: SessionCall, m: Machine): Answer => {
    if (call.op === "subscribe") return snapshot(1, [])(call, m);
    if (call.op === "default_branch") return { kind: "default_branch", branch: "main" };
    if (call.op === "stop" || call.op === "release") return { kind: "done" };
    if (call.op === "follow" && last) return { kind: "snapshot", summary: last, messages: [], items: [], runs: [last.latestRun ?? { id: last.activeRunId as string, status: "running", ordinal: 1, startedAt: AT }], truncated: false };
    if (call.op === "interrupt") return interrupts.shift() === false ? { err: { code: "internal", message: "claude did not stop" } } : { kind: "done" };
    if (call.op !== "launch") return undefined;
    last = start(running(call.sessionId, call.runId));
    m.say(++seq, { type: "session_updated", ...last });
    return { kind: "launched", summary: last };
  };
}

const launched = (m: Machine) => until(() => m.calls.find((call) => call.op === "launch") as (SessionLaunch & { op: "launch" }) | undefined, "the launch");
const interrupts = (m: Machine) => m.calls.filter((call) => call.op === "interrupt");
/** The run is followed by the instance holding the machine, as the executor follows an active run. */
const followed = (t: TestTeam, threadId: string) => until(() => executors(one.service).views.progress(t.id, { machineId: "devbox", threadId }), "the follow");
const looping = (t: TestTeam) => until(async () => (await db.admin`select 1 from jobs where team_id = ${t.id} and kind = ${WATCHDOG}`).length === 1, "the watchdog loop");

/** Every team's watchdog run due now, taken by both instances at once, then what the follower and the starts make of it. */
async function round(): Promise<void> {
  await db.admin`update jobs set due_at = now(), leased_until = null where kind = ${WATCHDOG}`;
  await jobsUntil(db, [one, two], [WATCHDOG], () => Promise.all([interruptsSettled(one.service), interruptsSettled(two.service)]));
  for (const via of [one, two]) {
    await via.jobs();
    await retriesSettled(via.service);
    await stopsSettled(via.service);
  }
}

test("a stuck task is told stalled and interrupted once with two instances running the loop; another team's thread that talks is left alone", async () => {
  const t = await a("stuck");
  const other = await a("stuck-other");
  const m = await online(t, 0, agent());
  const theirs = await online(other, 0, agent());
  await starts(two.service).start(t.id, (await t.add("Hang")).taskId);
  await starts(two.service).start(other.id, (await other.add("Hang")).taskId);
  const launch = await launched(m);
  const their = await launched(theirs);
  // Both teams' threads have the same id; each is its own team's.
  expect(their.sessionId).toBe(launch.sessionId);
  await Promise.all([followed(t, launch.sessionId), followed(other, their.sessionId), looping(t), looping(other)]);

  // Not yet ten minutes.
  clock.at += STALL_MS - 1000;
  await round();
  expect(await t.stalls()).toEqual([]);

  clock.at += 1000;
  // The other team's thread said something just now.
  theirs.tell(their.sessionId, { type: "item", id: "i1", runId: their.runId, status: "running", title: "Bash", startedAt: AT, updatedAt: AT, kind: { type: "command", command: "bun test" } } as never);
  await until(() => (executors(one.service).views.progress(other.id, { machineId: "devbox", threadId: their.sessionId })?.lastFrameMs ?? 0) === clock.at, "the other team's frame");
  await round();
  await round();
  expect(await t.stalls()).toEqual([`thread.failed: "Task ${launch.sessionId}" on devbox stalled: no progress for 10 min outside a tool, so fleetd interrupted it`]);
  expect(interrupts(m)).toEqual([{ op: "interrupt", sessionId: launch.sessionId, runId: launch.runId, reason: "watchdog" }]);
  const [stalled] = await db.admin<{ data: Record<string, unknown> }[]>`select data -> 'data' as data from events where team_id = ${t.id} and type = 'thread.failed'`;
  expect(stalled?.data).toEqual({
    status: "failed",
    model: "claude-fable-5",
    runId: launch.runId,
    reason: "stalled",
    inTool: false,
    idleSec: 600,
    thresholdSec: 600,
    error: { class: "stalled", message: "no progress for 10 min outside a tool, so fleetd interrupted it" },
  });
  // The follower took it as the run's death.
  const task = await t.task();
  expect(task.state).not.toBe("running");
  expect(task.recovery?.lastCause ?? task.result?.endCause).toBe("stalled");
  // Silent outside a tool, its provider is what stopped answering: it waits for it, using none of its recoveries.
  expect(task.state).toBe("queued");
  expect(task.recovery?.count).toBe(0);

  // The other team: nothing.
  expect(await other.stalls()).toEqual([]);
  expect(interrupts(theirs)).toEqual([]);
  expect((await other.task()).state).toBe("running");
  m.node.close();
  theirs.node.close();
});

/** Its run stays queued, as on fleetd's computers while its computer isn't up: the node says nothing meanwhile. */
const queued = (s: SessionSummary): SessionSummary => ({ ...s, latestRun: { id: s.activeRunId as string, status: "queued", ordinal: 1, queuedAt: AT } });
const STARTING_STALL = (sessionId: string) => `thread.failed: "Task ${sessionId}" on devbox stalled: no progress for 10 min while its computer started, so fleetd stopped it`;

test("a run whose start waits at capacity is never stalled, and its clock starts once the wait ends", async () => {
  const t = await a("capacity");
  const m = await online(t, 0, agent([true], queued));
  await starts(two.service).start(t.id, (await t.add("Review it")).taskId);
  const launch = await launched(m);
  await Promise.all([followed(t, launch.sessionId), looping(t)]);
  // Its start was refused at capacity, its next try in half an hour.
  const until = clock.at + 3 * STALL_MS;
  const first = clock.at;
  const line: { next: number; capacity: number | null } = { next: until, capacity: first };
  using _ = standIn(plugs, "computerStarts", (tx) => tx`(select ${t.id}::uuid as team_id, ${launch.sessionId}::text as session_id, 'box' as step, ${first}::bigint as first_ms,
    ${line.next}::bigint as next_ms, null::text as reason, null::text as line, null::text as error, ${line.capacity}::bigint as capacity_ms, null::bigint as free_ms, null::bigint as told_ms)`);

  clock.at = until;
  await round();
  await round();
  expect(await t.stalls()).toEqual([]);
  expect(interrupts(m)).toEqual([]);
  expect((await t.task()).state).toBe("running");

  // Its try comes late, behind others': it waits in line all the same.
  clock.at += 2 * STALL_MS;
  await round();
  expect(await t.stalls()).toEqual([]);
  // Its try goes and then nothing more is heard: ten quiet minutes from the try are a stall, not before.
  Object.assign(line, { next: clock.at, capacity: null });
  clock.at += STALL_MS - 1000;
  await round();
  expect(await t.stalls()).toEqual([]);
  clock.at += 1000;
  await round();
  await round();
  expect(await t.stalls()).toEqual([STARTING_STALL(launch.sessionId)]);
  expect(interrupts(m)).toEqual([{ op: "interrupt", sessionId: launch.sessionId, runId: launch.runId, reason: "watchdog" }]);
  m.node.close();
});

test("a lead waiting on an open approval card is left alone, while an orphaned waiting lead re-queues chat.prompt once at ORPHAN_PROMPT_RETRY_MS", async () => {
  const t = await a("lead-wait-card");
  let seq = 1;
  const lead = running("lead-1", "r1");
  const m = await online(t, 0, (call, machine) => {
    if (call.op === "subscribe") return snapshot(1, [lead])(call, machine);
    if (call.op === "follow") return { kind: "snapshot", summary: lead, messages: [], items: [], runs: [{ id: "r1", status: "running", ordinal: 1, startedAt: AT }], truncated: false };
    if (call.op === "interrupt" || call.op === "answer") return { kind: "done" };
    return undefined;
  });
  await db.admin`insert into leads (team_id, machine_id, project_id, thread_id, started_at, session_generation) values (${t.id}, 'devbox', 'p1', 'lead-1', ${AT}, 1)`;
  await Promise.all([followed(t, "lead-1"), looping(t)]);

  // Waiting WITH an open approval card for perm-card: untouched even after 3 * STALL_MS.
  m.say(++seq, { type: "session_updated", ...lead, status: "waiting", pendingPermission: { requestId: "perm-card", toolName: "Write", summary: "notes.md" } });
  await until(async () => (await db.admin`select 1 from threads where team_id = ${t.id} and thread_id = 'lead-1' and data ->> 'status' = 'waiting'`).length === 1, "waiting with card");
  await db.admin`delete from jobs where team_id = ${t.id} and kind = ${PROMPT_JOB}`;
  const card = { requestId: "Q1", projectRef: { machineId: "devbox", projectId: "p1" }, kind: "approval", state: "open", text: "Write: notes.md", permission: { threadId: "lead-1", requestId: "perm-card", toolName: "Write", summary: "notes.md" } };
  await db.admin`insert into requests (team_id, n, project_key, kind, state, created_ms, data) values (${t.id}, 1, 'devbox/p1', 'approval', 'open', ${clock.at}, ${card}::jsonb)`;

  clock.at += 3 * STALL_MS;
  await round();
  await round();
  expect(await t.stalls()).toEqual([]);
  expect(interrupts(m)).toEqual([]);
  expect(await db.admin`select 1 from jobs where team_id = ${t.id} and kind = ${PROMPT_JOB}`).toEqual([]);

  // Now the card is gone while the lead waits on an orphaned Bash prompt: re-drives chat.prompt once at ORPHAN_PROMPT_RETRY_MS.
  await db.admin`delete from requests where team_id = ${t.id}`;
  // Hold the prompt turn lease until chat.follow has processed perm-orphan's event and any triggered chat.prompt
  // attempt has deferred, then drop the queued chat.prompt and lease so only the watchdog can re-queue it.
  await db.admin`insert into leases (team_id, name, holder, expires_at) values (${t.id}, 'prompt:devbox/lead-1', 'setup', now() + interval '5 minutes')`;
  m.say(++seq, { type: "session_updated", ...lead, status: "waiting", pendingPermission: { requestId: "perm-orphan", toolName: "Bash", summary: "ls", input: { command: "ls" } } });
  await until(async () => (await db.admin`select 1 from threads where team_id = ${t.id} and thread_id = 'lead-1' and tracked #>> '{pending,requestId}' = 'perm-orphan'`).length === 1, "orphaned wait");
  await until(async () => {
    await Promise.all([one.jobs(), two.jobs()]);
    const [row] = await db.admin<{ ok: boolean }[]>`
      select exists (
        select 1 from chat_follow f
        where f.team_id = ${t.id}
          and not f.due
          and f.cursor >= coalesce((select max(seq) from events where team_id = ${t.id} and type = 'thread.waiting'), 0)
      ) as ok`;
    return row?.ok === true;
  }, "chat.follow past perm-orphan");
  await jobsUntil(db, [one, two], [PROMPT_JOB]);
  await until(
    async () => (await db.admin`select 1 from jobs where team_id = ${t.id} and kind = ${PROMPT_JOB} and (leased_until is not null or due_at <= now())`).length === 0,
    "initial chat.prompt deferred",
  );
  await db.admin`delete from jobs where team_id = ${t.id} and kind = ${PROMPT_JOB}`;
  await db.admin`delete from leases where team_id = ${t.id} and name = 'prompt:devbox/lead-1'`;
  // Advance the clock by 1 ms before sending the waiting frame so lastFrameMs !== clock.at until this frame arrives
  // (m.say above already stamped lastFrameMs = clock.at, so waiting without a bump would let m.tell arrive after the
  // ORPHAN_PROMPT_RETRY_MS jump and reset idleMs to 0).
  clock.at += 1;
  m.tell("lead-1", { type: "status", status: "waiting" } as never);
  await until(() => (executors(one.service).views.progress(t.id, { machineId: "devbox", threadId: "lead-1" })?.lastFrameMs ?? 0) === clock.at, "waiting frame");

  expect(m.calls.filter((c) => c.op === "answer")).toEqual([]);
  clock.at += ORPHAN_PROMPT_RETRY_MS;
  await db.admin`update jobs set due_at = now(), leased_until = null where kind = ${WATCHDOG}`;
  // The two instances run jobs concurrently, so chat.prompt may be claimed as soon as WATCHDOG queues it.
  await jobsUntil(db, [one, two], [WATCHDOG, PROMPT_JOB], () => Promise.all([interruptsSettled(one.service), interruptsSettled(two.service)]));
  // Watchdog re-queued chat.prompt once (recorded by its retry lease) and running it answered the session; no stall yet.
  expect(await db.admin`select 1 from leases where team_id = ${t.id} and name = 'watchdog.prompt_retry:devbox/lead-1'`).toHaveLength(1);
  expect(await t.stalls()).toEqual([]);
  expect(interrupts(m)).toEqual([]);
  expect(m.calls.filter((c) => c.op === "answer")).toEqual([{ op: "answer", sessionId: "lead-1", requestId: "perm-orphan", decision: { behavior: "allow" }, by: "hub_rule" }]);
  m.node.close();
});

test("answering a lead's open approval card after STALL_MS, an in-flight proposal or prompt lease, and the post-answer window never falsely stall or duplicate cards", async () => {
  const t = await a("lead-answer-after-stall");
  let seq = 1;
  const lead = running("lead-3", "r3");
  const m = await online(t, 0, (call, machine) => {
    if (call.op === "subscribe") return snapshot(1, [lead])(call, machine);
    if (call.op === "follow") return { kind: "snapshot", summary: lead, messages: [], items: [], runs: [{ id: "r3", status: "running", ordinal: 1, startedAt: AT }], truncated: false };
    if (call.op === "interrupt" || call.op === "answer") return { kind: "done" };
    return undefined;
  });
  await db.admin`insert into leads (team_id, machine_id, project_id, thread_id, started_at, session_generation) values (${t.id}, 'devbox', 'p1', 'lead-3', ${AT}, 1)`;
  await Promise.all([followed(t, "lead-3"), looping(t)]);

  const watchOnly = async () => {
    await db.admin`update jobs set due_at = now(), leased_until = null where kind = ${WATCHDOG}`;
    await jobsUntil(db, [one, two], [WATCHDOG], () => Promise.all([interruptsSettled(one.service), interruptsSettled(two.service)]));
  };

  // Lead enters waiting on perm-card with an open approval card Q1.
  m.say(++seq, { type: "session_updated", ...lead, status: "waiting", pendingPermission: { requestId: "perm-card", toolName: "Write", summary: "notes.md", input: { file_path: "notes.md", content: "hi" } } });
  await until(async () => (await db.admin`select 1 from threads where team_id = ${t.id} and thread_id = 'lead-3' and tracked #>> '{pending,requestId}' = 'perm-card'`).length === 1, "waiting on perm-card");
  await Promise.all([one.jobs(), two.jobs()]);
  await db.admin`delete from jobs where team_id = ${t.id} and kind = ${PROMPT_JOB}`;
  await db.admin`delete from requests where team_id = ${t.id}`;
  const card = { requestId: "Q1", projectRef: { machineId: "devbox", projectId: "p1" }, kind: "approval", state: "open", text: "Write: notes.md", permission: { threadId: "lead-3", requestId: "perm-card", toolName: "Write", summary: "notes.md" } };
  await db.admin`insert into requests (team_id, n, project_key, kind, state, created_ms, data) values (${t.id}, 1, 'devbox/p1', 'approval', 'open', ${clock.at}, ${card}::jsonb)`;

  // Person approves after STALL_MS + 5 min; chat.prompt_answer is queued and hasn't delivered yet.
  clock.at += STALL_MS + 5 * 60_000;
  await db.admin`update requests set state = 'approved', data = data || ${{ state: "approved" }}::jsonb where team_id = ${t.id} and n = 1`;
  await db.admin`insert into jobs (team_id, kind, data, due_at) values (${t.id}, ${PROMPT_ANSWER_JOB}, ${{ requestId: "Q1" }}::jsonb, now() + interval '1 hour')`;
  await watchOnly();
  expect(await t.stalls()).toEqual([]);
  expect(interrupts(m)).toEqual([]);
  expect(await db.admin`select 1 from jobs where team_id = ${t.id} and kind = ${PROMPT_JOB}`).toEqual([]);

  // Same for an approved project_propose card covered by projects.proposal.
  await db.admin`delete from jobs where team_id = ${t.id} and kind = ${PROMPT_ANSWER_JOB}`;
  await db.admin`insert into jobs (team_id, kind, data, due_at) values (${t.id}, ${PROPOSAL_JOB}, ${{ requestId: "Q1" }}::jsonb, now() + interval '1 hour')`;
  await watchOnly();
  expect(await t.stalls()).toEqual([]);
  expect(interrupts(m)).toEqual([]);

  // Active prompt: lease (e.g. approval checker in flight while idle >= STALL_MS) also prevents stalling.
  await db.admin`delete from jobs where team_id = ${t.id} and kind = ${PROPOSAL_JOB}`;
  await db.admin`insert into leases (team_id, name, holder, expires_at) values (${t.id}, 'prompt:devbox/lead-3', 'checker', now() + interval '5 minutes')`;
  await watchOnly();
  expect(await t.stalls()).toEqual([]);
  expect(interrupts(m)).toEqual([]);
  await db.admin`delete from leases where team_id = ${t.id} and name = 'prompt:devbox/lead-3'`;

  // Once chat.prompt_answer finishes and deletes its job/lease, answeredAt gives the node a fresh STALL_MS window
  // (no false stall AND no duplicate chat.prompt re-queued while waiting for session_updated).
  const answeredAt = clock.at;
  await db.admin`update requests set data = data || ${{ answeredAt: isoMs(answeredAt) }}::jsonb where team_id = ${t.id} and n = 1`;
  clock.at = answeredAt + 2 * 60_000;
  await watchOnly();
  expect(await t.stalls()).toEqual([]);
  expect(interrupts(m)).toEqual([]);
  expect(await db.admin`select 1 from jobs where team_id = ${t.id} and kind = ${PROMPT_JOB}`).toEqual([]);

  // If the node STILL hasn't moved a full STALL_MS after answeredAt, watchdog stalls and interrupts.
  clock.at = answeredAt + STALL_MS;
  await watchOnly();
  expect(await t.stalls()).toEqual([`thread.failed: "Task lead-3" on devbox stalled: no progress for 10 min while waiting on a tool prompt, so fleetd interrupted it`]);
  expect(interrupts(m)).toEqual([{ op: "interrupt", sessionId: "lead-3", runId: "r3", reason: "watchdog" }]);
  m.node.close();
});

const MIN = 60_000;

/**
 * A machine whose one agent runs on through its links: `deploy` moves its link to the other instance, `away` ms later.
 * It says again what it last said there, and answers a follow, as fleetd's node does. `skew`: how far its clock is ahead.
 * `hosted`: it answers a follow with the session itself, as fleetd's own computers do.
 */
async function through(name: string, items: ThreadItem[] = [], { skew = 0, hosted = false } = {}) {
  const t = await a(name);
  let last: SessionSummary | undefined;
  const taken: SessionCall[] = [];
  const base = agent();
  let replays = 0;
  const node = (call: SessionCall, m: Machine): Answer => {
    if (call.op === "interrupt") taken.push(call);
    if (call.op === "subscribe") {
      if (call.after === undefined || !last) return snapshot(1, last ? [last] : [])(call, m);
      replays++;
      m.say(call.after + 1, { type: "session_updated", ...last });
      const ended = last.status === "idle" ? 1 : 0;
      if (ended) m.say(call.after + 2, { type: "session_updated", ...last });
      m.say(call.after + 1 + ended, { type: "caught_up" });
      return { kind: "done" };
    }
    if (call.op === "follow" && last) {
      const snap = { summary: last, messages: [], items, runs: last.latestRun ? [last.latestRun] : [], truncated: false };
      if (hosted) return { kind: "snapshot", ...snap };
      m.node.send({ t: "thread_event", sessionId: last.sessionId, at: isoMs(clock.at + skew), event: { type: "snapshot", ...snap } });
      return { kind: "done" };
    }
    const said = base(call, m);
    if (said && "kind" in said && said.kind === "launched") last = said.summary;
    return said;
  };
  let m = await online(t, 0, node);
  let on = 0;
  await starts(two.service).start(t.id, (await t.add("Work")).taskId);
  const { sessionId, runId } = await launched(m);
  const ref = { machineId: "devbox", threadId: sessionId };
  const views = () => executors([one, two][on]!.service).views;
  await Promise.all([followed(t, sessionId), looping(t)]);
  /** `slowMs`: how long the instance that goes waits for its database. */
  const deploy = async (away = 0, slowMs = 0) => {
    // The machine is heard until its link goes.
    m.tell("another", { type: "delta", messageId: "m", append: "." });
    await Bun.sleep(20);
    const from = [one, two][on]!.service;
    const { transaction } = from.db;
    from.db.transaction = (async (...args: Parameters<typeof transaction>) => {
      if (slowMs && args[0] === t.id) await Bun.sleep(slowMs);
      return transaction.apply(from.db, args);
    }) as typeof transaction;
    const gone = new Promise((seen) => m.node.ws.addEventListener("close", seen, { once: true }));
    const closed = links(from).local(t.id, "devbox")!.close(CLOSE.RESTART, "workspace restarting");
    await gone;
    clock.at += away;
    on = 1 - on;
    m = await online(t, on, node, { key: m.node.key });
    await until(async () => {
      await views().follow(t.id, ref).catch(() => {});
      return views().progress(t.id, ref);
    }, "the follow on the next instance");
    await closed;
    from.db.transaction = transaction;
  };
  const quietFor = async (ms: number) => {
    clock.at += ms;
    await round();
    return t.stalls();
  };
  const says = async () => {
    m.tell(sessionId, { type: "delta", messageId: "m1", append: "more" });
    await until(() => views().progress(t.id, ref)?.lastFrameMs === clock.at, "its words");
  };
  const set = (to: Partial<SessionSummary>) => void (last = { ...last!, ...to });
  /** What it last did is in its records, `ago` ms old. */
  const recorded = (ago = 0) => set({ updatedAt: isoMs(clock.at + skew - ago) });
  recorded();
  return { t, sessionId, runId: runId!, deploy, quietFor, says, set, recorded, replays: () => replays, interrupted: () => taken.length, close: () => m.node.close() };
}

test("a turn quiet through deploys is stopped once it was quiet for ten minutes in all, not ten from the last deploy", async () => {
  const s = await through("quiet-deploys");
  expect(await s.quietFor(8 * MIN)).toEqual([]);
  await s.deploy();
  expect(await s.quietFor(HEARD_MS - 1000)).toEqual([]);
  expect(await s.quietFor(1000)).toEqual([`thread.failed: "Task ${s.sessionId}" on devbox stalled: no progress for 10 min outside a tool, so fleetd interrupted it`]);
  expect(s.interrupted()).toBe(1);
  expect(s.replays()).toBe(1);
  s.close();
});

test("a turn's last words count although its records don't have them yet", async () => {
  const s = await through("works-deploy");
  await s.quietFor(9 * MIN);
  await s.says();
  await s.deploy();
  expect(await s.quietFor(8 * MIN)).toEqual([]);
  expect(await s.quietFor(2 * MIN - 1000)).toEqual([]);
  expect(await s.quietFor(1000)).toHaveLength(1);
  s.close();
});

test("what a turn did between two links counts, by its records", async () => {
  const s = await through("between");
  await s.quietFor(9 * MIN);
  s.recorded(5000);
  await s.deploy();
  expect(await s.quietFor(9 * MIN)).toEqual([]);
  expect(await s.quietFor(MIN)).toHaveLength(1);
  s.close();
});

test.each([["its computer's", false], ["fleetd's own computer's", true]])("a command that ended between two links, by %s records, leaves its turn ten minutes from then", async (_whose, hosted) => {
  const command = { id: "i1", runId: "", status: "running", title: "Bash", startedAt: AT, updatedAt: AT, kind: { type: "command", command: "bun test", timeoutMs: 30 * MIN } } as unknown as ThreadItem;
  const s = await through(`command-ends-${hosted}`, [command], { hosted });
  command.runId = s.runId;
  await s.quietFor(MIN);
  await s.deploy();
  expect(await s.quietFor(15 * MIN)).toEqual([]);
  const at = isoMs(clock.at + 1000);
  Object.assign(command, { status: "completed", updatedAt: at, completedAt: at });
  await s.deploy(2000);
  expect(await s.quietFor(1000)).toEqual([]);
  expect(await s.quietFor(10 * MIN - 3000)).toEqual([]);
  expect(await s.quietFor(1000)).toHaveLength(1);
  s.close();
});

test("a turn's quiet is handed on also when the instance that goes waits for its database", async () => {
  const s = await through("slow-end");
  expect(await s.quietFor(8 * MIN)).toEqual([]);
  await s.deploy(0, 600);
  expect(await s.quietFor(2 * MIN)).toHaveLength(1);
  s.close();
});

test("a turn quiet through deploys less than two minutes apart is stopped too", async () => {
  const s = await through("often");
  let minutes = 0;
  while ((await s.quietFor(1.5 * MIN)).length === 0 && minutes < 30) {
    minutes += 1.5;
    await s.deploy();
  }
  expect(minutes + 1.5).toBe(12);
  expect(s.interrupted()).toBe(1);
  s.close();
});

test.each([["behind", -10 * MIN], ["ahead", 10 * MIN]])("a machine whose clock is %s has its turns' quiet counted alike", async (way, skew) => {
  const s = await through(`skew-${way}`, [], { skew });
  await s.quietFor(MIN);
  s.recorded();
  await s.says();
  await s.deploy();
  expect(await s.quietFor(8 * MIN)).toEqual([]);
  await s.deploy();
  expect(await s.quietFor(2 * MIN - 1000)).toEqual([]);
  expect(await s.quietFor(1000)).toHaveLength(1);
  s.close();
});

test("a deploy leaves a command its time, and an agent whose turn ended with a Monitor running", async () => {
  const command = { id: "i1", runId: "", status: "running", title: "Bash", startedAt: AT, updatedAt: AT, kind: { type: "command", command: "bun test", timeoutMs: 30 * MIN } } as unknown as ThreadItem;
  const s = await through("command-deploy", [command]);
  const waits = await through("monitor-deploy");
  command.runId = s.runId;
  waits.set({ status: "idle", activeRunId: undefined, latestRun: { id: "r", status: "completed", ordinal: 1, startedAt: AT, endedAt: AT }, backgroundUntil: isoMs(NOW + 60 * MIN) });
  await s.quietFor(9 * MIN);
  await Promise.all([s.deploy(), waits.deploy()]);
  expect(await s.quietFor(30 * MIN)).toEqual([]);
  // Its own time and ten minutes more, counted through the deploy.
  expect(await s.quietFor(MIN)).toEqual([`thread.failed: "Task ${s.sessionId}" on devbox stalled: no progress for 40 min inside a tool, so fleetd interrupted it`]);
  expect(await waits.t.stalls()).toEqual([]);
  expect(waits.interrupted()).toBe(0);
  s.close();
  waits.close();
});

test("the time a machine was away counts for none of its turns' quiet, nor what was before it", async () => {
  const s = await through("away");
  await s.quietFor(MIN);
  await s.deploy(60 * MIN);
  expect(await s.quietFor(MIN)).toEqual([]);
  await s.deploy();
  expect(await s.quietFor(9 * MIN - 1000)).toEqual([]);
  expect(await s.quietFor(1000)).toHaveLength(1);
  s.close();
});

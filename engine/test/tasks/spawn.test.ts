// A lead's spawn (`task_spawn`), with two instances: asked through the one that doesn't hold the machine's socket,
// the task launches once and runs, and the answer says what the hub's says (the queue's place, the project's other
// writers and what each changed, the duplicate check's note); each refusal is the hub's and stores nothing; two
// spawns at once, one through each instance, take turns on the team's board, a lead with many open tasks is not
// refused, and the second of two like writers finds the first; a project with no repo recorded is read from its root
// by one spawn at a time. The node is fleetd's fake with sessions (./machine.ts). No `claude` runs, and the
// clock is the test's.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { ToolError } from "fleetd/shared/errors";
import { CAP_CLAUDE_MODELS } from "fleetd/shared/node_link";
import type { Instance } from "../../src/instance.ts";
import { recoverSpawn } from "../../src/leads/calls.ts";
import { once } from "../../src/leads/once.ts";
import { CAP_PROVIDER_MODELS } from "../../src/projects/models.ts";
import { starts } from "../../src/tasks/launch.ts";
import { LEAD_CALLS } from "../../src/tasks/lead_calls.ts";
import { spawn, type SpawnInput } from "../../src/tasks/spawn.ts";
import { instance, project, type TestDb, stopTeamsCluster, beatAll, startPair } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { online, running } from "./machine.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  // The clock test/link/fixtures.ts shares: where the file before this one left it is not this file's.
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(() => beatAll(one, two));
afterEach(() => {
  clock.at = NOW;
});
afterAll(() => stopTeamsCluster(teams, db, one, two));

type Spawn = { title: string; kind?: Task["kind"]; workstreamId?: string } & Record<string, unknown>;

/** A team of its own with an order of project p1 on its `devbox`, its address in front of each instance. */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  // The order has its brief, so the machine coming online starts no lead for it: only tasks launch here.
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  // Sonnet starts off in Settings › AI: these tests name it, so it is switched on.
  await db.admin`insert into ai_models (team_id, model, fast, company, enabled) values (${t.id}, 'claude-sonnet-5-5', 0, 'claude', 1)`;
  const lead = { projectRef: order.projectRef, by: "lead:devbox/p1", agent: { kind: "lead" } } as LeadCaller;
  /** The lead's `task_spawn` through `via`, as the lead's channel hands it on: the answer, or the refusal. */
  const spawn = async (via: Instance, call: Spawn, as: LeadCaller = lead): Promise<{ task: Task; next?: string } | ToolError> => {
    const op = LEAD_CALLS.task_spawn;
    if (!op) throw new Error("no task_spawn");
    const sent = { op: "task_spawn", workstreamId: order.workstreamId, kind: "write", prompt: `Do this: ${call.title}`, ...call };
    return await op(via.service, t.id, as, sent).then(
      (answer) => answer as { task: Task; next?: string },
      (error: unknown) => {
        if (!(error instanceof ToolError)) throw error;
        return error;
      },
    );
  };
  return {
    ...t,
    ...order,
    lead,
    spawn,
    tasks: async () => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} order by n`).map((row) => row.data),
    /** The team's thread events are in the log, `n` of them. */
    said: (n: number) => until(async () => (await t.events()).filter((e) => e.startsWith("thread.")).length === n, `${n} thread events`),
  };
}

/**
 * `spawns`, begun together while no task can be stored: each is as far as it gets without the other's task before
 * the first insert goes through, so one that didn't wait for the other's turn has counted and checked without it.
 */
async function together<T>(spawns: () => Promise<T>[]): Promise<T[]> {
  const gate = await db.admin.reserve();
  try {
    await gate`begin`;
    // Reads of tasks go on; an insert waits.
    await gate`lock table tasks in share row exclusive mode`;
    const all = Promise.all(spawns());
    await until(
      async () => (await db.admin`select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where a.datname = current_database() and not l.granted`).length >= 2,
      "both spawns waiting",
    );
    await gate`commit`;
    return await all;
  } finally {
    gate.release();
  }
}
const refused = (answer: { task: Task; next?: string } | ToolError) => (answer instanceof ToolError ? { code: answer.code, message: answer.message, fix: answer.fix } : answer);
const spawned = (answer: { task: Task; next?: string } | ToolError) => {
  if (answer instanceof ToolError) throw answer;
  return answer;
};

test("own placement survives the queue, a restart, offline spill and a pause before launch", async () => {
  const t = await a("own-machine");
  const call = { title: "Check the camera", kind: "read", placement: "own" } as const;
  const task = spawned(await t.spawn(one, call)).task;
  expect(task).toMatchObject({ state: "queued", placement: "own", queuedReason: expect.stringContaining("devbox is offline") });
  expect(spawned(await t.spawn(two, call)).task).toEqual(task);
  let live = false;
  let paused = true;
  const launched: string[] = [];
  const restarted = await instance(db, "restarted", { clock, machines: {
    connected: async () => live,
    spillsOffline: async () => true,
    paused: async () => paused ? { guard: true, brake: false, text: "Low disk space" } : undefined,
    hostable: async () => true,
    onProvided: async () => () => ({ granted: false, reason: "Waiting for fleetd's computers." }),
    launch: async (_team, _task, _handoff, _steer, _holder, on) => {
      launched.push(on);
      return { threadId: "camera" };
    },
  } });
  try {
    clock.at += 60 * 60_000;
    const start = () => starts(restarted.service).start(t.id, task.taskId);
    expect(await start()).toEqual(task);
    live = true;
    expect(await start()).toMatchObject({ placement: "own", state: "queued", queuedReason: "Low disk space" });
    paused = false;
    await db.admin`insert into slot_settings (team_id, key, value) values (${t.id}, 'cap', 0)`;
    expect(await start()).toMatchObject({ state: "queued", queuedReason: expect.stringContaining("fleet cap") });
    expect(launched).toEqual([]);
    await db.admin`delete from slot_settings where team_id = ${t.id}`;
    expect(await start()).toMatchObject({ placement: "own", state: "running", threadRef: { machineId: "devbox" } });
    expect(launched).toEqual(["devbox"]);
    const normal = spawned(await t.spawn(restarted, { title: call.title, kind: call.kind })).task;
    expect(normal.queuedReason).toBe("Waiting for fleetd's computers.");
    expect(normal).not.toHaveProperty("placement");
  } finally {
    await restarted.stop();
  }
});

test("own placement waits when the bot has no machine", async () => {
  const t = await a("no-machine");
  const order = await project(db, t.id, "hosted", "remote");
  const lead = { ...t.lead, projectRef: order.projectRef };
  const result = await t.spawn(one, { workstreamId: order.workstreamId, title: "Read device", kind: "read", placement: "own", size: "8/16", fresh: true }, lead);
  expect(spawned(result).task).toMatchObject({ state: "queued", placement: "own", queuedReason: expect.stringContaining("no machine of its own") });
  expect(spawned(result).next).toContain("ignored on your own machines");
  expect(spawned(result).next).not.toContain("empty folder");
  expect(await db.admin`select 1 from slot_claims where team_id = ${t.id}`).toHaveLength(0);
});

test("an older instance cannot take an own-machine request out of the queue during rollout", async () => {
  const t = await a("own-rollout");
  const older = crypto.randomUUID();
  await db.admin`insert into instances (instance_id, name, address, version, abilities) select ${older}, 'older', address, version, '{}' from instances limit 1`;
  try {
    expect(refused(await t.spawn(one, { title: "Check the camera", kind: "read", placement: "own" }))).toMatchObject({ message: expect.stringContaining("updating") });
    expect(await t.tasks()).toEqual([]);
  } finally {
    await db.admin`delete from instances where instance_id = ${older}`;
  }
});

test("a launch that loses its reply after queuing a task and a retry on another instance report the same task", async () => {
  const t = await a("lost-start");
  const call = { title: "Read the cart", kind: "read" } as const;
  const launcher = starts(one.service);
  const start = launcher.start;
  const other = starts(two.service);
  const otherStart = other.start;
  const attempts: string[] = [];
  launcher.start = async (team, taskId) => {
    attempts.push(taskId);
    await start(team, taskId);
    throw new ToolError("machine_offline", "fleetd is restarting; try again");
  };
  other.start = launcher.start;
  try {
    const first = await t.spawn(one, call);
    const retry = await t.spawn(two, call);
    const tasks = await t.tasks();
    expect(tasks).toEqual([expect.objectContaining({ taskId: "T1", state: "queued", queuedReason: "machine devbox is offline" })]);
    expect(attempts).toEqual(["T1"]);
    expect(spawned(first).task).toEqual(tasks[0]!);
    expect(spawned(first).next).toContain("Start not confirmed");
    expect(spawned(retry).task).toEqual(tasks[0]!);
    expect(spawned(retry).next).toContain("reused");
  } finally {
    launcher.start = start;
    other.start = otherStart;
  }
});

test("a same-ID replay after the first instance stops before saving its answer finds the committed spawn", async () => {
  const t = await a("lost-answer");
  const call = { op: "task_spawn", workstreamId: t.workstreamId, title: "Read cart", kind: "read", prompt: "Check the cart" } as const;
  const frame = { id: "first", threadId: "lead-thread", callId: `cli-4242-${crypto.randomUUID()}`, cwd: "/work/p1", call };
  await expect(once(one.service, t.id, "devbox", frame, async () => {
    spawned(await t.spawn(one, call));
    throw new Error("instance stopped");
  })).rejects.toThrow("instance stopped");
  await db.admin`update lead_calls_once set instance_id = 'gone' where team_id = ${t.id}`;
  const replay = await once(two.service, t.id, "devbox", { ...frame, id: "second", resent: true }, async () => {
    throw new Error("must not run the call again");
  });
  expect(replay).toMatchObject({ id: "second", result: { op: "task_spawn", task: { taskId: "T1", state: "queued" } } });
  expect(await t.tasks()).toHaveLength(1);
});

test("a retry during rollout finds the older instance's unkeyed task but not a different model", async () => {
  const t = await a("rollout");
  const call = { workstreamId: t.workstreamId, title: "Read shelf", kind: "read", prompt: "Read shelf" } as const;
  const first = await spawn(one.service, t.id, t.projectRef, call, t.lead);
  expect(spawned(await t.spawn(two, call)).task.taskId).toBe(first.task.taskId);
  expect(await t.tasks()).toHaveLength(1);
  expect(spawned(await t.spawn(two, { ...call, reasoning: "low" })).task.taskId).toBe("T2");
  const own = spawned(await t.spawn(two, { ...call, placement: "own" })).task;
  expect(own.taskId).not.toBe(first.task.taskId);
  expect(own.placement).toBe("own");
  const full = { ...call, computer: "full" } as const;
  const requested = spawned(await t.spawn(two, full)).task;
  expect(requested.taskId).not.toBe(first.task.taskId);
  expect(requested.computer).toBe("full");
  expect(spawned(await t.spawn(one, full)).task).toEqual(requested);
  const writer = { ...call, kind: "write" as const, title: "Change cart", paths: ["cart.ts"] };
  const written = await spawn(one.service, t.id, t.projectRef, writer, t.lead);
  expect(spawned(await t.spawn(two, writer)).task.taskId).toBe(written.task.taskId);
});

test("an unanswered claim from an older host recovers only a matching committed spawn for the lead", async () => {
  const t = await a("old-claim");
  await db.admin`insert into leads (team_id, machine_id, project_id, thread_id, started_at, session_generation) values (${t.id}, 'devbox', 'p1', 'lead-thread', '', 1)`;
  const input = { workstreamId: t.workstreamId, title: "Change cart", kind: "write" as const, prompt: "Check the cart", paths: ["cart.ts"] };
  const first = await spawn(one.service, t.id, t.projectRef, input, t.lead);
  const replay = async (threadId: string, request: SpawnInput) => {
    const callId = `cli-4242-${crypto.randomUUID()}`;
    await db.admin`insert into lead_calls_once (team_id, machine_id, session_id, call_id, instance_id, expires_ms)
      values (${t.id}, 'devbox', ${threadId}, ${callId}, 'gone', ${clock.at + 60_000})`;
    const frame = { id: "second", threadId, callId, cwd: "/work/p1", resent: true, call: { op: "task_spawn" as const, ...request } };
    return once(two.service, t.id, "devbox", frame, async () => {
      throw new Error("must not run the call again");
    });
  };
  expect(await replay("lead-thread", input)).toMatchObject({ result: { op: "task_spawn", task: first.task } });
  expect(await replay("lead-thread", { ...input, title: "Another task" })).toMatchObject({ error: { code: "machine_offline" } });
  expect(await replay("other-thread", input)).toMatchObject({ error: { code: "machine_offline" } });
  expect(await t.tasks()).toHaveLength(1);

  const read = { workstreamId: t.workstreamId, title: "Read cart", kind: "read" as const, prompt: "Check the cart" };
  const low = { ...read, reasoning: "low" as const };
  const named = { ...read, repo: "api" };
  const light = await spawn(one.service, t.id, t.projectRef, low, t.lead);
  expect(await replay("lead-thread", read)).toMatchObject({ error: { code: "machine_offline" } });
  const normal = await spawn(one.service, t.id, t.projectRef, read, t.lead);
  await db.admin`insert into repos (team_id, n, machine_id, project_id, name, checkout_machine_id, checkout_project_id) values (${t.id}, 1, 'devbox', 'p1', 'api', 'devbox', 'api')`;
  const api = await spawn(one.service, t.id, t.projectRef, named, t.lead);
  expect(await replay("lead-thread", low)).toMatchObject({ result: { task: light.task } });
  expect(await replay("lead-thread", read)).toMatchObject({ result: { task: normal.task } });
  expect(await replay("lead-thread", named)).toMatchObject({ result: { task: api.task } });
  await spawn(one.service, t.id, t.projectRef, read, t.lead);
  expect(await replay("lead-thread", read)).toMatchObject({ error: { code: "machine_offline" } });
  expect(await t.tasks()).toHaveLength(5);
});

test("legacy recovery checks the local folder's branch and the models served for Auto", async () => {
  const t = await a("old-auto");
  await db.admin`insert into leads (team_id, machine_id, project_id, thread_id, started_at, session_generation) values (${t.id}, 'devbox', 'p1', 'lead-thread', '', 1)`;
  await db.admin`insert into repos (team_id, n, machine_id, project_id, name, checkout_machine_id, checkout_project_id) values (${t.id}, 1, 'devbox', 'p1', 'api', 'devbox', 'api')`;
  const { node } = await online(t, 0, (call) => {
    if (call.op === "default_branch") return { kind: "default_branch", branch: "main" };
    if (call.op === "claude_models") return { kind: "claude_models", models: [{ id: "claude-sonnet-5-5" }] };
  }, { capabilities: [CAP_CLAUDE_MODELS] });
  const launcher = starts(one.service);
  const start = launcher.start;
  launcher.start = async () => undefined;
  const replay = (input: SpawnInput) => recoverSpawn(one.service, t.id, "devbox", {
    id: "replay", threadId: "lead-thread", cwd: "/work/p1", call: { op: "task_spawn", ...input },
  });
  try {
    const write = { workstreamId: t.workstreamId, title: "Change cart", kind: "write" as const, prompt: "Change cart" };
    const local = await spawn(one.service, t.id, t.projectRef, write, t.lead);
    expect(local.task.repoId).toBeUndefined();
    const writer = await replay(write);
    const account = { sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: new Date(NOW).toISOString() };
    await db.admin`insert into claude_accounts (team_id, account, data) values (${t.id}, 'hub', ${account}::jsonb)`;
    const read = { workstreamId: t.workstreamId, title: "Read cart", kind: "read" as const, prompt: "Read cart" };
    const auto = await spawn(one.service, t.id, t.projectRef, read, t.lead);
    expect(auto.task.profile).toBe("claude-sonnet-5-5-high");
    expect([writer?.taskId, (await replay(read))?.taskId]).toEqual([local.task.taskId, auto.task.taskId]);
  } finally {
    launcher.start = start;
    node.close();
  }
});

test("simultaneous identical calls share a task, but different arguments and a later request do not", async () => {
  const t = await a("retry");
  const call = { title: "Read the cart", kind: "read" } as const;
  const both = await together(() => [t.spawn(one, call), t.spawn(two, call)]);
  expect(both.map((answer) => spawned(answer).task.taskId)).toEqual(["T1", "T1"]);
  expect(spawned(await t.spawn(two, { ...call, reasoning: "low" })).task.taskId).toBe("T2");
  clock.at += 5 * 60_000 + 1;
  expect(spawned(await t.spawn(one, call)).task.taskId).toBe("T3");
});

test("a spawn is refused in the hub's words and stores nothing: a workstream that is not the project's or not open, a repo it has not, a model the workspace doesn't offer, an archived project; a review runs on the bot's Agents pick", async () => {
  const t = await a("refusals");
  const elsewhere = await project(db, t.id, "devbox", "p2");

  expect(refused(await t.spawn(two, { title: "Add a cart", workstreamId: "W999" }))).toEqual({ code: "not_found", message: "No workstream W999 in this bot.", fix: "Use a workstream id from your digest." });
  expect(refused(await t.spawn(two, { title: "Add a cart", workstreamId: elsewhere.workstreamId }))).toMatchObject({ code: "not_found", message: `No workstream ${elsewhere.workstreamId} in this bot.` });
  expect(refused(await t.spawn(two, { title: "Add a cart", repo: "api" }))).toEqual({
    code: "not_found",
    message: "No repo api in this bot: it has none.",
    fix: "Leave repo out: the agent works in the bot's directory.",
  });
  expect(refused(await t.spawn(two, { title: "Add a cart", model: "claude-turbo-9" }))).toMatchObject({
    code: "invalid",
    message: expect.stringMatching(/^Not spawned: claude-turbo-9 is not a model fleetd knows; it offers `claude-opus-5-6`, /),
    fix: "Leave `model` out for the bot's Agents pick, or name one of those.",
  });
  expect(await t.tasks()).toEqual([]);

  // A manual review runs on the bot's Agents pick (Auto: Opus 5.6 at high), whatever its lead named; with no machine
  // online it waits for one.
  const review = spawned(await t.spawn(one, { title: "Review the cart", kind: "review", pr: "https://github.com/acme/web/pull/7", model: "claude-sonnet-5-5", qa: true }));
  expect(review.task).toMatchObject({ taskId: "T1", state: "queued", kind: "review", profile: "high", qa: true, pr: "https://github.com/acme/web/pull/7", queuedReason: "machine devbox is offline" });
  expect(review.next).toBe("A manual review uses the bot's Agents pick. Assign train reviewers on the writer.");
  // Any other agent runs on the model and level its lead names, a level alone on the pick's model at it, each on the
  // profile made for it.
  const named = spawned(await t.spawn(one, { title: "Read the cart", kind: "read", model: "claude-sonnet-5-5", reasoning: "medium" }));
  expect(named.task.profile).toBe("claude-sonnet-5-5-medium");
  const level = spawned(await t.spawn(one, { title: "Read the till", kind: "read", reasoning: "low" }));
  expect(level.task.profile).toBe("claude-opus-5-6-low");

  // Its order closed: nothing more is spawned for it.
  await db.admin`update workstreams set state = 'closed', data = data || '{"state":"closed"}'::jsonb where team_id = ${t.id} and 'W' || n = ${t.workstreamId}`;
  expect(refused(await t.spawn(two, { title: "Add a cart" }))).toMatchObject({ code: "invalid", message: `Workstream ${t.workstreamId} is closed; tasks run only for open workstreams.` });
  // The project archived in the app: it starts no agents.
  await db.admin`insert into project_settings (team_id, machine_id, project_id, archived_ms) values (${t.id}, 'devbox', 'p1', ${NOW})`;
  expect(refused(await t.spawn(two, { title: "Add a cart" }))).toEqual({ code: "invalid", message: "This bot is archived: it starts no agents.", fix: "Ask the person to bring it back in the app first." });
  expect((await t.tasks()).map((x) => x.taskId)).toEqual(["T1", "T2", "T3"]);
});

test("spawn distinguishes a missing connection, a switched-off model and a model the key doesn't serve", async () => {
  const t = await a("model-switch");
  const ask = (model: string) => t.spawn(one, { title: "Read the cart", kind: "read", model });
  await db.admin`insert into ai_models (team_id, model, fast, company, enabled) values (${t.id}, 'gemini-4-neon', 0, 'google', 0)`;
  expect(refused(await ask("gemini-4-neon"))).toMatchObject({
    code: "invalid",
    message: expect.stringContaining("Not spawned: Gemini 4 Neon is unavailable because Google Antigravity isn't connected."),
  });
  const { node } = await online(t, 0, (call) => {
    if (call.op === "claude_models") return { kind: "claude_models", models: [{ id: "gemini-4-neon-high" }] };
    if (call.op === "default_branch") return { kind: "default_branch", branch: "main" };
    if (call.op === "launch") return { kind: "launched", summary: running(call.sessionId, call.runId) };
  }, { capabilities: [CAP_PROVIDER_MODELS] });
  try {
    const account = { sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: new Date(NOW).toISOString() };
    await db.admin`insert into claude_accounts (team_id, account, data) values (${t.id}, 'gemini', ${account}::jsonb)`;
    expect(refused(await ask("gemini-4-neon"))).toMatchObject({
      code: "invalid",
      message: expect.stringContaining("Not spawned: Gemini 4 Neon is switched off. Ask an admin to turn it on in Settings › AI & models › Available models › Google Antigravity."),
    });
    expect(refused(await ask("gemini-4-argon"))).toMatchObject({
      code: "invalid",
      message: expect.stringContaining("Not spawned: Gemini 4 Argon is not served by this workspace's Gemini endpoint; it offers"),
    });
    expect(await t.tasks()).toEqual([]);
    expect(spawned(await ask("claude-sonnet-5-5")).task).toMatchObject({ state: "running", profile: "claude-sonnet-5-5-high" });
  } finally {
    node.close();
  }
});

test("spawn keeps Claude's refusal even when the model is also switched off", async () => {
  const t = await a("model-refused");
  await one.service.db.transaction(t.id, async (tx) => {
    await tx`insert into profiles (name, model, effort, refused, is_default, set_at)
      values ('sonnet', 'claude-sonnet-5-5', 'high', 'Plan excludes this model', 0, ${new Date(NOW).toISOString()})`;
  });
  const ask = async () => refused(await t.spawn(one, { title: "Read the cart", kind: "read", model: "claude-sonnet-5-5" }));
  const refusal = { code: "invalid", message: "Not spawned: Claude refused Sonnet 5.5: Plan excludes this model." };
  expect(await ask()).toMatchObject(refusal);
  await db.admin`update ai_models set enabled = 0 where team_id = ${t.id} and model = 'claude-sonnet-5-5'`;
  expect(await ask()).toMatchObject(refusal);
  expect(await t.tasks()).toEqual([]);
});

test("a lead past 32 open tasks is not refused: two spawns at once, one through each instance, both store a task", async () => {
  const t = await a("fanout");
  // The board gives the bot room for 16 agents now, and
  // 40 of its tasks are open: past the 32 a lead was once held to. What can't run yet queues.
  await db.admin`insert into slot_shares (team_id, machine_id, project_id, share) values (${t.id}, 'devbox', 'p1', 16)`;
  for (let n = 1001; n <= 1040; n++) {
    const made = { taskId: `T${n}`, projectRef: t.projectRef, workstreamId: t.workstreamId, title: `Task ${n}`, kind: "read", prompt: "Read.", state: "idle", attempt: 1, createdAt: new Date(NOW).toISOString() };
    await db.admin`insert into tasks (team_id, n, machine_id, project_id, workstream_id, state, data) values (${t.id}, ${n}, 'devbox', 'p1', ${t.workstreamId}, 'idle', ${made}::jsonb)`;
  }
  // Each for an order of its own: what makes them take turns is the team's board, not an order's row.
  const second = await project(db, t.id, "devbox", "p1");
  const both = await together(() => [t.spawn(one, { title: "Read the cart", kind: "read" }), t.spawn(two, { title: "Read the till", kind: "read", workstreamId: second.workstreamId })]);
  expect(both.map((x) => spawned(x).task.state)).toEqual(["queued", "queued"]);
  expect((await t.tasks()).filter((x) => x.projectRef.projectId === "p1")).toHaveLength(42);
});

test("a split spawn is refused without creating a partial task", async () => {
  const t = await a("split-refused");
  const split = { title: "Service", prompt: "Build server", paths: ["service/**"] };
  const expected = { code: "invalid", message: "Resubmit both parts in one prompt with all paths and leave out split." };
  expect(refused(await t.spawn(one, { title: "Client", paths: ["client/**"], split }))).toMatchObject(expected);
  await expect(
    spawn(one.service, t.id, t.projectRef, { workstreamId: t.workstreamId, title: "Client", kind: "write", prompt: "Do this: Client", paths: ["client/**"], split } as SpawnInput, t.lead),
  ).rejects.toMatchObject(expected);
  expect(await t.tasks()).toEqual([]);
});

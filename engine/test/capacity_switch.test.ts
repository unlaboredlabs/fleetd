import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { settle } from "fleetd/box/session_state";
import type { HubEvent, Task } from "fleetd/contracts";
import { ExecutorError } from "fleetd/hub/executor/error";
import { launchIds } from "fleetd/hub/executor/launch_call";
import { applyMachineEvent, newShellState, transitionEvent } from "fleetd/hub/executor/shell_mapper";
import { requestId } from "fleetd/hub/tasks/launch";
import { switched } from "fleetd/hub/tasks/recovery";
import { companyOf } from "fleetd/shared/ai_models";
import { CAP_ACCOUNT_SLOTS, CAP_CLAUDE_ACCOUNTS, CAP_CODEX, CAP_EXACT_LEAD, CAP_LAUNCH_AHEAD, CAP_MODEL_ACCOUNTS, CAP_PROFILE_NAMES, CAP_TURN_ACCOUNT } from "fleetd/shared/node_link";
import type { RunInfo, SessionSummary } from "fleetd/shared/sessions";
import { append, type Run } from "../src/area.ts";
import { ensureChat } from "../src/chat/flow.ts";
import { add } from "../src/chat/messages.ts";
import type { Instance } from "../src/instance.ts";
import { follow, UNANSWERED_JOB } from "../src/leads/follow.ts";
import { launchProfile, switchIfDue } from "../src/leads/fresh.ts";
import { ports, STARTS } from "../src/leads/ports.ts";
import { launchedOf } from "../src/leads/start.ts";
import { setSwitch } from "../src/projects/ai_models.ts";
import { replacement } from "../src/projects/capacity.ts";
import { pickProfile, runsOn, setPick } from "../src/projects/picks.ts";
import { profiles } from "../src/projects/profiles.ts";
import { executors } from "../src/tasks/executor/index.ts";
import { follower } from "../src/tasks/follow.ts";
import { HANDOFF, handoffJob, ready } from "../src/tasks/handoff.ts";
import { resumeRun, resumeTask } from "../src/tasks/resume.ts";
import { launchMessages, locked, message, tasks, write } from "../src/tasks/tasks.ts";
import { continueId, continues } from "../src/tasks/usage/port.ts";
import { read } from "../src/tasks/usage/state.ts";
import { limitHit, TICK, tick } from "../src/tasks/usage/usage.ts";
import { answered } from "../src/vault/account_stop.ts";
import { database, instance, project, type TestDb, team, whole } from "./harness.ts";

const start = Date.UTC(2031, 4, 6);
const reset = start + 3_600_000;
const clock = { at: start, now: () => clock.at };
const opus = "claude-opus-5-5";
const neon = "gemini-4-neon";
const astra = "gpt-6.3-astra";
const bot = { machineId: "devbox", projectId: "shop" };
const thread = { machineId: bot.machineId, threadId: "original" };
const at = new Date(start).toISOString();
const limited = { ...thread, at, seq: 1, type: "thread.usage_limited", summary: "out", data: { runId: "run", usageClass: "usage_limit", resumeAt: new Date(reset).toISOString() } } as const;
const credit = { ...thread, at, seq: 2, type: "thread.failed", summary: "out", data: { runId: "run", error: { class: "invalid_request", message: "Your credit balance is too low" } } } as const;
let db: TestDb;
let app: Instance;

beforeAll(async () => {
  db = await database();
  app = await instance(db, "cloud", { clock });
});
afterAll(async () => {
  await app.stop();
  await db.drop();
});

async function setup(name: string, role: "agents" | "leads", model = opus) {
  clock.at = start;
  const id = await team(db, name);
  const order = await project(db, id, bot.machineId, bot.projectId);
  const service = app.service;
  const run = <Result>(work: (run: Run) => Promise<Result>) => whole(service.db, id, (tx) => work({ tx, clock, service, team: id }));
  await run(async ({ tx }) => {
    const [link] = await tx`insert into connections (connection_id, instance_id, kind, subject) values (gen_random_uuid(), ${app.id}, 'node', 'devbox') returning connection_id`;
    const caps = [CAP_CLAUDE_ACCOUNTS, CAP_MODEL_ACCOUNTS, CAP_CODEX, CAP_EXACT_LEAD, CAP_LAUNCH_AHEAD, CAP_PROFILE_NAMES];
    await tx`insert into machine_links (machine_id, connection_id, link_id, seen_ms, runner, capabilities) values ('devbox', ${link!.connection_id}, 1, 0, '{}', ${caps})`;
    await tx`insert into machines (machine_id, data) values ('devbox', '{"machineId":"devbox","name":"devbox"}')`;
    await tx`insert into claude_accounts (account, data) values ('openai', ${{ sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }], updatedAt: at }}::jsonb)`;
    await setSwitch(tx, clock, astra, true);
    await setSwitch(tx, clock, model, true);
    await setPick(tx, clock, bot, role, { model, reasoning: "high" });
    await setPick(tx, clock, bot, role === "agents" ? "leads" : "agents", { model: astra, reasoning: "medium" });
    const profile = await pickProfile(tx, clock, bot, role);
    if (role === "agents") {
      const task: Task = { ...order, taskId: "T1", kind: "write", state: "running", title: "Ship it", prompt: "Ship it", branch: "feature", attempt: 1, profile, threadRef: thread, createdAt: at };
      await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, pending_message, funding_requesters, data)
        values (1, 'devbox', 'shop', ${order.workstreamId}, 'running', 'original', 'Keep the tests', '[]', ${task}::jsonb)`;
    } else {
      const picked = await STARTS.leadProfile(tx, clock, bot);
      await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation, profile, profile_launched)
        values ('devbox', 'shop', 'original', ${at}, 1, ${profile}, ${launchedOf(picked)})`;
      await ensureChat(tx, clock, bot);
      await add(tx, clock, bot, { author: "human", text: "Please keep my pending request" });
      await tx`insert into lead_follow (cursor) values (0) on conflict do nothing`;
    }
  });
  return { id, run, service };
}

const unavailable = { type: "thread.usage_limited", data: { usageClass: "pool_exhausted", error: { class: "pool_exhausted", message: "HTTP 503 auth_unavailable" } } } as const;
const busy = { type: "thread.failed", data: { error: { class: "overloaded", message: "HTTP 503" } } } as const;

test.each(["leads", "agents"] as const)("%s: a short outage resumes once in place, a success restarts the ten minutes", async role => {
  const { run, service } = await setup(`outage-${role}`, role, neon);
  const events = follower(clock, service);
  const end = (reason: typeof unavailable | typeof busy | { type: "thread.completed" }) => run(async context => {
    const { tx } = context;
    const event = { ...thread, at: new Date(clock.at).toISOString(), type: reason.type, summary: reason.type,
      data: { model: neon, runId: String(clock.at), ...("data" in reason ? reason.data : {}) } };
    await append(tx, clock, event);
    const [row] = await tx`select seq from events order by seq desc limit 1`;
    const logged = { ...event, seq: Number(row!.seq) } as HubEvent;
    if (reason === unavailable) await limitHit(context, thread.machineId, thread.threadId, logged);
    if (role === "leads") await follow(context);
    else await events.apply(tx, logged);
  });
  const model = () => run(async ({ tx }) => role === "leads" ? (await launchProfile(tx, service, bot)).model
    : (await profiles.byName(tx, (await locked(tx, 1))!.profile!))?.model);
  await end(unavailable);
  expect(await model()).toBe(neon);
  const check = () => run(async ({ tx }) => Date.parse((await read(tx)).parked(thread)?.checkAt ?? ""));
  const first = await check();
  expect(first - start).toBeWithin(8_000, 13_000);
  clock.at = first - 1;
  await run(ctx => tick(ctx, undefined));
  expect(await check()).toBe(first);
  clock.at++;
  await Promise.all([run(ctx => tick(ctx, undefined)), run(ctx => tick(ctx, undefined))]);
  await run(async ({ tx }) => {
    if (role === "leads") {
      expect(await tx`select machine_id, thread_id, client_request_id from queued_writes`).toEqual([
        { machine_id: thread.machineId, thread_id: thread.threadId, client_request_id: continueId(thread, at) },
      ]);
    } else {
      const resumed = await tx`select seq, data from events where type = 'usage.resumed'`;
      expect(resumed).toHaveLength(1);
      await events.apply(tx, { ...resumed[0]!.data, seq: Number(resumed[0]!.seq) });
      expect(await locked(tx, 1)).toMatchObject({ state: "queued", attempt: 2, threadRef: thread });
    }
  });
  const startRun = () => run(async ({ tx }) => {
    const started = { ...thread, type: "thread.started", summary: "running", at: new Date(clock.at).toISOString(), data: { runId: String(clock.at) } } as const;
    await append(tx, clock, started);
    if (role === "agents") await events.apply(tx, { ...started, seq: 0 });
  });
  await startRun();
  await end(unavailable);
  const second = await check();
  expect(second - first).toBeGreaterThan(first - start);
  clock.at = second;
  await run(ctx => tick(ctx, undefined));
  await startRun();
  await end({ type: "thread.completed" });
  clock.at = start + 11 * 60_000;
  await startRun();
  await end(busy);
  expect(await model()).toBe(neon);
  await run(async ({ tx }) => {
    if (role === "leads") expect(await tx`select 1 from jobs where kind = ${UNANSWERED_JOB} and due_at between now() + interval '8 seconds' and now() + interval '13 seconds'`).toHaveLength(1);
    else expect(Date.parse((await locked(tx, 1))!.recovery!.nextAt!) - clock.at).toBeWithin(8_000, 13_000);
  });
  clock.at += 5 * 60_000;
  await startRun();
  await end(unavailable);
  expect(await model()).toBe(neon);
  clock.at += 5 * 60_000;
  await startRun();
  await end(busy);
  expect(await model()).toBe(astra);
});

test.each(["leads", "agents"] as const)("%s: a usage limit without a reset still switches immediately", async role => {
  const { run, service } = await setup(`quota-${role}`, role, neon);
  await run(async context => {
    const { tx } = context;
    const event = { ...limited, data: { runId: "run", usageClass: "usage_limit" } };
    await append(tx, clock, event);
    await limitHit(context, thread.machineId, thread.threadId, event);
    if (role === "leads") {
      await follow(context);
      expect((await launchProfile(tx, service, bot)).model).toBe(astra);
    } else {
      await follower(clock, service).apply(tx, event);
      expect((await profiles.byName(tx, (await locked(tx, 1))!.profile!))?.model).toBe(astra);
    }
  });
});

test.each(["leads", "agents"] as const)("%s: waiting for tool approval ends the outage even within a turn", async role => {
  const { run, service } = await setup(`approval-${role}`, role, neon);
  const events = follower(clock, service);
  await run(async context => {
    const { tx } = context;
    const say = async (seconds: number, type: HubEvent["type"], data = {}) => {
      clock.at = start + seconds * 1000;
      const event = { ...thread, at: new Date(clock.at).toISOString(), type, summary: type,
        data: { model: neon, runId: seconds ? "retry" : "run", ...data } };
      await append(tx, clock, event);
      const [row] = await tx`select seq from events order by seq desc limit 1`;
      if (role === "leads") await follow(context);
      else await events.apply(tx, { ...event, seq: Number(row!.seq) });
    };
    await say(0, busy.type, busy.data);
    await say(12, "thread.started");
    await say(15, "thread.waiting", { permission: { requestId: "approval", toolName: "send", summary: "Send the report" } });
    await say(615, "thread.started");
    await say(616, busy.type, busy.data);
    const model = role === "leads" ? (await launchProfile(tx, service, bot)).model : (await profiles.byName(tx, (await locked(tx, 1))!.profile!))?.model;
    expect(model).toBe(neon);
  });
});

function steerFailure(runs: RunInfo[], model: string) {
  const summary: SessionSummary = { sessionId: thread.threadId, projectId: bot.projectId, title: "Ship it", model, effort: "high",
    runtimeMode: "full-access", status: "running", createdAt: at, updatedAt: at };
  settle(summary, runs, at);
  const state = newShellState();
  const { transitions } = applyMachineEvent(state, 1, { type: "session_updated", ...summary },
    { machineId: thread.machineId, now: at, stored: new Map(), baseline: false });
  return transitionEvent(transitions[0]!, state.threads.get(thread.threadId)!, thread.machineId);
}

test.each(["follow-up", "launch", "pool_exhausted", "overloaded"] as const)("five retries keep unanswered instructions once in order: %s", async scenario => {
  const model = scenario === "pool_exhausted" ? astra : neon;
  const { run, service, id } = await setup(`outage-${scenario.replace("_", "-")}`, "agents", model);
  const events = follower(clock, service);
  const sent: { id: string; text: string }[] = [];
  const runs: RunInfo[] = [];
  const steer = scenario === "pool_exhausted" || scenario === "overloaded";
  if (scenario !== "launch") {
    sent.push({ id: "done", text: "Finished instruction" }, { id: "run", text: "Address the review" });
    runs.push({ id: "done", ordinal: 1, status: "completed" }, { id: "run", ordinal: 2, status: "failed" });
  }
  if (steer) {
    sent.push({ id: "steer", text: "Check both roles" });
    runs[1] = { id: "run", ordinal: 2, startedAt: at, status: "interrupted", supersededBy: "steer" };
    runs.push({ id: "steer", ordinal: 3, status: "failed", failure: { class: scenario, message: "HTTP 503" } });
  }
  if (scenario === "pool_exhausted") {
    await run(async ({ tx }) => {
      await tx`insert into claude_accounts (account, data) select 'gemini', data from claude_accounts where account = 'openai'`;
      await setSwitch(tx, clock, neon, true);
      await setPick(tx, clock, bot, "leads", { model: neon, reasoning: "high" });
    });
    // Codex confirms withdrawal before turn/start answers. The message remains stored.
    sent.push({ id: "withdrawn", text: "Remove the client" });
    runs.push({ id: "withdrawn", ordinal: 4, status: "interrupted", end: "requested" });
  }
  const launches: string[] = [];
  const queue = tasks(service.db, clock, {
    connected: async () => true, handoff: ready,
    resume: { run: resumeRun, send: (team, task) => resumeTask(service, team, task) },
    launch: async (_team, task, text) => {
      if (!task.threadRef) return run(async ({ tx }) => {
        const [held] = await tx`select pending_message as pending, resumed from tasks where n = 1`;
        const { told } = await launchMessages(tx, task, thread.machineId, held!);
        const { runId } = launchIds(thread.machineId, requestId(task, ["1"]));
        sent.push({ id: runId, text: `${task.prompt}\n\n${told.carried}` });
        runs.push({ id: runId, ordinal: 1, status: "failed" });
        return { threadId: thread.threadId, initial: told };
      });
      launches.push(text!);
      return { threadId: "replacement" };
    },
  }, { follower: events });
  if (scenario === "launch") {
    await run(async ({ tx }) => {
      const { threadRef, ...task } = (await locked(tx, 1))!;
      await write(tx, { ...task, state: "queued" });
      await tx`update tasks set pending_message = null where n = 1`;
      await message(tx, clock, bot, "T1", "Keep the tests", "steer");
    });
    expect(await queue.start(id, "T1")).toMatchObject({ state: "running", threadRef: thread });
    expect(sent[0]!.text).toContain("Keep the tests");
  }
  const calls = spyOn(executors(service), "callPatient").mockImplementation(async (_team, _machine, _op, call) => {
    if (call.op !== "send") throw new Error(call.op);
    sent.push({ id: call.runId, text: call.text });
    runs.push({ id: call.runId, ordinal: runs.length + 1, status: "failed" });
    return { kind: "sent", runId: call.runId, queued: false };
  });
  try {
    for (let attempt = 1; attempt <= 6; attempt++) {
      await run(async context => {
        const { tx } = context;
        const event = attempt === 1 && steer ? steerFailure(runs, model) : {
          ...thread, ...unavailable, at: new Date(clock.at).toISOString(), summary: "out",
          data: { ...unavailable.data, model, runId: sent.at(-1)!.id },
        };
        await append(tx, clock, event);
        const [row] = await tx`select seq from events order by seq desc limit 1`;
        const logged = { ...event, seq: Number(row!.seq) };
        if (event.type === "thread.usage_limited") await limitHit(context, thread.machineId, thread.threadId, logged);
        await events.apply(tx, logged);
        if (event.type === "thread.failed") {
          clock.at = Date.parse((await locked(tx, 1))!.recovery!.nextAt!);
          return;
        }
        if (attempt === 6) {
          expect(await locked(tx, 1)).toMatchObject({ attempt: 7, recovery: { mode: "fresh" } });
          return;
        }
        if (attempt === 3) await tx`update tasks set pending_message = 'Also update the docs'`;
        const due = (await read(tx)).parked(thread)!.checkAt!;
        clock.at = Date.parse(due);
        await tick(context, due);
        const [resumed] = await tx`select seq, data from events where type = 'usage.resumed' order by seq desc limit 1`;
        await events.apply(tx, { ...resumed!.data, seq: Number(resumed!.seq) });
      });
      if (attempt < 6) expect(await queue.start(id, "T1")).toMatchObject({ state: "running", threadRef: thread });
    }
  } finally {
    calls.mockRestore();
  }
  if (scenario === "follow-up") {
    const lost = ExecutorError.notConnected(thread.machineId);
    await expect(handoff(id, 7, sent, lost)).rejects.toThrow(lost.message);
    expect(await queue.start(id, "T1")).toMatchObject({ state: "queued", threadRef: thread });
    expect(launches).toHaveLength(0);
  }
  await handoff(id, 7, sent, runs, 2);
  expect(await queue.start(id, "T1")).toMatchObject({ threadRef: { threadId: "replacement" } });
  expect(launches).toHaveLength(1);
  const instructions: string[] = launches[0]!.match(/Address the review|Check both roles|Keep the tests|Also update the docs/g) ?? [];
  expect(instructions).toEqual([
    ...(scenario === "launch" ? [] : ["Address the review"]), ...(steer ? ["Check both roles"] : []), "Keep the tests", "Also update the docs",
  ]);
  expect(launches[0]).not.toContain("Remove the client");
  expect(launches[0]).not.toContain("Finished instruction");
  expect(launches[0]).not.toContain("the usage limit has reset");
});

async function handoff(id: string, attempt: number, input: string | { id: string; text: string }[] | Error, runs: RunInfo[] | Error = [], attempts = 1) {
  const service = app.service;
  const executor = executors(service);
  const calls = spyOn(executor, "call").mockRejectedValue(new Error("unavailable"));
  const actions = spyOn(executor.views, "actions").mockResolvedValue([]);
  const history = spyOn(executor.views, "runs");
  if (runs instanceof Error) history.mockRejectedValue(runs);
  else history.mockResolvedValue(runs);
  const messages = spyOn(executor.views, "messages");
  if (input instanceof Error) messages.mockRejectedValue(input);
  else {
    const inputs = typeof input === "string" ? [{ id: "run", text: input }] : input;
    messages.mockResolvedValue(inputs.map(item => ({ ...item, role: "user", createdAt: at })));
  }
  try {
    const job = handoffJob({ actionTexts: async () => [], origin: async () => null, branchPr: async () => undefined, enqueue: async () => undefined });
    await job.outside({ service, team: id, clock }, { kind: HANDOFF, jobId: "1", attempts, data: { task: "T1", attempt } });
  } finally {
    history.mockRestore();
    messages.mockRestore();
    actions.mockRestore();
    calls.mockRestore();
  }
}

test.each(["missing", "exhausted"])("unreadable instructions leave a warning and no history: %s", async reason => {
  const { run, service, id } = await setup(`unreadable-${reason}`, "agents", neon);
  await run(async ({ tx }) => {
    await append(tx, clock, limited);
    await follower(clock, service).apply(tx, limited);
  });
  const missing = reason === "missing";
  const error = missing ? ExecutorError.threadNotFound(thread.machineId, thread.threadId) : ExecutorError.notConnected(thread.machineId);
  await handoff(id, 2, "Finished instruction", error, missing ? 1 : 3);
  await run(async ({ tx }) => {
    const kept = (await ready(tx, (await locked(tx, 1))!))!;
    expect(kept.text).not.toContain("Finished instruction");
    expect(kept.text).toContain("check the brief, the pull request and its comments");
    expect(kept.text).toContain("ask the lead");
    expect(kept.hasBrief).toBe(false);
  });
});

test("three switches before a completed turn keep one brief and all corrections", async () => {
  const { run, service, id } = await setup("three-switches", "agents", neon);
  const events = follower(clock, service);
  let prompt = "Ship it\n\nAddress the review";
  const queue = tasks(service.db, clock, {
    connected: async () => true, handoff: ready, resume: { run: () => "unused", send: async () => {} },
    launch: async (_team, task, text, _steer, _holder, _machine, hasBrief) => {
      prompt = hasBrief ? text! : `${task.prompt}\n\n${text}`;
      return { threadId: `replacement-${task.attempt}` };
    },
  }, { follower: events });
  await run(async ({ tx }) => {
    await tx`insert into claude_accounts (account, data) select 'gemini', data from claude_accounts where account = 'openai'`;
  });
  for (let attempt = 1; attempt <= 3; attempt++) {
    const runId = await run(async ({ tx }) => {
      const task = (await locked(tx, 1))!;
      const { runId } = launchIds(thread.machineId, requestId(task, [String(attempt)]));
      const event = { ...limited, ...task.threadRef, data: { runId, usageClass: "usage_limit" } };
      await append(tx, clock, event);
      const [row] = await tx`select seq from events order by seq desc limit 1`;
      await events.apply(tx, { ...event, seq: Number(row!.seq) });
      await message(tx, clock, bot, "T1", `Correction ${attempt}`, "steer");
      return runId;
    });
    await handoff(id, attempt + 1, [{ id: runId, text: prompt }], [{ id: runId, ordinal: 1, status: "failed" }]);
    expect(await queue.start(id, "T1")).toMatchObject({ threadRef: { threadId: `replacement-${attempt + 1}` } });
  }
  expect(prompt.match(/Ship it|Address the review|Keep the tests|Correction [123]/g)).toEqual([
    "Ship it", "Address the review", "Keep the tests", "Correction 1", "Correction 2", "Correction 3",
  ]);
});

test.each([{ recovered: false }, { recovered: true }])("another failed launch keeps instructions and only retries a recovered login: recovered=$recovered", async ({ recovered }) => {
  const { run, service, id } = await setup(`retry-${recovered}`, "agents");
  const events = follower(clock, service);
  await run(async (context) => {
    const { tx } = context;
    await tx`insert into claude_accounts (account, data) select 'hub', data from claude_accounts where account = 'openai'`;
    await tx`insert into thread_accounts (machine_id, thread_id, account) values ('devbox','original','hub'), ('devbox','other','hub'), ('devbox','replacement','openai:hub')`;
    await append(tx, clock, credit);
    await limitHit(context, thread.machineId, thread.threadId, credit);
    await events.apply(tx, credit);
  });
  await handoff(id, 2, "Address the review");
  let first = "";
  const queue = tasks(service.db, clock, {
    connected: async () => true, handoff: ready, resume: { run: () => "unused", send: async () => {} },
    launch: async (_team, task, text) => { first = `${task.prompt}\n\n${text}`; return { threadId: "replacement" }; },
  }, { follower: events });
  const task = (await queue.start(id, "T1"))!;
  expect(task.threadRef?.threadId).toBe("replacement");
  const runId = launchIds(thread.machineId, requestId(task, ["2"])).runId;
  await run(async (context) => {
    const { tx } = context;
    await setPick(tx, clock, bot, "leads", { model: opus, reasoning: "high" });
    await tx`insert into claude_accounts (account, data) select 'gemini', data from claude_accounts where account = 'openai'`;
    await setSwitch(tx, clock, "gemini-4-neon", true);
    if (recovered) {
      clock.at++;
      for (const type of ["thread.started", "thread.completed"]) {
        const event = { ...thread, threadId: "other", type, at: new Date(clock.at).toISOString(), summary: type, data: { runId: "other-run" } };
        await append(tx, clock, event);
        // As the bots' follower does with every turn that completes: the account's stop is over.
        if (type === "thread.completed") await answered(tx, { ...event, seq: 0 });
      }
    }
    const failed = { ...credit, threadId: "replacement", data: { ...credit.data, runId } };
    await append(tx, clock, failed);
    await limitHit(context, thread.machineId, failed.threadId, failed);
    expect((await read(tx)).outOfCapacity("devbox@hub", opus, clock.at)).toBe(!recovered);
    await events.apply(tx, failed);
    const next = (await locked(tx, 1))!;
    expect(next.attempt).toBe(3);
    expect(companyOf((await profiles.byName(tx, next.profile!))!.model)).toBe(recovered ? "claude" : "google");
  });
  const lost = ExecutorError.notConnected(thread.machineId);
  await expect(handoff(id, 3, lost, lost)).rejects.toThrow(lost.message);
  expect(await queue.start(id, "T1")).toMatchObject({ state: "queued", threadRef: { threadId: "replacement" } });
  await handoff(id, 3, [{ id: runId, text: first }], [{ id: runId, status: "failed", ordinal: 1 }], 2);
  await run(async ({ tx }) => {
    const text = (await ready(tx, (await locked(tx, 1))!))!.text;
    expect(text.match(/Address the review/g)).toHaveLength(1);
    expect(text.match(/Keep the tests/g)).toHaveLength(1);
  });
});

test.each(["leads", "agents"] as const)("%s: retrying on a spare sign-in does not also hand the request to another model", async (role) => {
  const { run, service } = await setup(`spare-${role}`, role);
  await run(async (context) => {
    const { tx } = context;
    const account = "p_aaaaaaaa";
    const spare = `${account}.${"b".repeat(32)}`;
    const plan = { connectedAt: at, sealedOn: [{ machineId: thread.machineId }] };
    await tx`insert into people (person_id, name, role, created_ms) values (${account}, 'Ada', 'owner', 0)`;
    await tx`insert into claude_accounts (account, data) values (${account}, ${plan}::jsonb), (${spare}, ${plan}::jsonb)`;
    await tx`insert into thread_accounts (machine_id, thread_id, account) values ('devbox', 'original', ${account})`;
    await tx`update machine_links set capabilities = capabilities || ${[CAP_ACCOUNT_SLOTS, CAP_TURN_ACCOUNT]}::jsonb`;
    await append(tx, clock, limited);
    await limitHit(context, thread.machineId, thread.threadId, limited);
    const clientRequestId = continueId(thread, limited.at);
    expect(await tx`select 1 from queued_writes where client_request_id = ${clientRequestId}`).toHaveLength(role === "leads" ? 1 : 0);
    if (role === "leads") {
      await follow(context);
      expect((await launchProfile(tx, service, bot)).model).toBe(opus);
    } else {
      const events = await tx`select seq, data from events where type in ('thread.usage_limited', 'usage.resumed') order by seq`;
      const taskEvents = follower(clock, service);
      for (const event of events) await taskEvents.apply(tx, { ...event.data, seq: Number(event.seq) });
      expect(await locked(tx, 1)).toMatchObject({ state: "queued", attempt: 2, threadRef: thread, parked: { since: limited.at } });
    }
  });
});

test.each(["leads", "agents"] as const)("%s: a capacity outage never changes provider into or out of Grok Build", async (role) => {
  const { run } = await setup(`grok-${role}`, role);
  await run(async ({ tx }) => {
    await tx`insert into claude_accounts (account, data) select 'xai', data from claude_accounts where account = 'openai'`;
    const grok = "grok-4.7";
    await setSwitch(tx, clock, grok, true);
    const spare = async (model: string) => replacement(tx, clock, limited, bot, role, { model, effort: "high" }, "original", null, undefined,
      async (choice) => choice.model === (model === grok ? astra : grok));
    expect(await spare(grok)).toBeUndefined();
    expect(await spare(astra)).toBeUndefined();
  });
});

test.each(["leads", "agents"] as const)("%s: a capacity switch leaves alone a provider whose own key is stopped", async (role) => {
  const { run, service } = await setup(`stopped-${role}`, role);
  await run(async (context) => {
    const { tx } = context;
    await tx`update claude_accounts set data = data || ${{ stop: { why: "key", provider: "openai", line: "OpenAI key was refused", at, looks: 0 } }}::jsonb where account = 'openai'`;
    await append(tx, clock, credit);
    if (role === "leads") {
      await follow(context);
      expect((await launchProfile(tx, service, bot)).model).toBe(opus);
      const [lead] = await tx`select switch_due from leads`;
      expect(Number(lead!.switch_due)).toBe(0);
    } else {
      await follower(clock, service).apply(tx, credit);
      expect((await locked(tx, 1))!.recovery?.signature).not.toBe("Capacity");
    }
  });
});

test("a pinned writer hands off immediately at the same effort; neither the reset nor a second outage revives the old thread", async () => {
  const { run, service, id } = await setup("writer", "agents");
  const sent: string[] = [];
  continues(service).send = async (_tx, _id, target) => { sent.push(target.threadId); };
  const events = follower(clock, service);
  await run(async (context) => {
    const { tx } = context;
    await append(tx, clock, limited);
    await limitHit(context, thread.machineId, thread.threadId, limited);
    expect((await read(tx)).parked(thread)).toBeDefined();
    await events.apply(tx, limited);
    const queued = await locked(tx, 1);
    expect(queued).toMatchObject({ state: "queued", attempt: 2, recovery: { mode: "fresh", nextAt: at, count: 0 }, threadRef: thread });
    expect(queued?.parked).toBeUndefined();
    expect(await profiles.byName(tx, queued!.profile!)).toMatchObject({ model: astra, effort: "high" });
    expect((await runsOn(tx, bot, "agents")).model).toBe(opus);
    expect(await ready(tx, queued!)).toBeUndefined();
    expect(await tx`select 1 from jobs where kind = 'tasks.handoff'`).toHaveLength(1);
  });
  await handoff(id, 2, "Finish the rollout");
  const launches: string[] = [];
  const queue = tasks(service.db, clock, {
    connected: async () => true, handoff: ready, resume: { run: () => "unused", send: async () => { throw new Error("must launch fresh"); } },
    launch: async (_team, task, handoff) => {
      launches.push(handoff!);
      expect(task.threadRef?.threadId).toBe(launches.length === 1 ? "original" : "replacement");
      return { threadId: launches.length === 1 ? "replacement" : "restored" };
    },
  }, { follower: events });
  expect(await queue.start(id, "T1")).toMatchObject({ state: "running", previousThreads: [thread], branch: "feature" });
  expect(launches[0]).toContain("ran out of capacity");
  expect(launches[0]).toContain("Finish the rollout");
  expect(launches[0]).toContain("Keep the tests");
  await run(async (context) => {
    expect(await context.tx`select 1 from events where type = 'chat.activity' and data::text like '%ran out of capacity%'`).toHaveLength(1);
    await events.apply(context.tx, { ...limited, threadId: "replacement" });
    expect(await locked(context.tx, 1)).toMatchObject({ state: "idle", attempt: 2 });
    clock.at = reset;
    await tick(context, limited.data.resumeAt);
    expect(sent).toEqual([]);
    const current = (await locked(context.tx, 1))!;
    expect((await profiles.byName(context.tx, current.profile!))?.model).toBe(astra);
    const { parked: _parked, ...rest } = current;
    await write(context.tx, { ...rest, state: "queued", attempt: 3, recovery: switched(current.recovery, reset, "fresh start") });
    await context.tx`update tasks set handoff = '{"attempt":3,"text":"Continue","doing":"testing"}'`;
  });
  const restored = await queue.start(id, "T1");
  expect(restored).toMatchObject({ state: "running", threadRef: { threadId: "restored" } });
  await run(async ({ tx }) => expect((await profiles.byName(tx, restored!.profile!))?.model).toBe(opus));
});

test("a replacement refused after reset but before retirement lets the lead resume once", async () => {
  const { run, service, id } = await setup("refused-reset", "leads");
  const due = start + 10_000;
  const event = { ...limited, data: { ...limited.data, resumeAt: new Date(due).toISOString() } };
  const sent: string[] = [];
  continues(service).send = async (_tx, _id, target) => { sent.push(target.threadId); };
  await run(async (context) => {
    await append(context.tx, clock, event);
    await limitHit(context, thread.machineId, thread.threadId, event);
    await follow(context);
    expect((await launchProfile(context.tx, service, bot)).model).toBe(astra);
  });
  await run(async (context) => {
    clock.at = due;
    await tick(context, event.data.resumeAt);
    expect(sent).toEqual([]);
  });
  const gate = spyOn(ports(service).sources, "usageGate").mockResolvedValue("refused");
  try {
    expect(await switchIfDue(service, id, bot)).toBeUndefined();
  } finally {
    gate.mockRestore();
  }
  await run(async (context) => {
    clock.at = due;
    await tick(context, event.data.resumeAt);
    expect(sent).toEqual([thread.threadId]);
    expect((await launchProfile(context.tx, service, bot)).model).toBe(opus);
    expect(await context.tx`select 1 from jobs where kind = ${TICK} and data = '{}'::jsonb`).toHaveLength(1);
    await tick(context, undefined);
    expect(sent).toEqual([thread.threadId]);
  });
});

const pool = { ...limited, data: { ...limited.data, usageClass: "pool_exhausted" } };
test.each([
  { reason: "credit", event: credit },
  { reason: "pool", event: pool },
  { reason: "model", event: { ...pool, data: { ...pool.data, model: opus } } },
])("a lead keeps its unanswered input, resumes once and leaves the pin intact: $reason", async ({ reason, event }) => {
  const { run, service, id } = await setup(reason, "leads");
  const launches: string[] = [];
  const sends: string[] = [];
  const resumes: string[] = [];
  continues(service).send = async (_tx, _id, target) => { resumes.push(target.threadId); };
  ports(service).starts = { ...STARTS, retire: async () => [], launch: async (_service, _team, _machine, input) => {
    expect(input.switchProfile).toMatchObject({ model: astra, effort: "high" });
    launches.push(input.prompt);
    return "new-lead";
  } };
  ports(service).turns = { ...ports(service).turns, send: async (_run, target) => { sends.push(target.threadId); return { queued: false }; } };
  await run(async (context) => {
    await append(context.tx, clock, event);
    if (event.type === limited.type) await limitHit(context, thread.machineId, thread.threadId, event);
    await follow(context);
    if (reason === "model") {
      clock.at = reset;
      await tick(context, limited.data.resumeAt);
      expect((await read(context.tx)).parked(thread)).toBeDefined();
    }
  });
  expect((await switchIfDue(service, id, bot))?.threadId).toBe("new-lead");
  expect(await switchIfDue(service, id, bot)).toBeUndefined();
  expect(launches).toHaveLength(1);
  expect(launches[0]).toContain("Unanswered messages");
  expect(launches[0]).toContain("Please keep my pending request");
  expect(sends).toEqual(["new-lead"]);
  await run(async (context) => {
    const { tx } = context;
    expect((await runsOn(tx, bot, "leads")).model).toBe(opus);
    expect((await launchProfile(tx, service, bot)).model).toBe(astra);
    if (reason === "pool") expect((await launchProfile(tx, service, bot, undefined, true)).model).toBe(astra);
    clock.at = reset;
    await tick(context, undefined);
    expect((await read(tx)).parked(thread)).toBeUndefined();
    expect(resumes).toEqual([]);
    expect((await launchProfile(tx, service, bot)).model).toBe(astra);
    expect((await launchProfile(tx, service, bot, undefined, true)).model).toBe(opus);
    expect(await tx`select 1 from events where type = 'chat.activity' and data::text like '%ran out of capacity%'`).toHaveLength(1);
  });
});

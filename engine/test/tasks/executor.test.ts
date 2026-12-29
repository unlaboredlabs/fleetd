// A machine's sessions on two instances: the instance holding the machine's socket subscribes to its stream and
// writes what it says, the other reads the rows, calls the machine's sessions and reads a followed session through
// the holder; a team's machine is never another team's.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { answer, onLeadCall } from "../../src/leads/calls.ts";
import { askLead } from "../../src/tasks/calls/ask.ts";
import { CAP_CODEX } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { SessionSummary } from "fleetd/shared/sessions";
import { bindRun, wakeOrigin } from "../../src/leads/requester.ts";
import type { Trigger } from "../../src/leads/lead_wakes.ts";
import { workstreamGet } from "../../src/orders/workstreams.ts";
import { chatRequestId, send as queueSend } from "../../src/tasks/queue/index.ts";
import { sendRunId } from "../../src/tasks/executor/run_id.ts";
import type { Instance } from "../../src/instance.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { AREAS, database, instance, jobsUntil, noExtraBot, project as order, stopTeamsCluster, type TestDb, whole } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { AT, completed, LATER, online, project, running, session, snapshot } from "./machine.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  clock.at = NOW;
  db = await database();
  one = await instance(db, "one", { clock, areas: AREAS.map((area) => area.name !== "leads" ? area : {
    ...area, node: { ...area.node, lead_call: async (from, frame, service) => {
      if (frame.id === "delayed") {
        received.resolve();
        await release.promise;
      }
      await onLeadCall(from, frame, service);
    } },
  }) });
  two = await instance(db, "two", { clock });
});
afterAll(() => stopTeamsCluster(teams, db, one, two));

async function a(name: string): Promise<TestTeam> {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  return t;
}

const ref = (threadId: string) => ({ machineId: "devbox", threadId });

const read = <T>(via: Instance, t: TestTeam, work: Parameters<typeof via.service.db.transaction<T>>[1]) => whole(via.service.db, t.id, work);
const caughtUp = (t: TestTeam, via = two) => until(async () => (await read(via, t, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");
const cursor = (t: TestTeam, seq: number) => until(async () => (await read(two, t, (tx) => store.cursorGet(tx, "devbox"))) === seq, `the cursor at ${seq}`);

const bot = { machineId: "devbox", projectId: "p1" };

// A bot deleted while its lead's start still ran must not come back when a session's next event touches
// it, written again from what the machine's holder still has of it.
test("a session's event never brings back a bot that is being deleted or is gone; only the node's word on its bots makes one", async () => {
  const t = await a("deleted");
  await noExtraBot(db, t.id);
  const m = await online(t, 0, snapshot(5, [session("s1")]));
  await caughtUp(t);
  const bots = async () => (await db.admin<{ project_id: string }[]>`select project_id from projects where team_id = ${t.id}`).map((r) => r.project_id);
  expect(await bots()).toEqual(["p1"]);
  // The person deletes it: the delete is asked for, and its row goes before the node has said anything.
  await db.admin`insert into project_erases (team_id, machine_id, project_id, asked_ms) values (${t.id}, 'devbox', 'p1', ${NOW})`;
  await db.admin`delete from projects where team_id = ${t.id} and project_id = 'p1'`;
  m.say(6, { type: "session_updated", ...running("s1", "r1") });
  await cursor(t, 6);
  expect(await bots()).toEqual([]);
  // The erase is done: a late event of the same session still brings nothing back.
  await db.admin`delete from project_erases where team_id = ${t.id}`;
  m.say(7, { type: "session_updated", ...completed("s1", "r1") });
  await cursor(t, 7);
  expect(await bots()).toEqual([]);
  // A bot the node says it has is a bot again.
  m.say(8, { type: "project_upserted", ...project });
  await cursor(t, 8);
  expect(await bots()).toEqual(["p1"]);
  m.node.close();
});

test("a computer removed and joined again brings back no second copy of a bot that moved when it was removed", async () => {
  const t = await a("joined-again");
  await noExtraBot(db, t.id);
  await order(db, t.id, RUNNER_ID, "p1");
  const own = { ...project, projectId: "p2", title: "Another" };
  const m = await online(t, 0, snapshot(5, [session("s1")], [project, own]));
  await caughtUp(t);
  const bots = async () => (await db.admin<{ bot: string }[]>`select machine_id || '/' || project_id as bot from projects where team_id = ${t.id} order by 1`).map((r) => r.bot);
  expect(await bots()).toEqual(["devbox/p2", `${RUNNER_ID}/p1`]);
  m.say(6, { type: "project_upserted", ...project });
  await cursor(t, 6);
  expect(await bots()).toEqual(["devbox/p2", `${RUNNER_ID}/p1`]);
  m.node.close();
});


const original = { ...running("lead", "original"), model: "gpt-6.3-astra", turnInputsComplete: true as const, turnRunIds: ["original"] };

for (const scenario of ["with notices", "different people"]) test(`uncited brief after two joined messages and a progress update: ${scenario}`, async () => {
  const team = await a(`joined-brief-${scenario.replaceAll(" ", "-")}`);
  const alex = { personId: "p_alex", name: "Alex" };
  const second = scenario === "different people" ? { personId: "p_lou", name: "Lou" } : alex;
  const turnRunIds = scenario === "with notices" ? ["first", "notice", "agent", "original"] : ["first", "original"];
  const summary = { ...original, turnRunIds };
  await read(one, team, async tx => {
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('devbox','p1','lead','',1)`;
    await tx`insert into people (person_id, name, role, created_ms) values ('p_alex','Alex','admin',1), ('p_lou','Lou','member',2)`;
    await tx`insert into chat_messages (n, machine_id, project_id, seq, created_ms, held, data) values
      (1,'devbox','p1',1,1,0,${{ messageId: "m1", author: "human", person: alex, projectRef: bot, createdAt: AT, text: "Start the docs" }}::jsonb),
      (2,'devbox','p1',2,2,0,${{ messageId: "m2", author: "human", person: second, projectRef: bot, createdAt: AT, text: "Include setup" }}::jsonb)`;
    await bindRun(tx, bot, ref("lead"), "first", { kind: "chat", messageIds: ["m1"] });
    await bindRun(tx, bot, ref("lead"), "original", { kind: "chat", messageIds: ["m2"] });
    if (scenario === "with notices") {
      await tx`insert into chat_messages (n, machine_id, project_id, seq, created_ms, held, data) values
        (3,'devbox','p1',3,3,0,${{ messageId: "m3", author: "agent", projectRef: bot, createdAt: AT, text: "Build finished" }}::jsonb)`;
      await bindRun(tx, bot, ref("lead"), "agent", { kind: "chat", messageIds: ["m3"] });
      await bindRun(tx, bot, ref("lead"), "notice", { kind: "background" });
    }
  });
  const machine = await online(team, 0, snapshot(1, [summary]));
  try {
    await caughtUp(team);
    const holder = executors(one.service);
    const call = { op: "brief_create" as const, text: "Docs", brief: { goal: "Write docs", why: "Help readers", pointers: [], constraints: [], doneWhen: ["Written"] } };
    holder.machineEvent(team.id, bot.machineId, { seq: 2, at: LATER, event: { type: "session_updated", ...summary, updatedAt: LATER } });
    const runs = await holder.runsAtCall(team.id, ref("lead"), 1, call.op);
    const frame = { cwd: project.workspaceRoot, threadId: "lead" };
    const reply = await answer(two.service, team.id, bot.machineId, { ...frame, id: "brief", call }, { link: 1, runs });
    if (scenario === "different people") {
      expect(reply).toMatchObject({ error: { message: expect.stringContaining("say whose ask") } });
      expect(await read(two, team, tx => workstreamGet(tx, "W1"))).toBeUndefined();
    } else {
      expect(reply).toMatchObject({ result: { workstreamId: "W1" } });
      expect((await read(two, team, tx => workstreamGet(tx, "W1")))?.startedBy).toEqual(alex);
      const spawn = { op: "task_spawn" as const, workstreamId: "W1", title: "Read docs", kind: "read" as const, prompt: "Check the docs" };
      expect(await answer(two.service, team.id, bot.machineId, { ...frame, id: "spawn", call: spawn })).toHaveProperty("result");
    }
  } finally {
    machine.node.close();
  }
});

test("a spawn crosses a pending update as its stored turn's; one named for a turn that has changed passes when made again", async () => {
  const team = await a("spawn-update");
  const alex = { personId: "p_alex", name: "Alex" };
  const lou = { personId: "p_lou", name: "Lou" };
  await read(one, team, async tx => {
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('devbox','p1','lead','',1)`;
    await tx`insert into people (person_id, name, role, created_ms) values ('p_alex','Alex','admin',1), ('p_lou','Lou','member',2)`;
    await tx`insert into chat_messages (n, machine_id, project_id, seq, created_ms, held, data) values
      (1,'devbox','p1',1,1,0,${{ messageId: "m1", author: "human", person: alex, projectRef: bot, createdAt: AT, text: "Start the docs" }}::jsonb),
      (2,'devbox','p1',2,2,0,${{ messageId: "m2", author: "human", person: alex, projectRef: bot, createdAt: AT, text: "Include setup" }}::jsonb),
      (3,'devbox','p1',3,3,0,${{ messageId: "m3", author: "human", person: lou, projectRef: bot, createdAt: AT, text: "Add my page" }}::jsonb)`;
    await bindRun(tx, bot, ref("lead"), "original", { kind: "chat", messageIds: ["m1"] });
    await bindRun(tx, bot, ref("lead"), "joined", { kind: "chat", messageIds: ["m2"] });
    await bindRun(tx, bot, ref("lead"), "theirs", { kind: "chat", messageIds: ["m3"] });
  });
  const machine = await online(team, 0, snapshot(1, [original]));
  try {
    await caughtUp(team);
    const holder = executors(one.service);
    const named = () => holder.runsAtCall(team.id, ref("lead"), 1, "task_spawn");
    const make = (call: Parameters<typeof answer>[3]["call"], runs: Awaited<ReturnType<typeof named>>) =>
      answer(two.service, team.id, bot.machineId, { cwd: project.workspaceRoot, threadId: "lead", id: crypto.randomUUID(), call }, { link: 1, runs });
    const spawn = (title: string) => ({ op: "task_spawn" as const, workstreamId: "W1", title, kind: "read" as const, prompt: "Check the docs" });
    let seq = 1;
    let turn: SessionSummary = original;
    // An update of the lead's own session: its turn as it is, or a changed one. `stored` waits until it is written.
    const update = (changed?: SessionSummary) => {
      turn = { ...(changed ?? turn), updatedAt: new Date(Date.parse(LATER) + ++seq).toISOString() };
      holder.machineEvent(team.id, "devbox", { seq, at: LATER, event: { type: "session_updated", ...turn } });
    };
    const stored = () => cursor(team, seq);
    const brief = { goal: "Write docs", why: "Help readers", pointers: [], constraints: [], doneWhen: ["Written"] };
    expect(await make({ op: "brief_create", text: "Docs", brief }, await named())).toMatchObject({ result: { workstreamId: "W1" } });
    expect((await read(two, team, tx => workstreamGet(tx, "W1")))?.startedBy).toEqual(alex);

    // The starter's turn, an update of it still to be stored: the link vouches for nothing, the stored turn decides.
    update();
    expect(await named()).toEqual([]);
    expect(await make(spawn("Starter's, update pending"), [])).toHaveProperty("result");
    await stored();

    // The starter's second message joins while a call named for the turn before it waits.
    const before = await named();
    expect(before).toEqual(["original"]);
    update({ ...turn, turnRunIds: ["original", "joined"] });
    await stored();
    expect(await make(spawn("Named before the join"), before)).toMatchObject({ error: { code: "failed", message: expect.stringContaining("turn changed while this call waited") } });
    expect(await named()).toEqual(["original", "joined"]);
    expect(await make(spawn("Named before the join"), await named())).toHaveProperty("result");
    update();
    expect(await named()).toEqual([]);
    expect(await make(spawn("Joined, update pending"), [])).toHaveProperty("result");
    await stored();

    // Another person's turn: refused as theirs, vouched for or not.
    update({ ...original, ...running("lead", "theirs"), turnRunIds: ["theirs"] });
    await stored();
    expect(await named()).toEqual(["theirs"]);
    expect(await make(spawn("Theirs"), await named())).toMatchObject({ error: { code: "forbidden" } });
    update();
    expect(await named()).toEqual([]);
    expect(await make(spawn("Theirs, update pending"), [])).toMatchObject({ error: { code: "forbidden" } });
    expect(await read(two, team, tx => tx`select data ->> 'title' as title from tasks order by n`)).toEqual(
      ["Starter's, update pending", "Named before the join", "Joined, update pending"].map(title => ({ title })));
  } finally {
    machine.node.close();
  }
});

test("a spawn on a link that is still replaying is told to be made again, and is then its stored turn's", async () => {
  const team = await a("spawn-relink");
  const alex = { personId: "p_alex", name: "Alex" };
  await read(one, team, async tx => {
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('devbox','p1','lead','',1)`;
    await tx`insert into people (person_id, name, role, created_ms) values ('p_alex','Alex','admin',1), ('p_lou','Lou','member',2)`;
    await tx`insert into chat_messages (n, machine_id, project_id, seq, created_ms, held, data) values
      (1,'devbox','p1',1,1,0,${{ messageId: "m1", author: "human", person: alex, projectRef: bot, createdAt: AT, text: "Start the docs" }}::jsonb),
      (2,'devbox','p1',2,2,0,${{ messageId: "m2", author: "human", person: { personId: "p_lou", name: "Lou" }, projectRef: bot, createdAt: AT, text: "Add my page" }}::jsonb)`;
    await bindRun(tx, bot, ref("lead"), "original", { kind: "chat", messageIds: ["m1"] });
    await bindRun(tx, bot, ref("lead"), "theirs", { kind: "chat", messageIds: ["m2"] });
  });
  let machine = await online(team, 0, snapshot(1, [original]));
  try {
    await caughtUp(team);
    const holder = executors(one.service);
    const linkId = async () => Number((await team.link("devbox"))?.link_id);
    const make = async (call: Parameters<typeof answer>[3]["call"]) => {
      const link = await linkId();
      return answer(two.service, team.id, bot.machineId, { cwd: project.workspaceRoot, threadId: "lead", id: crypto.randomUUID(), call }, { link, runs: await holder.runsAtCall(team.id, ref("lead"), link, "task_spawn") });
    };
    const spawn = (title: string) => ({ op: "task_spawn" as const, workstreamId: "W1", title, kind: "read" as const, prompt: "Check the docs" });
    const brief = { goal: "Write docs", why: "Help readers", pointers: [], constraints: [], doneWhen: ["Written"] };
    expect(await make({ op: "brief_create", text: "Docs", brief })).toMatchObject({ result: { workstreamId: "W1" } });
    let seq = 1;
    // The link drops and comes again: its replay says `turn`, and ends when `end` is called.
    const relink = async (turn: SessionSummary) => {
      const { key } = machine.node;
      machine.node.close();
      await until(async () => (await team.link("devbox"))?.connection_id === null, "the link gone");
      const from = seq++;
      const ended = Promise.withResolvers<void>();
      machine = await online(team, 0, (call, m) => {
        if (call.op !== "subscribe") return undefined;
        m.say(from, { type: "session_updated", ...turn });
        m.say(seq, { type: "session_updated", ...turn, updatedAt: new Date(Date.parse(LATER) + seq).toISOString() });
        void ended.promise.then(() => m.say(seq, { type: "caught_up" }));
        return { kind: "done" };
      }, { key });
      await until(() => holder.liveHere(team.id, "devbox"), "the replay under way");
      await cursor(team, seq);
      expect((await read(two, team, tx => store.liveSince(tx, "devbox")))?.caughtUp).toBeFalsy();
      return async () => {
        ended.resolve();
        await caughtUp(team);
      };
    };
    const again = { error: { code: "failed", message: expect.stringContaining("can't be read right now"), fix: expect.stringContaining("Make the call again") } };

    // The starter's turn across the blip: made again once the replay has ended, the same call passes.
    let end = await relink(original);
    expect(await make(spawn("Starter's"))).toMatchObject(again);
    await end();
    expect(await make(spawn("Starter's"))).toHaveProperty("result");

    // Another person's turn across the blip: never let through, and theirs once it can be read.
    const theirs = { ...original, ...running("lead", "theirs"), turnRunIds: ["theirs"] };
    machine.say(++seq, { type: "session_updated", ...theirs });
    await cursor(team, seq);
    end = await relink(theirs);
    expect(await make(spawn("Theirs"))).toMatchObject(again);
    await end();
    expect(await make(spawn("Theirs"))).toMatchObject({ error: { code: "forbidden" } });
    expect(await read(two, team, tx => tx`select data ->> 'title' as title from tasks order by n`)).toEqual([{ title: "Starter's" }]);
  } finally {
    machine.node.close();
  }
});

async function waitingWriter(name: string) {
  const team = await a(name);
  const machine = await online(team, 0, snapshot(1, [original, running("writer", "work")]));
  await caughtUp(team);
  const { workstreamId } = await order(db, team.id, bot.machineId, bot.projectId);
  const writer = { taskId: "T1", kind: "write", state: "running", title: "Ship", attempt: 1, projectRef: bot, workstreamId, threadRef: ref("writer") };
  await read(one, team, async tx => {
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('devbox','p1','lead','',1)`;
    await tx`insert into people (person_id, name, role, created_ms) values ('p_alex','Alex','admin',1)`;
    await tx`update workstreams set data = data || ${{ startedBy: { personId: "p_alex", name: "Alex" } }}::jsonb`;
    await tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) values (1,'devbox','p1',${workstreamId},'running','writer',${writer}::jsonb)`;
  });
  const caller = { projectRef: bot, by: "writer", agent: { kind: "task" as const, taskId: writer.taskId } };
  const { questionId } = await askLead(two.service, team.id, caller, { question: "Which region?" });
  await read(one, team, async tx => {
    const triggers = await tx<{ trigger: Trigger }[]>`select trigger from lead_triggers`;
    expect(triggers).toHaveLength(1);
    expect(triggers[0]?.trigger).toMatchObject({ line: "task_waiting", workstreamId });
    await bindRun(tx, bot, ref("lead"), "original", wakeOrigin(triggers.map(row => row.trigger)));
  });
  const holder = executors(one.service);
  const update = (seq: number, patch: Partial<SessionSummary> = {}) => holder.machineEvent(team.id, "devbox", {
    seq, at: LATER, event: { type: "session_updated", ...original, updatedAt: LATER, ...patch },
  });
  const capture = () => holder.runsAtCall(team.id, ref("lead"), 1, "task_message");
  const frame = { id: "answer", callId: `cli-42-${crypto.randomUUID()}`, cwd: project.workspaceRoot, threadId: "lead",
    call: { op: "task_message" as const, taskId: writer.taskId, message: "EU", answerTo: questionId } };
  return { team, machine, workstreamId, frame, capture, update };
}

test("only a sole typed continuation crosses linked progress, never a changed burst or a later binding", async () => {
  const { team, machine, workstreamId, frame, capture, update } = await waitingWriter("progress-fences");
  const holder = executors(one.service);
  const set = (input: unknown) => read(two, team, tx => tx`update lead_run_inputs set input = ${JSON.stringify(input)}`);
  try {
    update(2, { turnRunIds: ["original", "other"] });
    update(3);
    expect(await capture()).toEqual([]);
    await cursor(team, 3);
    let seq = 3;
    const advance = (patch: Partial<SessionSummary> = {}) => update(++seq, { updatedAt: new Date(Date.parse(LATER) + seq).toISOString(), ...patch });
    for (const patch of [{ turnInputsComplete: undefined }, { latestAssistantTail: "other" }, { status: "waiting" as const }, { futureField: true }, { updatedAt: AT }]) {
      advance(patch as Partial<SessionSummary>);
      advance();
      expect(await capture()).toEqual([]);
      await cursor(team, seq);
    }
    advance();
    const waiting = capture();
    advance({ ...running("lead", "next"), turnRunIds: ["next"] });
    advance();
    expect(await waiting).toEqual([]);
    await cursor(team, seq);
    for (const origin of [{ kind: "unknown" }, { kind: "chat", messageIds: ["m1"] }, { kind: "steer", personId: "p_alex" },
      { kind: "background", continuations: [workstreamId, "W2"], funding: [] }, { kind: "background", continuations: [workstreamId], funding: ["p_alex"] }]) {
      await set(origin);
      advance();
      expect(await capture()).toEqual([]);
    }
    await set({ kind: "order", workstreamId });
    await read(two, team, tx => tx`update people set removed_ms = 1`);
    advance();
    expect(await capture()).toEqual([]);
    await read(two, team, tx => tx`update people set removed_ms = null`);
    advance();
    expect(await holder.runsAtCall(team.id, ref("lead"), 1, "review_plan")).toEqual([]);
    const runs = await capture();
    expect(runs).toMatchObject({ run: "original", order: workstreamId });
    const submit = () => answer(two.service, team.id, "devbox", frame, { link: 1, runs });
    expect(await answer(two.service, team.id, "devbox", { ...frame, call: { ...frame.call, answerTo: crypto.randomUUID() } }, { link: 1, runs })).toMatchObject({ error: { code: "invalid" } });
    await read(one, team, tx => tx`update leads set session_generation = 2`);
    expect(await submit()).toHaveProperty("result");
    await read(one, team, tx => tx`delete from lead_run_inputs`);
    advance();
    expect(await capture()).toEqual([]);
    await read(one, team, tx => bindRun(tx, bot, ref("lead"), "original", { kind: "order", workstreamId }));
    advance();
    const pending = capture();
    holder.machineEvent(team.id, "devbox", { seq: ++seq, at: LATER, event: { type: "snapshot", projects: [project], sessions: [original] } });
    expect(await pending).toEqual([]);
    await cursor(team, seq);
    await read(one, team, tx => tx`update machine_links set caught_up = null`);
    advance();
    expect(await capture()).toEqual([]);
    expect(await read(one, team, tx => tx`select 1 from steers`)).toHaveLength(1);
  } finally {
    machine.node.close();
  }
});

test("a call cannot cross a changed, stopped or stale update, even if the original returns", async () => {
  const team = await a("receipt-fences");
  const machine = await online(team, 0, snapshot(1, [original]));
  await caughtUp(team);
  const holder = executors(one.service);
  const runs = (link = 1) => holder.runsAtCall(team.id, ref("lead"), link);
  const update = (seq: number, summary: SessionSummary = original) =>
    holder.machineEvent(team.id, "devbox", { seq, at: AT, event: { type: "session_updated", ...summary } });
  try {
    expect(await runs()).toEqual(["original"]);
    expect(await runs(2)).toEqual([]);
    update(1);
    expect(await runs()).toEqual([]);
    update(2, { ...original, turnRunIds: ["original", "other"] });
    update(3);
    expect(await runs()).toEqual([]);
    await cursor(team, 3);
    update(4);
    const waiting = runs();
    update(5, completed("lead", "original"));
    update(6);
    expect(await waiting).toEqual([]);
    await cursor(team, 6);
    await read(two, team, async tx => {
      await tx`select 1 from machine_links where machine_id = 'devbox' for update`;
      update(7, { ...original, ...running("lead", "next"), turnRunIds: ["next"] });
      await until(() => holder.trackedHere(team.id, ref("lead"))?.activeRunId === "next", "the shell advanced before commit");
      // The next turn's start isn't stored while it waits, so it is refused.
      const { timings } = holder;
      const { readMs } = timings;
      timings.readMs = 50;
      expect(await runs()).toEqual([]);
      timings.readMs = readMs;
    });
    await cursor(team, 7);
    expect(await runs()).toEqual(["next"]);
    holder.machineEvent(team.id, "devbox", { seq: 8, at: AT, event: { type: "snapshot", projects: [project], sessions: [original] } });
    expect(await runs()).toEqual([]);
  } finally {
    machine.node.close();
  }
});

const received = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();

test("a call delayed between link receipt and dispatch cannot use a replacement turn", async () => {
  const t = await a("delayed");
  const r = { machineId: "devbox", projectId: "p1" };
  const m = await online(t, 0, snapshot(1, [running("lead", "old")]));
  await caughtUp(t);
  await read(one, t, async (tx) => {
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('devbox','p1','lead','',1)`;
    await tx`insert into people (person_id, name, role, created_ms) values ('p_alex','Alex','admin',1), ('p_lou','Lou','member',1)`;
    await bindRun(tx, r, ref("lead"), "old", { kind: "steer", personId: "p_lou" });
    await bindRun(tx, r, ref("lead"), "new", { kind: "steer", personId: "p_alex" });
  });
  const call = (id: string) => m.node.send({ t: "lead_call", id, cwd: "/home/dev/shop", threadId: "lead", call: { op: "automation_create", name: "Notes", prompt: "Check docs" } });
  const reply = (id: string) => m.node.next((f) => f.t === "lead_result" && f.id === id);
  try {
    call("delayed");
    await received.promise;
    m.say(2, { type: "session_updated", ...running("lead", "new") });
    await cursor(t, 2);
    release.resolve();
    expect(await reply("delayed")).toMatchObject({ error: { code: "forbidden" } });
    call("current");
    expect(await reply("current")).toHaveProperty("result");
    expect(await db.admin`select 1 from automations where team_id = ${t.id}`).toHaveLength(1);
  } finally {
    release.resolve();
    m.node.close();
  }
});

// A person's stop and send on a linked OpenAI lead (a chat's, which has no steer row): the stopped turn ends superseded
// by the new run. Only the node's answer to the send that it stopped that turn separates the two senders.
for (const said of ["stopped", "delivering"] as const) test(`a linked stop and send starts a separate request only when the node says it stopped (${said})`, async () => {
  const t = await a(`linked-stop-${said}`);
  const thread = ref("lead");
  const stopper = sendRunId(thread, chatRequestId("m9"));
  const summary = { ...running("lead", stopper), model: "gpt-6.3-astra", latestRun: { id: stopper, ordinal: 2, status: "running" as const } };
  const subscribe = snapshot(1, [summary]);
  const m = await online(t, 0, (call, machine) => {
    if (call.op === "send") return { kind: "sent", runId: call.runId, queued: true, sendNow: said };
    if (call.op !== "follow") return subscribe(call, machine);
    return { kind: "snapshot", summary, items: [], messages: [], truncated: false, runs: [
      { id: "earlier", ordinal: 1, status: "interrupted", startedAt: summary.createdAt, end: "superseded", supersededBy: stopper },
      { id: stopper, ordinal: 2, status: "running" },
    ] };
  }, { capabilities: [CAP_CODEX] });
  await caughtUp(t);
  const r = { machineId: "devbox", projectId: "p1" };
  await read(one, t, async (tx) => {
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('devbox','p1','lead','',1)`;
    await tx`insert into people (person_id, name, role, created_ms) values ('p_alex','Alex','admin',1), ('p_lou','Lou','member',1)`;
    await tx`insert into claude_accounts (account, data) values ('openai', '{"sealedOn":[{"machineId":"devbox"}]}')`;
    await tx`insert into thread_accounts (machine_id, thread_id, account) values ('devbox','lead','openai:hub')`;
    await bindRun(tx, r, thread, "earlier", { kind: "steer", personId: "p_lou" });
    await bindRun(tx, r, thread, stopper, { kind: "steer", personId: "p_alex" });
  });
  const submit = () => answer(two.service, t.id, "devbox", { id: crypto.randomUUID(), cwd: "/home/dev/shop", threadId: "lead", call: { op: "automation_create", name: "News", prompt: "Check docs" } });
  expect(await submit()).toHaveProperty("error");
  await read(one, t, (tx) => queueSend({ tx, clock }, thread, "Set up the news check", chatRequestId("m9"), undefined, { mode: "now" }));
  await jobsUntil(db, [one, two], ["tasks.queue_flush"]);
  expect(m.calls.filter((c) => c.op === "send")).toMatchObject([{ runId: stopper, mode: "now" }]);
  expect(await db.admin`select 1 from queued_writes where team_id = ${t.id}`).toHaveLength(0);
  expect(await submit()).toHaveProperty(said === "stopped" ? "result" : "error");
  expect(await db.admin`select 1 from automations where team_id = ${t.id}`).toHaveLength(said === "stopped" ? 1 : 0);
  m.node.close();
});

for (const scenario of ["complete", "mixed", "gap", "carried", "queued", "upgrade", "stopped", "withdrawn", "other-thread", "other-run", "pending"] as const) test(`linked recovery checks complete contributors across instances: ${scenario}`, async () => {
  const team = await a(`recovery-${scenario}`);
  const withdrawal = ["withdrawn", "other-thread", "other-run", "pending"].includes(scenario);
  const current = { id: "current", ordinal: withdrawal ? 3 : 2, status: "running" as const };
  const queued = { id: "waiting", ordinal: 3, status: "queued" as const };
  const summary = { ...running("lead", "current"), latestRun: scenario === "queued" ? queued : current, activeRunStatus: current.status,
    ...(scenario === "stopped" ? { model: "gemini-4-neon" } : {}),
    ...(withdrawal ? { model: "claude-opus-4-7" } : {}),
    ...(scenario === "complete" || scenario === "mixed" ? { turnInputsComplete: true as const,
      turnRunIds: scenario === "complete" ? ["current"] : ["previous", "current"] } : {}) };
  const subscribe = snapshot(1, [summary]);
  const machine = await online(team, 0, (call, node) => {
    if (call.op !== "follow") return subscribe(call, node);
    const previous = { id: "previous", ordinal: 1, status: scenario === "stopped" ? "interrupted" as const : "completed" as const,
      ...(scenario === "stopped" ? { startedAt: summary.createdAt, supersededBy: current.id, supersededByStop: true as const } : {}) };
    return { kind: "snapshot", summary, items: [], messages: [], truncated: false, runs: [
      ...(scenario === "gap" || scenario === "complete" ? [] : [previous]),
      ...(withdrawal ? [{ id: "cancelled", ordinal: 2, status: "interrupted" as const, end: "requested" as const }] : []),
      { ...current, ...(scenario === "carried" ? { carriedRunIds: ["previous"] } : {}) },
      ...(scenario === "queued" ? [queued] : []),
    ] };
  });
  await caughtUp(team);
  await read(one, team, async (tx) => {
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('devbox','p1','lead','',1)`;
    await tx`insert into people (person_id, name, role, created_ms) values ('p_alex','Alex','admin',1), ('p_lou','Lou','member',1)`;
    const projectRef = { machineId: "devbox", projectId: "p1" };
    await bindRun(tx, projectRef, ref("lead"), "previous", { kind: "steer", personId: "p_lou" });
    await bindRun(tx, projectRef, ref("lead"), "current", { kind: "steer", personId: "p_alex" });
    if (withdrawal) {
      // No order W1 is kept here, so its messages are nobody's to see once a bot is limited.
      await noExtraBot(db, team.id);
      await bindRun(tx, projectRef, ref("lead"), "cancelled", { kind: "steer", personId: "p_lou" });
      await tx`insert into steers (workstream_id,machine_id,thread_id,run_id,by,mode,stage,queued_ms,data)
        values ('W1','devbox',${scenario === "other-thread" ? "another" : "lead"},${scenario === "other-run" ? "another" : "cancelled"},
          'human','queue',${scenario === "pending" ? "queued" : "withdrawn"},1,'{}')`;
    }
    if (scenario === "upgrade") await tx`update threads set tracked = tracked - 'legacyLatestRunId' where thread_id = 'lead'`;
  });
  const result = await answer(two.service, team.id, "devbox", { id: crypto.randomUUID(), cwd: "/home/dev/shop", threadId: "lead", call: { op: "automation_create", name: "News", prompt: "Check docs" } });
  expect(result).toHaveProperty(["complete", "queued", "stopped", "withdrawn"].includes(scenario) ? "result" : "error");
  machine.node.close();
});

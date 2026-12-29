// Announce-only writer turns on the service (zero tool calls, open order, no question, no armed wait, no PR/branch
// change) are continued automatically up to 2 times across instances, and a 3rd in a row ends done with a clear note
// (never failed). Read/review tasks and Claude turns (no toolCalls field) are unaffected.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import { ANNOUNCE_CONTINUE_MESSAGE, ANNOUNCE_DONE_NOTE } from "fleetd/hub/tasks/announce";
import type { SessionCall, SessionLaunch, SessionSummary } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { stopsSettled } from "../../src/tasks/follow.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import { starts } from "../../src/tasks/launch.ts";
import { instance, project, type TestDb, stopTeamsCluster, startPair, beatAll } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, AT, LATER, type Machine, online, running, session, snapshot, settleTasks, launchAgent } from "./machine.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(() => beatAll(one, two));
afterAll(() => stopTeamsCluster(teams, db, one, two));

async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  return {
    ...t,
    ...order,
    add: (title: string, more: { kind?: Task["kind"]; pr?: string } = {}, on: Instance = one) =>
      starts(on.service).create(t.id, { ...order, title, kind: more.kind ?? "write", ...(more.pr ? { pr: more.pr } : {}), prompt: `Do this: ${title}` }),
    task: async (n = 1) => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = ${n}`)[0]?.data as Task,
    announceCount: async (n = 1) =>
      Number((await db.admin<{ announce_continues: number }[]>`select announce_continues from tasks where team_id = ${t.id} and n = ${n}`)[0]?.announce_continues ?? 0),
    wakes: async () => (await db.admin<{ trigger: { line: string; text: string } }[]>`select trigger from lead_triggers where team_id = ${t.id} order by n`).map((row) => row.trigger),
    said: (n: number) => until(async () => (await t.events()).filter((e) => e.startsWith("thread.")).length === n, `${n} thread events`),
  };
}

const work = (via: Instance) => settleTasks(via, { db, tail: true });

const agent = () => launchAgent({ send: true, release: true });

const launches = (m: Machine) => m.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];
const sends = (m: Machine) => m.calls.flatMap((call) => (call.op === "send" ? [call] : []));
const live = (t: TestTeam, via: Instance) => until(async () => (await via.service.db.transaction(t.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");

const completedTurn = (sessionId: string, runId: string, ordinal: number, text: string, toolCalls?: number): SessionSummary =>
  session(sessionId, {
    latestRun: { id: runId, status: "completed", ordinal, startedAt: AT, endedAt: LATER, end: "completed", ...(toolCalls !== undefined ? { toolCalls } : {}) },
    latestAssistantTail: text,
    updatedAt: LATER,
  });

test("announce-only writer turns are continued twice across instances, and a 3rd ends done with a clear note", async () => {
  const t = await a("announce-cap");
  const node = agent();
  const m = await online(t, 0, node.answer);
  await live(t, two);
  await starts(two.service).start(t.id, (await t.add("Fix setup-token", {}, two)).taskId);
  const [launch] = launches(m);
  if (!launch) throw new Error("no launch");

  // 1st announce-only turn -> continued automatically via instance two.
  node.say(m, completedTurn(launch.sessionId, launch.runId, 1, "I will test setup-token now and open the PR.", 0));
  await t.said(2);
  await work(two);
  expect(sends(m).length).toBe(1);
  expect(sends(m)[0]?.text).toBe(ANNOUNCE_CONTINUE_MESSAGE);
  expect(await t.task()).toMatchObject({ state: "running", attempt: 2 });
  expect(await t.announceCount()).toBe(1);
  expect(await t.wakes()).toEqual([]);
  expect(m.calls.filter((c) => c.op === "stop")).toEqual([]);

  // 2nd announce-only turn -> continued automatically via instance one (proving Postgres persistence).
  const r2 = sends(m)[0]!.runId;
  await t.said(3);
  await work(one);
  node.say(m, completedTurn(launch.sessionId, r2, 2, "I will run the tests and fix it now.", 0));
  await t.said(4);
  await work(one);
  expect(sends(m).length).toBe(2);
  expect(sends(m)[1]?.text).toBe(ANNOUNCE_CONTINUE_MESSAGE);
  expect(await t.task()).toMatchObject({ state: "running", attempt: 3 });
  expect(await t.announceCount()).toBe(2);
  expect(await t.wakes()).toEqual([]);
  expect(m.calls.filter((c) => c.op === "stop")).toEqual([]);

  // 3rd announce-only turn -> ends done (never failed) with ANNOUNCE_DONE_NOTE and wakes the lead.
  const r3 = sends(m)[1]!.runId;
  await t.said(5);
  await work(two);
  node.say(m, completedTurn(launch.sessionId, r3, 3, "I will do it now.", 0));
  await t.said(6);
  await work(two);
  const done = await t.task();
  expect(done.state).toBe("done");
  expect(done.result?.status).toBe("done");
  expect(done.result?.tail).toContain("I will do it now.");
  expect(done.result?.tail).toContain(ANNOUNCE_DONE_NOTE);
  expect(await t.announceCount()).toBe(0);
  expect(sends(m).length).toBe(2);
  expect((await t.wakes()).map((w) => w.line)).toEqual(["task_result"]);
  expect((await t.wakes())[0]?.text).toContain(ANNOUNCE_DONE_NOTE);
  m.node.close();
});

// The leads area's cancel of a project's agents, through the tasks area's `cancel`, on two instances: a person's Stop
// and an order's close each cancel their agents with no transaction open, one its machine can't stop passed over
// and the others still cancelled; a close leaves the train's reviewers; and the orders board reads the lead and the
// steers of the leads area. No node is linked: a running agent's stop finds its machine away.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Instance } from "../../src/instance.ts";
import { taskMessage } from "../../src/leads/steer.ts";
import { OPS } from "../../src/leads/calls.ts";
import { key, mcpClient, project, type TestDb, team, stopCluster, startTeamsPair, asTeam } from "../harness.ts";

const START = Date.UTC(2031, 4, 6, 7, 0, 0);
const clock = { now: () => START };
const P1 = { machineId: "m1", projectId: "p1" };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let first: string;
let second: string;

const as = <T>(teamId: string, work: (tx: Bun.SQL) => Promise<T>): Promise<T> => asTeam(db, teamId, work);

/** A task of order `w`, as the tasks area's row has it. */
async function task(teamId: string, n: number, w: string, state: "queued" | "running"): Promise<void> {
  const data = { taskId: `T${n}`, kind: "write", state, title: `Task ${n}`, attempt: 1, projectRef: P1, workstreamId: w, ...(state === "running" ? { threadRef: { machineId: "m1", threadId: `t${n}` } } : {}) };
  await as(teamId, (tx) => tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) values (${n}, 'm1', 'p1', ${w}, ${state}, ${state === "running" ? `t${n}` : null}, ${data}::jsonb)`);
}

const states = (teamId: string) => db.admin<{ n: string; state: string }[]>`select n, state from tasks where team_id = ${teamId} order by n`;

beforeAll(async () => {
  ({ db, a, b, one, two } = await startTeamsPair({ clock }));
  first = (await project(db, a, "m1", "p1", "Ship the cloud")).workstreamId;
  second = (await project(db, a, "m1", "p1", "Write the docs")).workstreamId;
  await project(db, b, "m1", "p1", "Theirs");
  await as(a, (tx) => tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation, profile) values ('m1', 'p1', 'th-lead', '2030-01-01T00:00:00.000Z', 1, 'opus')`);
});
afterAll(() => stopCluster(db, one, two));

test("an order's close cancels its leftover agents but the train's reviewers, and names the one its machine couldn't stop", async () => {
  await task(a, 1, first, "running");
  await task(a, 2, first, "queued");
  await task(a, 3, first, "queued");
  await task(a, 4, second, "queued");
  await as(a, (tx) => tx`insert into review_tasks (task_id, change_id, role, patch_id) values ('T3', 'X1', 'reviewer', 'p')`);
  const { steerId } = await taskMessage(one.service, a, { projectRef: P1, by: "lead", agent: { kind: "lead" } }, { taskId: "T2", message: "Cover refunds." });
  const close = OPS.close;
  if (!close) throw new Error("no close op");
  const out = await close(two.service, a, { projectRef: P1, by: "lead:m1/p1", agent: { kind: "lead" } }, { op: "close", workstreamId: first, why: "shipped" } as never);
  expect(out.next).toBe(`Closed. Stopped its agents still at it: T2. ${steerId} never reached T2. T1 could not be stopped yet: call stop_agent on each shortly.`);
  // T1's machine is away: it keeps running. The reviewer and the other order's agent are left.
  expect(await states(a)).toEqual([
    { n: "1", state: "running" },
    { n: "2", state: "cancelled" },
    { n: "3", state: "queued" },
    { n: "4", state: "queued" },
  ]);
});

test("a person's Stop cancels the project's live agents, past one its machine can't stop", async () => {
  const person = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "desk", { role: "admin", human: true }));
  await person.call("project_stop", { projectRef: P1, reason: "the plan changed" });
  await db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${a}`;
  await Promise.all([one.jobs(), two.jobs()]);
  expect(await states(a)).toEqual([
    { n: "1", state: "running" },
    { n: "2", state: "cancelled" },
    { n: "3", state: "cancelled" },
    { n: "4", state: "cancelled" },
  ]);
  // Another team's agents are none of it.
  expect(await states(b)).toEqual([]);
});


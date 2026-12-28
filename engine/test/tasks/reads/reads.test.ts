// Reading tasks, threads and a project's state: fleetd_status, project_get and agents_list, each called through
// both instances in turn, for a team that sees none of another team's rows, a key on one machine that sees only
// that machine, and two people who both read every project of their team.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { FleetdStatusOutput, Machine, ProjectGetOutput, ProjectSummary, ThreadSummary } from "fleetd/contracts";
import type { Tx } from "../../../src/db.ts";
import type { Instance } from "../../../src/instance.ts";
import * as store from "../../../src/tasks/executor/store.ts";
import { instance, key, mcpClient, project, type TestDb, team, startPair, stopCluster } from "../../harness.ts";
import { clock, NOW } from "../../link/fixtures.ts";

const AT = "2031-05-06T07:08:09.000Z";
const SEEN = "2031-05-06T06:00:00.000Z";
type Refused = { refused: { code: string; message: string } };

let db: TestDb;
let one: Instance;
let two: Instance;
const stops: (() => unknown)[] = [];

beforeAll(async () => {
  // The clock test/link/fixtures.ts shares: where the file before this one left it is not this file's.
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
});
afterAll(async () => {
  await Promise.all(stops.map((stop) => stop()));
  await stopCluster(db, one, two);
});

const asTeam = <T>(teamId: string, work: (tx: Tx) => Promise<T>) => one.service.db.transaction(teamId, work);
const client = async (name: string, teamId: string, allowed: Parameters<typeof key>[3] = { role: "read" }) =>
  mcpClient([one.httpPort, two.httpPort], name, await key(db, teamId, "reader", allowed));

const machineOf = (machineId: string, status: Machine["status"] = "offline"): Machine => ({ machineId, name: machineId, nodeVersion: "1.0.0", status, lastSeenAt: SEEN });
const summaryOf = (r: { machineId: string; projectId: string }, title: string, lastActivityAt: string) =>
  ({ ...r, title, workspaceRoot: `/home/devbox/${r.projectId}`, lastActivityAt, threads: { failed: 0, idle: 0, running: 0, waiting: 0 } }) as ProjectSummary;
const threadOf = (machineId: string, projectId: string, threadId: string, more: Partial<ThreadSummary> = {}): ThreadSummary => ({
  asOf: AT,
  headline: "",
  lastProgressAt: AT,
  latestMessageTail: "",
  machineId,
  projectId,
  stale: false,
  status: "idle",
  threadId,
  title: threadId,
  ...more,
});

/** A machine row, as the link area writes one. */
const addMachine = (teamId: string, m: Machine) => asTeam(teamId, (tx) => tx`insert into machines (machine_id, data) values (${m.machineId}, ${m}::jsonb)`);
/** A project as its node reported it, with an open order (harness `project`), at `lastActivityAt`. */
async function addProject(teamId: string, machineId: string, projectId: string, title: string, lastActivityAt: string) {
  const made = await project(db, teamId, machineId, projectId, `${title}'s order`);
  const data = summaryOf(made.projectRef, title, lastActivityAt);
  await asTeam(teamId, (tx) => tx`update projects set data = ${data}::jsonb, search = ${`${title}\n${data.workspaceRoot}`}, last_activity_at = ${lastActivityAt}
    where machine_id = ${machineId} and project_id = ${projectId}`);
  return made;
}
async function addEvent(teamId: string, type: string, machineId: string | undefined, projectId: string | undefined, summary: string): Promise<number> {
  const data = { at: AT, type, summary, ...(machineId ? { machineId } : {}), ...(projectId ? { projectId } : {}) };
  const [row] = await asTeam(teamId, (tx) => tx<{ seq: string }[]>`insert into events (created_ms, type, machine_id, data) values (${NOW}, ${type}, ${machineId ?? null}, ${data}::jsonb) returning seq`);
  return Number(row?.seq);
}

test("fleetd_status: the team's machines, projects, attention and chats through either instance, and nothing of another team", async () => {
  const a = await team(db, "status-a");
  const b = await team(db, "status-b");
  await addMachine(a, machineOf("m1", "online"));
  await addMachine(a, machineOf("m2"));
  await addProject(a, "m1", "web", "Web", "2031-05-06T07:00:00.000Z");
  await addProject(a, "m2", "api", "API", "2031-05-06T07:05:00.000Z");
  const failed = await addEvent(a, "thread.failed", "m1", "web", "web: a thread failed");
  await addEvent(a, "thread.started", "m1", "web", "not one for attention");
  const ciFailed = await addEvent(a, "change.ci_failed", "m2", "api", "api: CI failed");
  const breaker = await addEvent(a, "usage.breaker", undefined, undefined, "usage breaker tripped");
  // The slot board: a machine's caps and an agent running on each machine.
  await db.admin`insert into slot_machine_caps (team_id, machine_id, name, auto, why, max_agents) values (${a}, 'm1', 'm1', 4, '8 cores', null), (${a}, 'm2', 'm2', 2, '4 cores', null)`;
  await db.admin`insert into slot_claims (team_id, holder, machine_id, project_id, priority, thread_id, state, order_n) values
    (${a}, 'T1', 'm1', 'web', 'work', 's1', 'held', 1), (${a}, 'T2', 'm2', 'api', 'work', 's2', 'held', 2)`;
  await addMachine(b, { ...machineOf("m1"), name: "theirs" });
  await addProject(b, "m1", "web", "Their web", "2031-05-06T07:30:00.000Z");
  const theirs = await addEvent(b, "thread.failed", "m1", "web", "theirs failed");

  const reader = await client("status-a", a);
  const first = await reader.call<FleetdStatusOutput>("fleetd_status");
  // The next call goes to the other instance, and reads the same.
  expect(await reader.call<FleetdStatusOutput>("fleetd_status")).toEqual(first);
  expect(first.machines.map((m) => [m.machineId, m.name, m.status])).toEqual([
    ["m1", "m1", "online"],
    ["m2", "m2", "offline"],
  ]);
  expect(first.projects.map((p) => p.projectId)).toEqual(["api", "web"]);
  expect(first.attention.map((e) => [e.seq, e.type])).toEqual([
    [failed, "thread.failed"],
    [ciFailed, "change.ci_failed"],
    [breaker, "usage.breaker"],
  ]);
  expect(first.cursor).toBe(breaker);
  expect(first.next).toBe(`Call events_wait with cursor ${breaker} to wait for changes, or project_get for one bot's outcome.`);
  expect(first.chats).toEqual([
    // Neither has a lead yet: idle since before any message.
    { projectRef: { machineId: "m2", projectId: "api" }, needsYou: false, leadWorking: false, leadIdleAt: "1970-01-01T00:00:00.000Z", lastSeq: 0 },
    { projectRef: { machineId: "m1", projectId: "web" }, needsYou: false, leadWorking: false, leadIdleAt: "1970-01-01T00:00:00.000Z", lastSeq: 0 },
  ]);
  expect(first.slots).toMatchObject({ used: 2, queued: 0 });
  expect(first.slots?.perProject.map((row) => [row.projectRef.projectId, row.running])).toEqual([
    ["web", 1],
    ["api", 1],
  ]);
  expect(first.slots?.perMachine?.map((row) => row.machineId)).toEqual(["m1", "m2"]);
  expect(first.truncated).toBeUndefined();

  // A key on m1 alone sees m1, its projects, and the events of m1 or of no machine.
  const onM1 = await client("status-a", a, { role: "read", machines: ["m1"] });
  const narrow = await onM1.call<FleetdStatusOutput>("fleetd_status");
  expect(narrow.machines.map((m) => m.machineId)).toEqual(["m1"]);
  expect(narrow.projects.map((p) => p.projectId)).toEqual(["web"]);
  expect(narrow.attention.map((e) => e.seq)).toEqual([failed, breaker]);
  expect(narrow.chats?.map((c) => c.projectRef.projectId)).toEqual(["web"]);
  expect(narrow.slots?.perProject.map((row) => row.projectRef.projectId)).toEqual(["web"]);
  expect(narrow.slots?.perMachine?.map((row) => row.machineId)).toEqual(["m1"]);

  // The other team reads only its own, under the same ids.
  const other = await (await client("status-b", b)).call<FleetdStatusOutput>("fleetd_status");
  expect(other.machines.map((m) => m.name)).toEqual(["theirs"]);
  expect(other.projects.map((p) => p.title)).toEqual(["Their web"]);
  expect(other.attention.map((e) => e.summary)).toEqual(["theirs failed"]);
  expect(other.cursor).toBe(theirs);
  expect(other.slots).toMatchObject({ used: 0, perProject: [], perMachine: [] });
});

test("project_get: the list, one project's outcome from its rows, and refusals for what the key can't read", async () => {
  const a = await team(db, "outcome");
  const b = await team(db, "outcome-b");
  await addMachine(a, machineOf("m1"));
  await addMachine(a, machineOf("m2"));
  const web = await addProject(a, "m1", "web", "Web", "2031-05-06T07:00:00.000Z");
  await addProject(a, "m1", "docs", "Docs", "2031-05-06T07:01:00.000Z");
  await addProject(a, "m2", "api", "API", "2031-05-06T07:02:00.000Z");
  await asTeam(a, async (tx) => {
    await store.threadUpsert(tx, { thread: threadOf("m1", "web", "older", { lastProgressAt: "2031-05-06T07:00:00.000Z" }) });
    await store.threadUpsert(tx, { thread: threadOf("m1", "web", "newer", { status: "running" }) });
    await store.threadUpsert(tx, { thread: threadOf("m1", "docs", "elsewhere") });
    await tx`insert into trains (repo, machine_id, project_id, watch_since_ms) values ('acme/web', 'm1', 'web', 0)`;
  });
  await addMachine(b, machineOf("m1"));
  await addProject(b, "m1", "web", "Their web", AT);

  const reader = await client("outcome", a);
  expect((await reader.call<ProjectGetOutput>("project_get")).projects?.map((p) => p.projectId)).toEqual(["api", "docs", "web"]);
  expect((await reader.call<ProjectGetOutput>("project_get", { machineId: "m1" })).projects?.map((p) => p.projectId)).toEqual(["docs", "web"]);
  expect((await reader.call<ProjectGetOutput>("project_get", { query: "we" })).projects?.map((p) => p.projectId)).toEqual(["web"]);

  // m1 is offline: its threads are as last written, stale as of when it was last seen.
  const outcome = await reader.call<ProjectGetOutput>("project_get", web.projectRef);
  expect(await reader.call<ProjectGetOutput>("project_get", web.projectRef)).toEqual(outcome);
  expect(outcome.project?.title).toBe("Web");
  expect(outcome.stale).toBe(true);
  expect(outcome.asOf).toBe(SEEN);
  expect(outcome.next).toBe(`Cached as of ${SEEN}: m1 is offline.`);
  expect(outcome.threads?.map((t) => [t.threadId, t.stale, t.asOf])).toEqual([
    ["newer", true, SEEN],
    ["older", true, SEEN],
  ]);
  expect(outcome.workstreams?.map((w) => [w.workstreamId, w.title])).toEqual([[web.workstreamId, "Web's order"]]);
  expect(outcome.trains).toEqual([{ repo: "acme/web", queue: [] }]);
  expect(outcome.lead).toBeUndefined();
  // The team's profiles are made at the first read, as the projects area's own reads make them: the default first.
  // An older app reads them as what the bot allows: every profile, as every model may run.
  expect(outcome.profiles).toEqual(["high", "medium"]);
  expect(outcome.truncated).toBeUndefined();

  expect((await reader.call<Refused>("project_get", { machineId: "m1", projectId: "nope" })).refused).toMatchObject({ code: "not_found", message: "No bot nope on m1." });
  expect((await reader.call<Refused>("project_get", { machineId: "m9", projectId: "web" })).refused).toMatchObject({ code: "not_found", message: "No machine m9." });

  // A key on m2 can't read m1's, and lists only m2's.
  const onM2 = await client("outcome", a, { role: "read", machines: ["m2"] });
  expect((await onM2.call<Refused>("project_get", web.projectRef)).refused).toMatchObject({ code: "forbidden" });
  expect((await onM2.call<Refused>("project_get", { machineId: "m1" })).refused).toMatchObject({ code: "forbidden" });
  expect((await onM2.call<ProjectGetOutput>("project_get")).projects?.map((p) => p.projectId)).toEqual(["api"]);

  // The other team's project under the same ids is its own, with none of this team's threads.
  const theirs = await (await client("outcome-b", b)).call<ProjectGetOutput>("project_get", web.projectRef);
  expect(theirs.project?.title).toBe("Their web");
  expect(theirs.threads).toEqual([]);
  expect(theirs.trains).toBeUndefined();
  expect(theirs.profiles).toEqual(["high", "medium"]);
  expect((await (await client("outcome-b", b)).call<Refused>("project_get", { machineId: "m2", projectId: "api" })).refused).toMatchObject({ code: "not_found", message: "No machine m2." });
});

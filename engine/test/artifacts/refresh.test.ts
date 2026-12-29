// The nightly memory refresh on two instances, with fleetd's fake node linked to one of them: Run now asked
// through the other launches one session; two asked at once start one; the session's `remember` over the real link
// is kept for the refresh's one line, which its end posts; a launch that fails shows on the row the app reads; one
// whose instance died runs again and names the same thread; one that runs past its hour is stopped; the nightly pass
// starts one project a pass. Another team's memory and refreshes are never touched. No `claude` runs.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { AutomationListOutput, ChatMessage, MemoryRefreshRunOutput, MemoryUndoOutput } from "fleetd/contracts";
import type { Frame } from "fleetd/fakes/node";
import { ensureTick, REFRESH_JOBS, TICK } from "../../src/artifacts/refresh.ts";
import { add, ensureChat } from "../../src/chat/area.ts";
import type { Instance } from "../../src/instance.ts";
import { claimJobs, finishJob } from "../../src/jobs.ts";
import { addPerson } from "../../src/people/store.ts";
import { projectNamed } from "../../src/projects/store.ts";
import { instance, mcpClient, project, type TestDb, stopTeamsCluster, startPair } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until, resetBeat } from "../link/fixtures.ts";
import { project as nodeProject } from "../tasks/machine.ts";
import { type Node, node, personKey, work as settle } from "./memory_machine.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
const r = { machineId: "devbox", projectId: "p1" };

beforeAll(async () => {
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(() => resetBeat(one, two));
afterAll(() => stopTeamsCluster(teams, db, one, two));

/** A team of its own with project p1 on its `devbox`, an order in it, and its owner's device calling through `via` alone. */
async function a(name: string, via: Instance = two) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  await project(db, t.id, "devbox", "p1");
  const desk = await mcpClient([via.httpPort], name, await personKey(db, t.id, "p_anaanaan", "Ana", "owner"));
  const q = <T>(rows: Promise<T[]>) => rows;
  return {
    ...t,
    desk,
    runNow: () => desk.call<MemoryRefreshRunOutput>("memory_refresh_run", { projectRef: r }),
    /** The row the app reads, through the automations area, as the package types it. */
    row: async () => (await desk.call<AutomationListOutput>("automation_list", { projectRef: r })).memoryRefresh,
    refresh: async () =>
      (await q(db.admin<{ thread_id: string | null; items: string }[]>`select thread_id, items from memory_refreshes where team_id = ${t.id} and project_id = 'p1'`))[0],
    lines: async () => {
      const persistent = await db.admin`select 1 from chat_messages where team_id = ${t.id} and data ->> 'author' = 'system'`;
      expect(persistent).toHaveLength(0);
      return (await db.admin<{ data: ChatMessage }[]>`select data from chat_activity where team_id = ${t.id} order by n`).map((m) => m.data).filter((m) => m.memoryRefreshed !== undefined);
    },
    memory: async () => (await db.admin<{ name: string; text: string }[]>`select name, text from memory_files where team_id = ${t.id} order by name`).map((f) => [f.name, f.text]),
    /** Every job of the team nobody holds is due now. */
    // Not the work scanner's (a machine's binds and its repos' scans): they'd take the round's places for outside jobs.
    due: () => db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${t.id} and (leased_until is null or leased_until < now())
      and kind not in ('tasks.landings', 'tasks.bind', 'tasks.scan')`,
  };
}

/** The memory jobs due on `via`, every one, and the stops they asked for (./memory_machine.ts). */
const work = (via: Instance) => settle(db, via);

/** A lead call from the session `threadId`, over the machine's own link; its `lead_result`. */
async function leadCall(n: Node, id: string, threadId: string, call: Record<string, unknown>): Promise<Frame> {
  n.m.node.send({ t: "lead_call", id, cwd: nodeProject.workspaceRoot, threadId, call });
  return await n.m.node.next((f) => f.t === "lead_result" && f.id === id);
}

test("Run now through the instance that doesn't hold the machine starts one refresh of two asked at once; its remember lands in its one line at its end", async () => {
  const t = await a("refresh");
  const other = await a("refresh-other");
  const n = await node(t, 0);
  const theirs = await node(other, 0);
  expect(await t.holder("devbox")).toBe("one");

  const asked = await Promise.all([t.runNow(), t.runNow()]);
  expect(asked.map((out) => out.why ?? "started").sort()).toEqual(["A refresh is already running.", "started"]);
  expect(asked.find((out) => out.why === undefined)?.memoryRefresh.lastRun).toMatchObject({ trigger: "manual", state: "running" });
  // The launch is a job, asked for once the claim commits, and taken by the instance the machine isn't linked to.
  await work(two);
  const [launch, ...more] = n.launches();
  if (!launch) throw new Error("no launch");
  expect(more).toEqual([]);
  expect(launch).toMatchObject({ allowedTools: ["mcp__fleetd__memory_read", "mcp__fleetd__remember", "mcp__fleetd__forget"], allowedOnly: true, runtimeMode: "approval-required" });
  expect((await t.refresh())?.thread_id).toBe(launch.sessionId);

  // The session's calls are the refresh's: held to memory, and its changes kept for the line.
  // A NUL fails no write: it goes, and the rest is kept.
  const kept = await leadCall(n, "c1", launch.sessionId, { op: "remember", scope: "project", effect: "none", text: "Ship on\u0000 Fridays" });
  expect(kept).toMatchObject({ result: { op: "remember", file: "MEMORY.md" } });
  const refused = await leadCall(n, "c2", launch.sessionId, { op: "decide", key: "cloud.region", value: "EU", scope: "project" });
  expect(refused).toHaveProperty("error");
  expect(JSON.parse((await t.refresh())?.items ?? "[]")).toEqual([{ scope: "project", text: "Ship on Fridays" }]);
  expect(await t.lines()).toEqual([]);

  // It completes on the node; the next pass, on either instance, ends it.
  n.end(launch.sessionId, launch.runId);
  await until(async () => (await t.events()).some((e) => e.startsWith("thread.completed")), "the session's end");
  await t.due();
  await work(one);
  expect((await t.refresh())?.thread_id).toBeNull();
  const [line, ...others] = await t.lines();
  expect(others).toEqual([]);
  expect(line).toMatchObject({ author: "system", text: "Memory refreshed: +1", memoryRefreshed: { items: [{ scope: "project", text: "Ship on Fridays" }] } });
  expect(await t.row()).toMatchObject({ on: true, at: "04:00", tz: "UTC", lastRun: { trigger: "manual", state: "done", added: 1, replaced: 0, removed: 0 } });
  expect(await t.memory()).toEqual([["MEMORY.md", "- Ship on Fridays\n"]]);
  // A completed session isn't stopped: it ended by itself.
  expect(n.stops()).toEqual([]);

  // The other team's machine has the same name and project: nothing of this reached it.
  expect(theirs.launches()).toEqual([]);
  expect(await other.memory()).toEqual([]);
  expect(await other.refresh()).toBeUndefined();
  expect(await other.row()).not.toHaveProperty("lastRun");
});

test("a bot refresh keeps its single author's memory private but shares project Activity and Undo", async () => {
  const t = await a("refresh-private");
  const ben = await mcpClient([one.httpPort], t.name, await personKey(db, t.id, "p_benbenbe", "Ben", "owner"));
  const marker = "syntheticrefreshcheck";
  await t.desk.call("memory_set", { scope: "user", text: `- ${marker}\n` });
  await one.service.db.transaction(t.id, async (tx) => {
    await ensureChat(tx, clock, r);
    await add(tx, clock, r, { author: "human", person: { personId: "p_anaanaan", name: "Ana" }, text: "Hello", delivery: "queued" });
  });
  const n = await node(t, 0);
  await ben.call("memory_refresh_run", { projectRef: r });
  await work(two);
  const launch = n.launches()[0]!;
  expect(launch.prompt).toContain(marker);
  const ref = { machineId: r.machineId, threadId: launch.sessionId };
  // The fake node gives the thread an unrelated title: only the durable launch marker can protect it.
  for (const tool of ["thread_tail", "agent_work"]) expect(await ben.call(tool, ref)).toMatchObject({ refused: { code: "not_found" } });
  await leadCall(n, "shared", launch.sessionId, { op: "remember", scope: "project", effect: "none", text: "Shared refresh fact" });
  n.end(launch.sessionId, launch.runId);
  await until(async () => (await t.events()).some((e) => e.startsWith("thread.completed")), "the refresh's end");
  await t.due();
  await work(one);
  expect((await t.refresh())?.thread_id).toBeNull();
  // An older session has no marker, just the service's launch title.
  await one.service.db.transaction(t.id, async (tx) => {
    const old = { ...r, threadId: "old-refresh", title: launch.title, latestMessageTail: marker };
    await tx`insert into threads (machine_id, project_id, thread_id, last_progress_at, data)
      values (${r.machineId}, ${r.projectId}, ${old.threadId}, '', ${old}::jsonb)`;
  });
  const activity = JSON.stringify(await ben.call("events_list", { projectRef: r }));
  expect(activity).toContain("Memory refreshed: +1");
  for (const shown of [activity, JSON.stringify(await ben.call("project_get", r))]) {
    expect(shown).not.toContain(launch.sessionId);
    expect(shown).not.toContain(marker);
  }
  expect(await ben.call("thread_tail", { ...ref, threadId: "old-refresh" })).toMatchObject({ refused: { code: "not_found" } });
  expect(await ben.call<MemoryUndoOutput>("memory_undo", { projectRef: r, messageId: (await t.lines())[0]!.messageId })).toEqual({ ok: true });
  expect(JSON.stringify(await t.desk.call("memory_get", {}))).toContain(marker);
});

test("a new project or person wakes a parked pass, even during a claim; a rename does not", async () => {
  const team = await a("refresh-wake");
  clock.at = Date.UTC(2031, 4, 7, 4, 15);
  const park = () => db.admin`update jobs set due_at = now() + interval '1 hour' where team_id = ${team.id} and kind = ${TICK}`;
  const soon = () => db.admin`select 1 from jobs where team_id = ${team.id} and kind = ${TICK} and leased_until is null and due_at <= now() + interval '1 minute'`;
  const save = (projectId: string) => one.service.db.transaction(team.id, (tx) => projectNamed(tx, { machineId: r.machineId, projectId }, "Project", "/project", new Date(NOW).toISOString()));
  await one.service.db.transaction(team.id, (tx) => ensureTick(tx));
  await park();
  await save("p1");
  expect(await soon()).toHaveLength(0);
  await save("p2");
  expect(await soon()).toHaveLength(1);
  await db.admin`update jobs set leased_until = now() + interval '1 minute' where team_id = ${team.id} and kind = ${TICK}`;
  await two.service.db.transaction(team.id, (tx) => addPerson(tx, { name: "Ben", role: "member", now: NOW }));
  expect(await soon()).toHaveLength(1);
  await db.admin`update jobs set leased_until = null, due_at = now() + interval '1 hour' where team_id = ${team.id} and kind = ${TICK} and leased_until is not null`;
  await db.admin`update jobs set due_at = now() where team_id = ${team.id} and kind = ${TICK} and due_at <= now() + interval '1 minute'`;
  await work(one);
  expect(await db.admin`select 1 from jobs where team_id = ${team.id} and kind = ${TICK}`).toHaveLength(1);
  expect(await db.admin`select 1 from memory_refreshes where team_id = ${team.id} and project_id = 'p2' and night_ms is not null`).toHaveLength(1);
});

test("a person joining after the last nightly tick is claimed cannot delay it past cutoff", async () => {
  const team = await a("refresh-cutoff");
  const { service } = one;
  clock.at = Date.UTC(2031, 4, 7, 6, 59, 30);
  await service.db.transaction(team.id, ensureTick);
  await team.due();
  const [job] = await service.db.transaction(team.id, (tx) => claimJobs(tx, 1, 60, [TICK]));
  if (!job) throw new Error("missing nightly claim");
  await two.service.db.transaction(team.id, (tx) => addPerson(tx, { name: "Ben", role: "member", now: clock.now() }));
  await service.db.transaction(team.id, async (tx) => {
    await REFRESH_JOBS[TICK]({ tx, team: team.id, service, clock }, job);
    await finishJob(tx, job.jobId);
  });
  expect(await db.admin`select 1 from jobs where team_id = ${team.id} and kind = ${TICK} and leased_until is null and due_at <= now()`).toHaveLength(1);
});

test("the nightly pass starts one project's refresh a pass, once across instances, and none outside its night", async () => {
  const t = await a("nightly");
  await project(db, t.id, "devbox", "p2");
  const n = await node(t, 0);
  await one.service.db.transaction(t.id, (tx) => ensureTick(tx));
  await two.service.db.transaction(t.id, (tx) => ensureTick(tx));
  const ticks = () => db.admin`select 1 from jobs where team_id = ${t.id} and kind = ${TICK}`;
  /** A pass: the team's jobs due, then each instance's round. */
  const pass = async () => {
    await t.due();
    await work(one);
    await work(two);
  };
  // 07:08, past the night's window of 04:00: nothing starts.
  await pass();
  expect(n.launches()).toEqual([]);
  expect((await ticks()).length).toBe(1);
  expect(await db.admin`select 1 from jobs where team_id = ${t.id} and kind = ${TICK}
    and due_at between now() + interval '20 hours' and now() + interval '21 hours'`).toHaveLength(1);
  // The next night, half an hour past its hour: a project a pass.
  clock.at = Date.UTC(2031, 4, 7, 4, 30);
  await pass();
  expect(n.launches().map((l) => l.projectId)).toEqual(["p1"]);
  await pass();
  expect(n.launches().map((l) => l.projectId)).toEqual(["p1", "p2"]);
  expect(n.launches().every((l) => l.title?.startsWith("fleetd memory refresh: "))).toBe(true);
  // Each of that night once: another pass starts none.
  await pass();
  expect(n.launches().length).toBe(2);
  expect((await ticks()).length).toBe(1);
});

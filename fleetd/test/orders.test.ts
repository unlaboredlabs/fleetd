// The board join (phase.rs's tests), and orders_board, order_get and
// agents_list over a hub's rows.
import { expect, test } from "bun:test";
import { store } from "../src/hub/store/hub_store.ts";
import { Tasks } from "../src/hub/tasks/index.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import type { Task } from "../src/shared/contracts.ts";
import { key, kit, project, workstream as storedWorkstream } from "./work-kit.ts";

const AT = "2026-10-18T10:00:00.000Z";

const task = (id: string, kind: string, state: string, extra: Record<string, unknown> = {}): Task => {
  const t: Record<string, unknown> = {
    taskId: id,
    projectRef: { machineId: "lab-a", projectId: "p1" },
    workstreamId: "W14",
    title: `${id} work`,
    kind,
    prompt: "do it",
    state,
    attempt: 1,
    createdAt: AT,
    startedAt: `2026-10-18T10:0${id[1]}:00.000Z`,
    threadRef: { machineId: "lab-a", threadId: `s-${id}` },
    ...extra,
  };
  for (const [k, v] of Object.entries(t)) if (v === null) delete t[k];
  return t as unknown as Task;
};

test("orders_board, order_get and agents_list read the hub's rows", async () => {
  const k = kit();
  const r = { machineId: "devbox", projectId: "app" };
  project(k.hub, r, { title: "App" });
  const w = storedWorkstream(k.hub, r, "fix: the cart totals");
  TaskRecords.create(k.hub.db.conn, { ...task("T1", "write", "queued", { threadRef: null, queuedReason: "slots: 4/4 in use" }), projectRef: r, workstreamId: w.workstreamId });
  k.hub.db.conn.run(
    "INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES ('devbox', 'app', 'lead-1', '2026-10-17T09:00:00.000Z', 1)",
  );
  const board = await k.ok(key("read"), "orders_board", {});
  expect(board.orders.map((o: { workstreamId: string; title: string; phase: string; phaseDetail: string }) => [o.workstreamId, o.title, o.phase, o.phaseDetail])).toEqual([
    [w.workstreamId, "the cart totals", "queued", "queued: slots: 4/4 in use"],
  ]);
  expect(board.trains).toEqual([]);
  expect((await k.ok(key("read", { machines: ["laptop"] }), "orders_board", {})).orders).toEqual([]);
  const got = await k.ok(key("read"), "order_get", { workstreamId: w.workstreamId });
  expect(got.order.total).toBe(1);
  expect(got.lead).toMatchObject({ laneId: "lead:devbox/app", role: "lead", title: "App lead", status: "starting", profile: "high" });
  expect([got.requests, got.decisions, got.steers, got.doneLanes]).toEqual([[], [], [], []]);
  expect(await k.refused(key("read"), "order_get", { workstreamId: "W99" })).toBe("not_found");
  const agents = await k.ok(key("read"), "agents_list", {});
  expect(agents.agents.map((a: { laneId: string; status: string; projectTitle: string }) => [a.laneId, a.status, a.projectTitle])).toEqual([
    ["lead:devbox/app", "starting", "App"],
    ["T1", "queued", "App"],
  ]);
});

test("an agent's row says the profile it runs on: its own, else the workspace's default", async () => {
  const k = kit();
  const r = { machineId: "devbox", projectId: "app" };
  project(k.hub, r, { title: "App" });
  const w = storedWorkstream(k.hub, r, "fix: the cart totals");
  TaskRecords.create(k.hub.db.conn, { ...task("T1", "write", "queued", { threadRef: null }), projectRef: r, workstreamId: w.workstreamId });
  TaskRecords.create(k.hub.db.conn, { ...task("T2", "review", "queued", { threadRef: null, profile: "opus" }), projectRef: r, workstreamId: w.workstreamId });
  const agents = await k.ok(key("read"), "agents_list", {});
  expect(Object.fromEntries(agents.agents.map((a: { laneId: string; profile?: string }) => [a.laneId, a.profile]))).toEqual({ T1: "high", T2: "opus" });
  const got = await k.ok(key("read"), "order_get", { workstreamId: w.workstreamId });
  expect(got.order.lanes.map((l: { laneId: string; profile?: string }) => [l.laneId, l.profile]).sort()).toEqual([
    ["T1", "high"],
    ["T2", "opus"],
  ]);
});

test("a waiting agent's row says since when it has waited: queued since it was made, idle since its turn ended", async () => {
  const k = kit();
  const r = { machineId: "devbox", projectId: "app" };
  project(k.hub, r, { title: "App" });
  const w = storedWorkstream(k.hub, r, "fix: the cart totals");
  const made = "2026-10-18T09:40:00.000Z";
  TaskRecords.create(k.hub.db.conn, { ...task("T1", "write", "queued", { threadRef: null, startedAt: null, createdAt: made, queuedReason: "fleet cap: 4 of 4 running" }), projectRef: r, workstreamId: w.workstreamId });
  // One queued again after it ran: the task keeps no time for that, so its row says none.
  TaskRecords.create(k.hub.db.conn, { ...task("T2", "write", "queued", { threadRef: null, queuedReason: "fleet cap: 4 of 4 running" }), projectRef: r, workstreamId: w.workstreamId });
  const agents = await k.ok(key("read"), "agents_list", {});
  const since = (id: string) => agents.agents.find((a: { laneId: string }) => a.laneId === id)?.waitingSince;
  expect([since("T1"), since("T2")]).toEqual([made, undefined]);
});

test("a done agent that still waits on a job of its own is listed at work, idle, saying on what, since its turn ended", async () => {
  const k = kit();
  k.hub.area("tasks", () => new Tasks(k.hub, { stop: async () => {} } as never));
  const r = { machineId: "devbox", projectId: "app" };
  project(k.hub, r, { title: "App" });
  const w = storedWorkstream(k.hub, r, "fix: the cart totals");
  const ended = "2026-10-17T09:20:00.000Z";
  const done = (id: string) => ({
    ...task(id, "write", "done", { threadRef: { machineId: "devbox", threadId: `s-${id}` }, endedAt: ended }),
    projectRef: r,
    workstreamId: w.workstreamId,
  });
  // T1 waits on its Monitor, T2 on its PR's merge (wait_ci), T3 on nothing: long ended, it isn't listed.
  for (const id of ["T1", "T2", "T3"]) TaskRecords.create(k.hub.db.conn, done(id));
  store(k.hub).threadUpsert({
    thread: {
      machineId: "devbox",
      projectId: "app",
      threadId: "s-T1",
      title: "t",
      status: "completed",
      headline: "",
      latestMessageTail: "",
      stale: false,
      asOf: AT,
      lastProgressAt: AT,
      watchingUntil: "2099-01-01T00:00:00.000Z",
      watching: ["pre-push check"],
    } as never,
  });
  k.hub.db.conn.query("INSERT INTO ci_waits (task_id, url, created_ms, merged) VALUES ('T2', ?, ?, '')").run("https://github.com/acme/app/pull/7", k.clock.ms);
  const agents = await k.ok(key("read"), "agents_list", {});
  const rows = Object.fromEntries(
    agents.agents.filter((a: { taskId?: string }) => a.taskId).map((a: { laneId: string; status: string; statusReason?: string; waitingSince?: string }) => [a.laneId, [a.status, a.statusReason, a.waitingSince]]),
  );
  expect(rows).toEqual({
    T1: ["idle", 'waiting on its Monitor "pre-push check"', ended],
    T2: ["idle", "waiting on wait_ci for https://github.com/acme/app/pull/7 (until it merges)", ended],
  });
  // Its order shows it at work too, not among the done.
  const got = await k.ok(key("read"), "order_get", { workstreamId: w.workstreamId });
  expect(got.order.lanes.map((l: { laneId: string; status: string }) => [l.laneId, l.status]).sort()).toEqual([
    ["T1", "idle"],
    ["T2", "idle"],
  ]);
  expect(got.doneLanes.map((l: { laneId: string }) => l.laneId)).toEqual(["T3"]);

  // A person stops the one that waits on its PR: its wait goes, it stays done, and the list no longer shows it.
  const stopped = await k.ok(key("operate", { human: true }), "task_stop", { taskId: "T2" });
  expect(stopped.task.state).toBe("done");
  expect(stopped.next).toBe("T2 had already ended (done), but its agent still waited on wait_ci for https://github.com/acme/app/pull/7 (until it merges): its wait is dropped now. The task stays done.");
  expect(k.hub.db.conn.query("SELECT COUNT(*) AS n FROM ci_waits WHERE task_id = 'T2'").get()).toEqual({ n: 0 });
  const after = await k.ok(key("read"), "agents_list", {});
  expect(after.agents.filter((a: { taskId?: string }) => a.taskId).map((a: { laneId: string }) => a.laneId)).toEqual(["T1"]);
  // One that waits on nothing has nothing to stop, as before.
  expect(await k.refused(key("operate", { human: true }), "task_stop", { taskId: "T3" })).toBe("invalid");
});

test("reopening a reviewer reads the last execution, not a renamed profile or today's default", async () => {
  const k = kit();
  const r = { machineId: "devbox", projectId: "app" };
  project(k.hub, r, { title: "App" });
  const threadRef = { machineId: "devbox", threadId: "review" };
  const w = storedWorkstream(k.hub, r, "Check stock alerts");
  const { taskId } = TaskRecords.create(k.hub.db.conn, { ...task("T1", "review", "done", { threadRef, endedAt: AT }), projectRef: r, workstreamId: w.workstreamId });
  k.hub.db.conn.query("INSERT INTO review_verdicts(task_id, sha, blocking, at_ms, data) VALUES (?, ?, 0, 0, ?)")
    .run(taskId, "a".repeat(40), JSON.stringify({ model: "previous-attempt" }));
  const read = async () => (await k.ok(key("read"), "task_get", { taskId })).task;
  expect((await read()).model).toBeUndefined();
  const rows = await k.ok(key("read"), "agents_list", { endedSince: AT });
  expect(rows.agents[0].modelName).toBeUndefined();
  store(k.hub).threadUpsert({ thread: {
    ...threadRef, projectId: r.projectId, title: "Review", headline: "", latestMessageTail: "", asOf: AT, lastProgressAt: AT,
    status: "completed", stale: true, model: "claude-opus-5-5", effort: "high",
  } });
  expect(await read()).toMatchObject({ model: "claude-opus-5-5", modelName: "Opus 5.5", effort: "high" });
});

test("every agent's row and reopened page carry the level it ran at; one not launched yet, its profile's assigned level", async () => {
  const k = kit();
  const r = { machineId: "devbox", projectId: "app" };
  project(k.hub, r, { title: "App" });
  profiles(k.hub).create({ name: "deep", model: "claude-sonnet-4-6", effort: "xhigh", default: false }, AT);
  profiles(k.hub).create({ name: "older", model: "claude-haiku-4-5-20251001", effort: "high", default: false }, AT);
  const w = storedWorkstream(k.hub, r, "Check stock alerts");
  const ref = (threadId: string) => ({ machineId: "devbox", threadId });
  const make = (id: string, state: string, extra: Record<string, unknown>, profile = "deep") =>
    TaskRecords.create(k.hub.db.conn, { ...task(id, "write", state, extra), projectRef: r, workstreamId: w.workstreamId, profile } as Task);
  // Stored executions the executor doesn't track live (a hub restarted before its node reconnects).
  const ran = (threadId: string, model: string, effort: string) =>
    store(k.hub).threadUpsert({ thread: {
      ...ref(threadId), projectId: r.projectId, title: "Impl", headline: "", latestMessageTail: "", asOf: AT, lastProgressAt: AT,
      status: "running", stale: false, model, effort,
    } });
  make("T1", "running", { threadRef: ref("impl") });
  make("T2", "queued", { threadRef: null, startedAt: null });
  make("T3", "cancelled", { threadRef: null, startedAt: null, endedAt: AT });
  make("T4", "done", { threadRef: ref("xhigh"), endedAt: AT });
  make("T5", "queued", { threadRef: null, startedAt: null }, "older");
  make("T6", "done", { threadRef: ref("haiku"), endedAt: AT }, "older");
  make("T7", "done", { threadRef: ref("unreported"), endedAt: AT });
  ran("impl", "claude-opus-5-5", "medium");
  ran("xhigh", "claude-sonnet-4-6", "xhigh");
  ran("haiku", "claude-haiku-4-5-20251001", "high");
  // A writer's page reads its own run, as a reviewer's does: never today's profile.
  expect((await k.ok(key("read"), "task_get", { taskId: "T1" })).task).toMatchObject({ model: "claude-opus-5-5", modelName: "Opus 5.5", effort: "medium" });
  // The level it thought at: Sonnet 4.6 runs xhigh as high; Haiku 4.5 takes none.
  expect((await k.ok(key("read"), "task_get", { taskId: "T4" })).task).toMatchObject({ modelName: "Sonnet 4.6", effort: "high" });
  expect((await k.ok(key("read"), "task_get", { taskId: "T6" })).task.effort).toBeUndefined();
  const rows = await k.ok(key("read"), "agents_list", { endedSince: AT });
  type Row = { laneId: string; model?: string; modelName?: string; effort?: string };
  const shown = Object.fromEntries(rows.agents.filter((a: { taskId?: string }) => a.taskId).map((a: Row) => [a.laneId, [a.model, a.modelName, a.effort]]));
  expect(shown).toEqual({
    // Ran: its stored execution's, even when not live.
    T1: ["claude-opus-5-5", "Opus 5.5", "medium"],
    // Not launched: the profile's model and level as its model runs it (Sonnet 4.6 has no xhigh: high).
    T2: ["claude-sonnet-4-6", "Sonnet 4.6", "high"],
    // Never ran: no level is made up for it.
    T3: [undefined, "Sonnet 4.6", undefined],
    T4: ["claude-sonnet-4-6", "Sonnet 4.6", "high"],
    // A model that takes no level shows none, queued or run, its id telling the apps why.
    T5: ["claude-haiku-4-5-20251001", "Haiku 4.5", undefined],
    T6: ["claude-haiku-4-5-20251001", "Haiku 4.5", undefined],
    // Ran without reporting a model: nothing from today's profile.
    T7: [undefined, undefined, undefined],
  });
});

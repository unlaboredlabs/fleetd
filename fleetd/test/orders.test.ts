// The board join (phase.rs's tests), and orders_board, order_get and
// agents_list over a hub's rows.
import { expect, test } from "bun:test";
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

import { afterEach, expect, test } from "bun:test";
import { githubApps } from "../src/hub/github_app/index.ts";
import { CAP_ORDER_ENV } from "../src/hub/github_app/sessions.ts";
import { LeadCalls, leadCalls, type LeadCall } from "../src/hub/lead_calls/index.ts";
import { readWorkstream } from "../src/hub/leads/records.ts";
import { link } from "../src/hub/link/index.ts";
import { slots } from "../src/hub/slots/index.ts";
import { events } from "../src/hub/store/events.ts";
import { registerLeadCalls } from "../src/hub/tasks/calls.ts";
import { Tasks } from "../src/hub/tasks/index.ts";
import { hubTaskPorts, PortError } from "../src/hub/tasks/ports.ts";
import { newCallId } from "../src/shared/lead_once.ts";
import { CAP_REPO_ACCESS } from "../src/shared/node_link.ts";
import { turnFor } from "./lead-input.ts";
import { FakePorts, GIB, launchNode, until } from "./tasks-kit.ts";
import { kit, project, workstream } from "./work-kit.ts";

const bot = { machineId: "devbox", projectId: "shop" };
let cleanup: () => void;
afterEach(() => cleanup());

function setup() {
  const { hub, clock } = kit();
  cleanup = () => { hub.shutdown.abort(); hub.db.close(); };
  const { workspaceRoot } = project(hub, bot);
  const { workstreamId } = workstream(hub, bot, "Report");
  turnFor(hub, bot);
  slots(hub).observeMachine(bot.machineId, "devbox", { cpus: 16, load1: 0.5, memTotalBytes: 32 * GIB });
  const ports = new FakePorts();
  ports.link(bot.machineId);
  ports.workstreamOf = (id) => readWorkstream(hub.db.conn, id);
  const tasks = hub.area("tasks", () => new Tasks(hub, ports));
  registerLeadCalls(hub);
  const spawn = { op: "task_spawn", kind: "read", workstreamId, title: "Report", prompt: "Check the report" } as const;
  const call = (call: LeadCall = spawn) => leadCalls(hub).answer(bot.machineId, {
    id: crypto.randomUUID(), callId: newCallId(1, crypto.randomUUID()), cwd: workspaceRoot, call, threadId: "th-lead",
  });
  return { hub, workspaceRoot, tasks, clock, ports, spawn, call };
}

test("a hub restart recovers an automatic resend only when the spawn was committed", async () => {
  const { hub, workspaceRoot, tasks, ports, spawn } = setup();
  const frame = { id: "first", callId: newCallId(1, crypto.randomUUID()), cwd: workspaceRoot, threadId: "th-lead", call: spawn };
  const original = leadCalls(hub);
  const task = { taskId: "T1", state: "running" };
  expect(await original.answer(bot.machineId, frame)).toMatchObject({ result: { task } });
  const fresh = new LeadCalls(hub);
  fresh.register(spawn.op, original.handler(spawn.op)!);
  const resend = { ...frame, id: "retry", resent: true };
  expect(await fresh.answer(bot.machineId, resend)).toMatchObject({ id: "retry", result: { task, next: expect.stringContaining("already") } });
  const unmatched = { ...resend, callId: newCallId(1, crypto.randomUUID()), call: { ...spawn, title: "Missing" } };
  expect(await fresh.answer(bot.machineId, unmatched)).toMatchObject({ error: { code: "machine_offline", message: expect.stringContaining("can't tell") } });
  expect(tasks.list({ projectRef: bot, limit: 10 })).toHaveLength(1);
  expect(ports.launches).toHaveLength(1);
});

test("a node lost during launch leaves one queued agent, even when the lead retries with a new call id", async () => {
  const { tasks, ports, call } = setup();
  const launch = ports.launch;
  ports.launch = async (machine) => {
    ports.launch = launch;
    ports.connected.delete(machine);
    throw PortError.offline(machine);
  };
  const queued = { taskId: "T1", state: "queued", queuedReason: expect.stringContaining("offline") };
  expect(await call()).toMatchObject({ result: { task: queued } });
  expect(await call()).toMatchObject({ result: { task: queued, next: expect.stringContaining("already") } });
  ports.link(bot.machineId);
  await until(() => tasks.get("T1")?.state === "running");
  expect(await call()).toMatchObject({ result: { task: { taskId: "T1", state: "running" } } });
  expect(tasks.list({ projectRef: bot, limit: 10 })).toHaveLength(1);
  expect(ports.launches).toHaveLength(1);
});

test.each(["before", "during"])("a writer waits for a node lost %s GitHub token delivery, but fails on a refused token", async (when) => {
  const { hub, tasks, ports, spawn, call } = setup();
  const machine = { machineId: bot.machineId, boxPubKey: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64") };
  hub.db.conn.query("INSERT INTO machines (machine_id, data) VALUES (?, ?)").run(bot.machineId, JSON.stringify(machine));
  hub.db.conn.query("INSERT INTO work_projects (machine_id, project_id, repo_key, base, updated_ms) VALUES (?, ?, 'github.com/acme/shop', 'main', 0)")
    .run(bot.machineId, bot.projectId);
  const apps = githubApps(hub);
  apps.reaches = () => true;
  let first = true;
  apps.installationToken = async () => {
    if (first && when === "before") ports.connected.delete(bot.machineId);
    first = false;
    return { token: "test", expiresMs: hub.clock.now() + 3_600_000 };
  };
  const launches = launchNode(hub, bot.machineId);
  const node = link(hub);
  const can = node.can;
  node.can = (machine, cap) => cap === CAP_ORDER_ENV ? ports.isConnected(machine) : can(machine, cap);
  if (when === "during") {
    const detach = node.commands.attach(bot.machineId, 1, () => {
      ports.connected.delete(bot.machineId);
      detach();
      return true;
    });
  }
  ports.launch = hubTaskPorts(hub).launch;
  const write = { ...spawn, kind: "write" } as const;
  expect(await call(write)).toMatchObject({ result: { task: { state: "queued", queuedReason: expect.stringContaining("offline") } } });
  expect(launches).toHaveLength(0);
  const started = new Promise<void>((resolve) => {
    const unsubscribe = events(hub).subscribe((event) => {
      if (event.type !== "task.started" && event.type !== "task.failed") return;
      unsubscribe();
      resolve();
    });
  });
  node.commands.deliverSecret = async () => ({ t: "secret_result", id: "1", fingerprint: "kept" });
  ports.link(bot.machineId);
  await started;
  expect(tasks.get("T1")?.state).toBe("running");
  node.commands.deliverSecret = async () => ({ t: "secret_result", id: "2", error: "refused" });
  await call({ ...write, title: "Another writer" });
  expect(tasks.get("T2")).toMatchObject({ state: "failed", result: { tail: expect.stringContaining("didn't keep the GitHub token: refused") } });
  expect(launches).toHaveLength(1);
});

test.each([true, false])("a read task and a review task start on a read token of their own, a writer on the order's (node knows read tokens: %p)", async (knows) => {
  const { hub, ports, spawn, call } = setup();
  const machine = { machineId: bot.machineId, boxPubKey: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64") };
  hub.db.conn.query("INSERT INTO machines (machine_id, data) VALUES (?, ?)").run(bot.machineId, JSON.stringify(machine));
  hub.db.conn.query("INSERT INTO work_projects (machine_id, project_id, repo_key, base, updated_ms) VALUES (?, ?, 'github.com/acme/shop', 'main', 0)")
    .run(bot.machineId, bot.projectId);
  const apps = githubApps(hub);
  apps.reaches = () => true;
  const asked: (string | undefined)[] = [];
  apps.installationToken = async (_repo, _margin, _scope, access) => {
    asked.push(access);
    return { token: `test-${access}`, expiresMs: hub.clock.now() + 3_600_000 };
  };
  const launches = launchNode(hub, bot.machineId);
  const node = link(hub);
  const can = node.can;
  node.can = (machine, cap) => cap === CAP_ORDER_ENV || (knows && cap === CAP_REPO_ACCESS) || can(machine, cap);
  node.lacks = (_machine, cap) => !knows && cap === CAP_REPO_ACCESS;
  const kept: string[] = [];
  node.commands.deliverSecret = async (_machine, frame) => {
    kept.push(`${frame.sink} ${frame.envName}`);
    return { t: "secret_result", id: "1", fingerprint: `kept-${kept.length}` };
  };
  ports.launch = hubTaskPorts(hub).launch;
  expect(await call(spawn)).toMatchObject({ result: { task: { taskId: "T1", state: "running" } } });
  expect(await call({ ...spawn, kind: "review", title: "Review", pr: "https://github.com/acme/shop/pull/7" } as never)).toMatchObject({ result: { task: { taskId: "T2", state: "running" } } });
  expect(await call({ ...spawn, kind: "write", title: "Writer" })).toMatchObject({ result: { task: { taskId: "T3", state: "running" } } });
  expect(launches).toHaveLength(3);
  const order = `order:${bot.machineId}:${spawn.workstreamId}`;
  if (knows) {
    expect(asked).toEqual(["read", "read", "write"]);
    expect(kept).toEqual([`${order} FLEETD_READ_GH_TOKEN`, `${order} FLEETD_READ_GH_TOKEN`, `${order} GH_TOKEN`]);
    expect(launches.map((l) => l.repoAccess)).toEqual(["read", "read", undefined]);
  } else {
    // A node from before read tokens keeps one token an order, and its sessions read it as before.
    expect(asked).toEqual(["write", "write", "write"]);
    expect(kept).toEqual([`${order} GH_TOKEN`, `${order} GH_TOKEN`, `${order} GH_TOKEN`]);
    expect(launches.map((l) => l.repoAccess)).toEqual([undefined, undefined, undefined]);
  }
});

test("concurrent identical spawns share a task, but different arguments and later requests start new work", async () => {
  const { call, clock, ports, spawn } = setup();
  const replies = await Promise.all([call(), call()]);
  for (const reply of replies) expect(reply).toMatchObject({ result: { task: { taskId: "T1" } } });
  expect(await call({ ...spawn, prompt: "Check a different report" })).toMatchObject({ result: { task: { taskId: "T2" } } });
  expect(await call({ ...spawn, kind: "write" })).toMatchObject({ result: { task: { taskId: "T3" } } });
  clock.ms += 5 * 60_000 + 1;
  expect(await call()).toMatchObject({ result: { task: { taskId: "T4" } } });
  expect(ports.launches).toHaveLength(4);
});

import { afterEach, expect, test } from "bun:test";
import { LeadCalls, leadCalls, type LeadCall } from "../src/hub/lead_calls/index.ts";
import { readWorkstream } from "../src/hub/leads/records.ts";
import { slots } from "../src/hub/slots/index.ts";
import { registerLeadCalls } from "../src/hub/tasks/calls.ts";
import { Tasks } from "../src/hub/tasks/index.ts";
import { PortError } from "../src/hub/tasks/ports.ts";
import { newCallId } from "../src/shared/lead_once.ts";
import { turnFor } from "./lead-input.ts";
import { FakePorts, GIB, until } from "./tasks-kit.ts";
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

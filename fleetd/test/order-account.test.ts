// Existing orders keep their accounts. No real node, model, credentials or external service.
import { afterEach, expect, test } from "bun:test";
import { leadCalls, type LeadCall, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { registerLeadCalls as briefs } from "../src/hub/leads/calls.ts";
import { bindInput } from "../src/hub/leads/inputs.ts";
import { queuePorts } from "../src/hub/leads/seams.ts";
import { readWorkstream } from "../src/hub/leads/records.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { WriteQueue } from "../src/hub/queue/index.ts";
import { slots } from "../src/hub/slots/index.ts";
import { start as startSteering } from "../src/hub/steer/loops.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { leadCall, registerLeadCalls as taskCalls } from "../src/hub/tasks/calls.ts";
import { Tasks } from "../src/hub/tasks/index.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { registerLeadCalls as trainCalls } from "../src/hub/train/calls.ts";
import { trainArea } from "../src/hub/train/index.ts";
import type { Task } from "../src/shared/contracts.ts";
import { nodeTurn, turnFor } from "./lead-input.ts";
import { FakePorts, GIB } from "./tasks-kit.ts";
import { AT, key, kit, project, workstream } from "./work-kit.ts";

const bot = { machineId: "devbox", projectId: "shop" };
const thread = { machineId: bot.machineId, threadId: "th-lead" };
const ada = { personId: "p-ada", name: "Ada" };
const bo = { personId: "p-bo", name: "Bo" };
const device = (person: typeof ada) => key("operate", { human: true, name: person.name, person });
let cleanup: () => void;
afterEach(() => cleanup());

async function setup() {
  const k = kit();
  const { hub } = k;
  cleanup = () => { hub.shutdown.abort(); hub.db.close(); };
  const { workspaceRoot } = project(hub, bot);
  store(hub).machineUpsert({ machineId: bot.machineId, name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT });
  slots(hub).observeMachine(bot.machineId, "devbox", { cpus: 16, load1: 0.5, memTotalBytes: 32 * GIB });
  const ports = new FakePorts();
  ports.link(bot.machineId);
  ports.workstreamOf = (id) => readWorkstream(hub.db.conn, id);
  const tasks = hub.area("tasks", () => new Tasks(hub, ports));
  const sent: string[] = [];
  hub.area("write_queue", (h) => new WriteQueue(h, {
    isConnected: () => true,
    awaitLive: async () => {},
    sendWith: async (target) => { sent.push(target.threadId); return {}; },
  }));
  queuePorts(hub).isConnected = () => true;
  taskCalls(hub);
  briefs(hub);
  startSteering(hub);
  const call = (call: LeadCall, threadId = thread.threadId) => leadCalls(hub).answer(bot.machineId, { id: "test", cwd: workspaceRoot, call, threadId });
  const lead: LeadCaller = { agent: { kind: "lead" }, by: "lead:devbox/shop", projectRef: bot, threadId: thread.threadId };
  const open = () => workstreams(hub).open({ projectRef: bot, text: "Report", clientRequestId: crypto.randomUUID(), channel: "lead", by: lead.by }).workstreamId;
  const spawn = (workstreamId: string) => call({ op: "task_spawn", kind: "read", workstreamId, title: "Report", prompt: "Check the report" });
  turnFor(hub, bot, ada);
  const order = open();
  const launched = await spawn(order);
  if ("error" in launched) throw new Error(launched.error.message);
  const task = launched.result.task as Task;
  expect(task.state).toBe("running");
  const message = { op: "task_message", taskId: task.taskId, message: "Update the report" } as const;
  const direct = { target: { taskId: task.taskId }, text: message.message, clientRequestId: "update" };
  return { ...k, callLead: call, ports, tasks, sent, lead, task, order, open, spawn, message, direct };
}

const refused = { error: { code: "forbidden", fix: expect.stringContaining("new order") } };

test("a new request cannot launch, rebrief, or steer another person's agents; reads and a fresh order still work", async () => {
  const k = await setup();
  turnFor(k.hub, bot, bo);
  expect(await k.spawn(k.order)).toMatchObject(refused);
  const brief = { goal: "Report", why: "Review", constraints: [], pointers: [], doneWhen: ["Ready"] };
  expect(await k.callLead({ op: "brief_create", workstreamId: k.order, brief })).toMatchObject(refused);
  expect(await k.callLead(k.message)).toMatchObject(refused);
  await expect(leadCall(k.hub, k.tasks, k.lead, k.message)).rejects.toMatchObject({ code: "forbidden" });
  expect(await k.callLead({ op: "task_list", taskId: k.task.taskId })).toMatchObject({ result: { tasks: [{ taskId: k.task.taskId }] } });
  expect(k.ports.launches).toHaveLength(1);
  expect(k.ports.sends).toHaveLength(0);
  expect(k.sent).toEqual([]);
  expect(k.hub.db.all("SELECT 1 FROM workstreams")).toHaveLength(1);
  expect(readWorkstream(k.hub.db.conn, k.order)?.startedBy).toEqual(ada);
  const mine = k.open();
  expect(await k.spawn(mine)).toMatchObject({ result: { task: { workstreamId: mine } } });
  expect(readWorkstream(k.hub.db.conn, mine)?.startedBy).toEqual(bo);
});

test("a direct steer is checked before delivery, queuing or waking an ended task", async () => {
  const k = await setup();
  expect(await k.refused(device(bo), "steer_send", k.direct)).toBe("forbidden");
  const wake = { target: k.task.threadRef!, schedule: { kind: "every", everySec: 60 }, message: "Check the report", clientRequestId: "later" };
  expect(await k.refused(device(bo), "wake_set", wake)).toBe("forbidden");
  expect(await k.ok(device(ada), "wake_set", wake)).toHaveProperty("wakeId");
  expect(k.sent).toEqual([]);
  await k.ok(device(ada), "steer_send", k.direct);
  expect(k.sent).toEqual([k.task.threadRef!.threadId]);
  TaskRecords.put(k.hub.db.conn, { task: { ...k.task, state: "done" } });
  expect(await k.refused(device(bo), "steer_send", { ...k.direct, clientRequestId: "continue" })).toBe("forbidden");
  expect(k.hub.db.all("SELECT 1 FROM steers")).toHaveLength(1);
});

test("only a matching trusted continuation can use a personal order without its starter's chat", async () => {
  const k = await setup();
  const shared = workstream(k.hub, bot, "Shared").workstreamId;
  nodeTurn(k.hub, thread, ["missing"]);
  expect(await k.spawn(k.order)).toMatchObject(refused);
  for (const id of [shared, k.order]) {
    bindInput(k.hub, bot, thread, id, { kind: "order", workstreamId: id });
    nodeTurn(k.hub, thread, [id]);
    if (id === shared) expect(await k.callLead(k.message)).toMatchObject(refused);
    else expect(await k.callLead(k.message)).toHaveProperty("result");
  }
  expect(k.sent).toEqual([k.task.threadRef!.threadId]);
  turnFor(k.hub, bot, bo);
  expect(await k.spawn(shared)).toHaveProperty("result");
  turnFor(k.hub, bot, ada);
  expect(await k.spawn(k.order)).toHaveProperty("result");
});

test("agents can collaborate within an account and on shared work without steering a different person's task", async () => {
  const k = await setup();
  const another = async (order: string) => {
    const response = await k.spawn(order);
    if ("error" in response) throw new Error(response.error.message);
    return response.result.task as Task;
  };
  const peer = await another(k.order);
  const shared = await another(workstream(k.hub, bot, "Shared").workstreamId);
  turnFor(k.hub, bot, bo);
  const distinct = await another(k.open());
  const dm = (from: Task, to: Task) => k.callLead({ op: "agent_message", to: [to.taskId], text: "Review the report" }, from.threadRef!.threadId);
  expect(await dm(peer, k.task)).toMatchObject({ result: { to: [{ outcome: "delivered" }] } });
  expect(await dm(distinct, shared)).toMatchObject({ result: { to: [{ outcome: "delivered" }] } });
  expect(await dm(distinct, k.task)).toMatchObject({ result: { to: [{ outcome: "refused" }] } });
  expect(k.sent).toEqual([k.task.threadRef!.threadId, shared.threadRef!.threadId]);
});

test("a lead cannot select a different person's order or writer for a new review", async () => {
  const k = await setup();
  trainCalls(k.hub);
  let enqueued = false;
  trainArea(k.hub).train.enqueue = async () => { enqueued = true; throw new Error("unexpected enqueue"); };
  turnFor(k.hub, bot, bo);
  const review = { op: "change_enqueue", prUrl: "https://github.com/devbox/shop/pull/1" } as const;
  expect(await k.callLead({ ...review, workstreamId: k.order })).toMatchObject(refused);
  expect(await k.callLead({ ...review, taskId: k.task.taskId })).toMatchObject(refused);
  expect(enqueued).toBe(false);
});

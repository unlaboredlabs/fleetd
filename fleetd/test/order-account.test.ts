// Existing orders keep their accounts. No real node, model, credentials or external service.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { migrate } from "../src/hub/store/migrations.ts";
import { leadCalls, type LeadCall, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { registerLeadCalls as briefs } from "../src/hub/leads/calls.ts";
import { requireLeadForAdmin } from "../src/hub/api/bot_admin.ts";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { approvals } from "../src/hub/approvals/index.ts";
import { chat } from "../src/hub/chat/index.ts";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { registerLeadCalls as approvalCalls } from "../src/hub/approvals/lead_calls.ts";
import { storeHub } from "../src/hub/approvals/wire.ts";
import { executors } from "../src/hub/executor/index.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { bindInput, chatInput, type LeadInput, leadOrigin, requester } from "../src/hub/leads/inputs.ts";
import { idleLine } from "../src/hub/leads/digest.ts";
import { LeadWakes } from "../src/hub/leads/lead_wakes.ts";
import { trainArea } from "../src/hub/train/index.ts";
import { scheduledPass } from "../src/hub/train/scheduled.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { standing } from "../src/hub/project_lead/checker_turn.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import { queuePorts } from "../src/hub/leads/seams.ts";
import { LeadRecords, readWorkstream } from "../src/hub/leads/records.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { WriteQueue } from "../src/hub/queue/index.ts";
import { slots } from "../src/hub/slots/index.ts";
import { start as startSteering } from "../src/hub/steer/loops.ts";
import { steerTasks, takeHeld } from "../src/hub/steer/index.ts";
import { wakes } from "../src/hub/wakes/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { leadCall, registerLeadCalls as taskCalls } from "../src/hub/tasks/calls.ts";
import { Tasks } from "../src/hub/tasks/index.ts";
import { hubTaskPorts } from "../src/hub/tasks/ports.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { registerLeadCalls as trainCalls } from "../src/hub/train/calls.ts";
import type { Task } from "../src/shared/contracts.ts";
import { settle } from "../src/node/sessions/state.ts";
import type { MachineEvent, SessionSummary } from "../src/shared/sessions.ts";
import { answering, nodeTurn, turnFor } from "./lead-input.ts";
import { FakePorts, GIB } from "./tasks-kit.ts";
import { AT, key, kit, project, workstream } from "./work-kit.ts";

const bot = { machineId: "devbox", projectId: "shop" };
const thread = { machineId: bot.machineId, threadId: "th-lead" };
const ada = { personId: "p-ada", name: "Ada" };
const bo = { personId: "p-bo", name: "Bo" };
const device = (person: typeof ada) => key("operate", { human: true, name: person.name, person });
let cleanup: (() => void) | undefined;
afterEach(() => { cleanup?.(); cleanup = undefined; });

async function setup(kind: "read" | "write" = "read") {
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
  const queue = hub.area("write_queue", (h) => new WriteQueue(h, {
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
  const spawn = (workstreamId: string) => call({ op: "task_spawn", kind, workstreamId, title: "Report", prompt: "Check the report" });
  turnFor(hub, bot, ada);
  const order = open();
  const launched = await spawn(order);
  if ("error" in launched) throw new Error(launched.error.message);
  const task = launched.result.task as Task;
  expect(task.state).toBe("running");
  const message = { op: "task_message", taskId: task.taskId, message: "Update the report" } as const;
  const direct = { target: { taskId: task.taskId }, text: message.message, clientRequestId: "update" };
  return { ...k, callLead: call, ports, tasks, sent, lead, task, order, open, spawn, message, direct, queue, workspaceRoot };
}

const refused = { error: { code: "forbidden" } };

const held = { sealedOn: [{ machineId: bot.machineId, fingerprint: "ab12cd34" }], updatedAt: AT, updatedBy: ada };

async function sharedOrder() {
  const k = await setup();
  const shared = workstream(k.hub, bot, "Shared").workstreamId;
  const accounts = new ClaudeAccountStore(k.hub.db);
  turnFor(k.hub, bot, bo);
  k.hub.db.conn.query("UPDATE people SET role = 'member' WHERE person_id = ?").run(bo.personId);
  accounts.setSettings({ membersUseHubApi: false });
  const scheduled = () => {
    bindInput(k.hub, bot, thread, "scheduled", { kind: "order", workstreamId: shared });
    nodeTurn(k.hub, thread, ["scheduled"]);
  };
  return { ...k, shared, accounts, scheduled };
}

async function sharedTask() {
  const k = await sharedOrder();
  k.scheduled();
  const response = await k.spawn(k.shared);
  if ("error" in response) throw new Error(response.error.message);
  const task = response.result.task as Task;
  const thread = task.threadRef!;
  turnFor(k.hub, bot, bo);
  return { ...k, task, thread, direct: { ...k.direct, target: { taskId: task.taskId } } };
}

test("shared machine-login tasks remain available to an administrator when a member has a plan", async () => {
  const k = await sharedTask();
  k.accounts.putSubscription(bo.personId, { sealedOn: held.sealedOn, connectedAt: AT });
  expect(k.accounts.setup().runsOn({ hub: true })).toEqual({ kind: "machine_login" });
  expect(await k.spawn(k.shared)).toMatchObject(refused);
  turnFor(k.hub, bot, ada);
  expect(await k.spawn(k.shared)).toHaveProperty("result");
  await k.ok(device(ada), "steer_send", k.direct);
  expect(k.sent).toEqual([k.thread.threadId]);
});

function beforeFunding() {
  const db = new Database(":memory:");
  const index = MIGRATIONS.findIndex(m => m.name.endsWith("_task_funding"));
  migrate(db, MIGRATIONS.slice(0, index));
  db.run(`INSERT INTO workstreams (machine_id, project_id, state, data) VALUES
    ('devbox','shop','open','{}'), ('devbox','shop','open','{"startedBy":{"personId":"p-ada"}}')`);
  db.run(`INSERT INTO tasks (machine_id,project_id,workstream_id,state,thread_id,pending_message,data) VALUES
    ('devbox','shop','W1','queued',NULL,NULL,'{}'),('devbox','shop','W1','queued','th1','Report','{}'),
    ('devbox','shop','W2','queued',NULL,NULL,'{}'),('devbox','shop','W1','queued','th2',NULL,'{}'),
    ('devbox','shop','W1','queued',NULL,NULL,'{"kind":"review"}')`);
  db.run("INSERT INTO review_tasks (task_id, change_id, role, patch_id) VALUES ('T5','change','reviewer','patch')");
  return db;
}

test("upgrade marks pending shared starts including reviewers, not personal orders or automatic resumptions", () => {
  const db = beforeFunding();
  migrate(db, MIGRATIONS);
  expect(db.query<{ funding_requesters: string | null }, []>("SELECT funding_requesters FROM tasks ORDER BY n").all().map(row => row.funding_requesters))
    .toEqual(["[null]", "[null]", null, null, "[null]"]);
  db.close();
});

test("upgrade recovers human wake owners and checks unsent one-shot writes even after the schedule ended", () => {
  const db = beforeFunding();
  db.run("INSERT INTO task_threads (machine_id,thread_id,n) VALUES ('devbox','th1',2)");
  db.run(`INSERT INTO people (person_id,name,role,created_ms) VALUES ('p-ada','Ada','admin',0)`);
  db.run(`INSERT INTO agent_keys (key_id,hash,prefix,name,grants,created_ms,kind,person_id)
    VALUES ('device','fixture','','devbox','[]',0,'human','p-ada')`);
  db.run(`INSERT INTO wakes (wake_id,created_by,client_request_id,machine_id,thread_id,state,data) VALUES
    ('repeat','device','repeat','devbox','th1','active','{"once":false}'),
    ('once','unknown','once','devbox','th2','done','{}'), ('past','unknown','past','devbox','th1','done','{}')`);
  db.run(`INSERT INTO queued_writes (machine_id,thread_id,client_request_id,message,wake_id,queued_ms,expires_ms)
    VALUES ('devbox','th2','queued','Check','once',0,1000)`);
  migrate(db, MIGRATIONS);
  expect(db.query<{ funding_requesters: string | null }, []>("SELECT funding_requesters FROM wakes ORDER BY wake_id").all().map(row => row.funding_requesters))
    .toEqual(["[null]", null, JSON.stringify([ada.personId])]);
  db.close();
});

test("a shared steer carries its funding restriction, not personal authority, into a batched lead follow-up", async () => {
  const k = await sharedTask();
  k.accounts.putOpenaiKey({ ...held, endpoint: "https://devbox.test/v1" });
  const profile = profiles(k.hub).create({ name: "reports", model: "gpt-6.3-astra", effort: "high", default: false }, AT);
  const { flush } = dispatch(k);
  await k.ok(device(bo), "steer_send", k.direct);
  await flush({ kind: "line", line: "task_result", workstreamId: k.shared, text: "Report" });
  expect(await k.spawn(k.shared)).toHaveProperty("result");
  k.ports.spawnProfile = () => profile.name;
  expect(await k.spawn(k.shared)).toMatchObject(refused);
  await k.ok(device(ada), "steer_send", k.direct);
  await flush();
  expect(await k.spawn(k.shared)).toHaveProperty("result");
});

for (const mix of ["member first", "member last", "other result"]) {
  test(`a mixed shared turn checks every sender whichever order is selected: ${mix}`, async () => {
    const k = await sharedTask();
    const other = workstream(k.hub, bot, "Other").workstreamId;
    const response = await k.spawn(other);
    if ("error" in response) throw new Error(response.error.message);
    const task = response.result.task as Task;
    k.accounts.putOpenaiKey({ ...held, endpoint: "https://devbox.test/v1" });
    const profile = profiles(k.hub).create({ name: "reports", model: "gpt-6.3-astra", effort: "high", default: false }, AT);
    k.ports.spawnProfile = () => profile.name;
    const { flush } = dispatch(k);
    const admin = () => k.ok(device(ada), "steer_send", { ...k.direct, target: { taskId: task.taskId } });
    if (mix === "member last") await admin();
    await k.ok(device(bo), "steer_send", k.direct);
    if (mix === "member first") await admin();
    const result = { kind: "line", line: "task_result", workstreamId: other, text: "Report" } as const;
    if (mix === "other result") await flush(result);
    else await flush();
    expect(await k.spawn(k.shared)).toMatchObject(refused);
    expect(await k.spawn(other)).toMatchObject(refused);
    await flush(result, { ...result, workstreamId: k.shared });
    expect(await k.spawn(other)).toHaveProperty("result");
  });
}

test("legacy shared background continuations cannot stand in for identified automatic work", async () => {
  const k = await sharedTask();
  k.accounts.putHubApi(held);
  bindInput(k.hub, bot, thread, "legacy", { kind: "background", continuations: [k.shared] });
  nodeTurn(k.hub, thread, ["legacy"]);
  expect(await k.spawn(k.shared)).toMatchObject(refused);
  k.scheduled();
  expect(await k.spawn(k.shared)).toHaveProperty("result");
});

test("a local shell has no workspace identity to spend on a shared task", async () => {
  const k = await sharedTask();
  k.accounts.putHubApi(held);
  k.accounts.setThreadAccount(bot.machineId, k.thread.threadId, { kind: "hub" });
  turnFor(k.hub, bot, ada);
  const shell = (call: LeadCall) => leadCalls(k.hub).answer(bot.machineId, { id: "local", cwd: k.workspaceRoot, call });
  expect(await shell({ op: "task_spawn", workstreamId: k.shared, kind: "read", prompt: "Check", title: "Check" })).toMatchObject(refused);
  expect(await shell({ ...k.message, taskId: k.task.taskId })).toMatchObject(refused);
});

test("offline shared steers and scheduled wakes recheck funding before dispatch", async () => {
  const k = await sharedTask();
  k.accounts.putHubApi(held);
  k.accounts.setThreadAccount(bot.machineId, k.thread.threadId, { kind: "hub" });
  k.accounts.setSettings({ membersUseHubApi: true });
  k.queue.stop();
  k.queue.writer.isConnected = () => false;
  const wake = { target: k.thread, schedule: { kind: "every", everySec: 60 }, message: "Check", clientRequestId: "later" };
  for (const sender of [ada, bo]) {
    await k.ok(device(sender), "steer_send", k.direct);
    await k.ok(device(sender), "wake_set", wake);
  }
  k.accounts.setSettings({ membersUseHubApi: false });
  k.queue.writer.isConnected = () => true;
  const restarted = new WriteQueue(k.hub, k.queue.writer);
  await restarted["flush"](bot.machineId);
  expect(k.sent).toHaveLength(1);
  k.clock.ms += 60_000;
  queuePorts(k.hub).send = restarted.send.bind(restarted);
  for (const item of wakes(k.hub).list({})) await wakes(k.hub)["fire"](item, 0, false);
  expect(k.sent).toHaveLength(2);
});

test("withdrawing one held shared steer removes only that requester's funding constraint", async () => {
  const k = await sharedTask();
  k.accounts.putHubApi(held);
  k.accounts.setThreadAccount(bot.machineId, k.thread.threadId, { kind: "hub" });
  k.accounts.setSettings({ membersUseHubApi: true });
  TaskRecords.put(k.hub.db.conn, { task: { ...k.task, state: "done" } });
  k.ports.usagePaused = "Paused";
  steerTasks(k.hub).message = async (...args) => { await k.tasks.message(...args); };
  steerTasks(k.hub).takeBack = k.tasks.takeBack.bind(k.tasks);
  k.ports.takeHeld = (...args) => takeHeld(k.hub, ...args);
  await k.ok(device(ada), "steer_send", { ...k.direct, text: "Keep me" });
  const member = await k.ok(device(bo), "steer_send", k.direct);
  await k.ok(device(bo), "steer_withdraw", { steerId: member.id });
  k.accounts.setSettings({ membersUseHubApi: false });
  k.ports.usagePaused = undefined;
  await k.tasks["retryQueue"]();
  await k.tasks.startsRecorded();
  expect(k.ports.sends).toHaveLength(1);
  expect(k.ports.sends[0]!.message).toContain("Keep me");
  expect(k.ports.sends[0]!.message).not.toContain(k.direct.text);
});

test("shared tasks respect the resolved provider and keep scheduled work and reads available", async () => {
  const k = await sharedOrder();
  k.accounts.putOpenaiKey({ ...held, endpoint: "https://devbox.test/v1" });
  const profile = profiles(k.hub).create({ name: "reports", model: "gpt-6.3-astra", effort: "high", default: false }, AT);
  expect(await k.spawn(k.shared)).toHaveProperty("result");
  k.ports.spawnProfile = () => profile.name;
  expect(await k.spawn(k.shared)).toMatchObject(refused);
  expect(await k.callLead({ op: "task_list", workstreamId: k.shared })).toHaveProperty("result");
  nodeTurn(k.hub, thread, ["unknown"]);
  expect(await k.spawn(k.shared)).toMatchObject(refused);
  expect(k.ports.launches).toHaveLength(2);
  k.scheduled();
  expect(await k.spawn(k.shared)).toHaveProperty("result");
  turnFor(k.hub, bot, ada);
  expect(await k.spawn(k.shared)).toHaveProperty("result");
  turnFor(k.hub, bot, bo);
  k.accounts.setSettings({ membersUseHubApi: true });
  expect(await k.spawn(k.shared)).toHaveProperty("result");
  expect(readWorkstream(k.hub.db.conn, k.shared)?.startedBy).toBeUndefined();
});

test("shared tasks cannot use the owner's fallback for another person, including direct sends to that thread", async () => {
  const k = await sharedOrder();
  k.accounts.putSubscription(ada.personId, { sealedOn: held.sealedOn, connectedAt: AT });
  k.accounts.putSubscription(bo.personId, { sealedOn: held.sealedOn, connectedAt: AT });
  expect(await k.spawn(k.shared)).toMatchObject(refused);
  turnFor(k.hub, bot, ada);
  const response = await k.spawn(k.shared);
  if ("error" in response) throw new Error(response.error.message);
  const task = response.result.task as Task;
  k.accounts.setThreadAccount(bot.machineId, task.threadRef!.threadId, { kind: "person", personId: ada.personId });
  k.accounts.putHubApi(held);
  k.accounts.setSettings({ membersUseHubApi: true });
  turnFor(k.hub, bot, bo);
  expect(await k.callLead({ ...k.message, taskId: task.taskId })).toMatchObject(refused);
  expect(await k.refused(device(bo), "steer_send", { ...k.direct, target: { taskId: task.taskId } })).toBe("forbidden");
  expect(await k.refused(device(bo), "wake_set", { target: task.threadRef, schedule: { kind: "every", everySec: 60 }, message: "Check the report", clientRequestId: "later" })).toBe("forbidden");
  expect(k.sent).toEqual([]);
  k.scheduled();
  expect(await k.callLead({ ...k.message, taskId: task.taskId })).toHaveProperty("result");
});

test("a delayed shared task rechecks its requester after restart, not the current lead turn", async () => {
  const k = await sharedOrder();
  k.accounts.putHubApi(held);
  k.accounts.setSettings({ membersUseHubApi: true });
  k.ports.pausedWhy = "Paused new agents";
  const response = await k.spawn(k.shared);
  if ("error" in response) throw new Error(response.error.message);
  const task = response.result.task as Task;
  expect(task.state).toBe("queued");
  k.scheduled();
  expect(await k.spawn(k.shared)).toMatchObject({ result: { task: { state: "queued" } } });
  k.accounts.setSettings({ membersUseHubApi: false });
  turnFor(k.hub, bot, ada);
  k.ports.pausedWhy = undefined;
  const restarted = new Tasks(k.hub, k.ports);
  await restarted["retryQueue"]();
  await restarted.startsRecorded();
  expect(restarted.get(task.taskId)?.state).toBe("failed");
  expect(k.ports.launches).toHaveLength(2);
});

test("a delayed shared task message cannot borrow an earlier sender's access", async () => {
  const k = await sharedOrder();
  k.accounts.putHubApi(held);
  k.accounts.setSettings({ membersUseHubApi: true });
  k.scheduled();
  const response = await k.spawn(k.shared);
  if ("error" in response) throw new Error(response.error.message);
  const task = response.result.task as Task;
  k.accounts.setThreadAccount(bot.machineId, task.threadRef!.threadId, { kind: "hub" });
  TaskRecords.put(k.hub.db.conn, { task: { ...task, state: "done" } });
  k.ports.usagePaused = "Paused";
  for (const sender of [ada, bo]) {
    turnFor(k.hub, bot, sender);
    await leadCall(k.hub, k.tasks, k.lead, { ...k.message, taskId: task.taskId });
    expect(k.tasks.get(task.taskId)?.state).toBe("queued");
  }
  k.accounts.setSettings({ membersUseHubApi: false });
  k.ports.usagePaused = undefined;
  await k.tasks["retryQueue"]();
  await k.tasks.startsRecorded();
  expect(k.ports.sends).toHaveLength(0);
  expect(k.tasks.get(task.taskId)?.state).toBe("failed");
});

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
  expect(await dm(peer, k.task)).toMatchObject({ result: { to: [{ outcome: "queued" }] } });
  expect(await dm(distinct, shared)).toMatchObject({ result: { to: [{ outcome: "queued" }] } });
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

function dispatch(k: Awaited<ReturnType<typeof setup>>) {
  const wakes = new LeadWakes(k.hub);
  const queued: Trigger[] = [];
  leadWakes(k.hub).trigger = (_r, t) => { queued.push(t); };
  leadWiring(k.hub).ports.send = async (target, _message, id) => {
    nodeTurn(k.hub, target, [sendRunId(target, id)]);
    return false;
  };
  const flush = async (...triggers: Trigger[]) => {
    k.clock.ms++;
    await wakes["flush"](bot, [...queued.splice(0), ...triggers]);
    expect(requester(k.hub, bot)).toBeUndefined();
    expect(() => requireLeadForAdmin(k.hub, bot, "automations")).toThrow("admins");
    expect(standing(k.hub, bot)).toEqual([]);
  };
  return { wakes, flush, queued };
}

async function linkedWriter() {
  const work = await setup("write");
  const { hub, clock, workspaceRoot } = work;
  const { flush } = dispatch(work);
  work.ports.wake = hubTaskPorts(hub).wake;
  const link = executors(hub);
  Reflect.deleteProperty(link, "tracked");
  Reflect.deleteProperty(link, "caughtUp");
  const machine = thread.machineId;
  const connect = (linkId: number) => link.attach(machine, {
    linkId,
    send: frame => queueMicrotask(() => link.handleFrame(machine, { t: "session_reply", id: frame.id, result: { ok: { kind: "done" } } })),
  });
  const close = cleanup;
  cleanup = () => { link.detach(machine); close?.(); };
  connect(1);
  await link.awaitLive(machine);
  let seq = 0;
  const push = (event: MachineEvent) => link.handleFrame(machine, { t: "machine_event", seq: event.type === "caught_up" ? seq : ++seq, at: AT, event });
  const barrier = () => new Promise<void>(resolve => {
    link.sinks.caughtUp = () => resolve();
    push({ type: "caught_up" });
  });
  const session: SessionSummary = {
    sessionId: thread.threadId, projectId: bot.projectId, title: "Lead", status: "idle", model: "test", effort: "low",
    runtimeMode: "full-access", createdAt: AT, updatedAt: AT,
  };
  const snapshot = () => push({ type: "snapshot", projects: [{ projectId: bot.projectId, title: "Shop", workspaceRoot, updatedAt: AT }], sessions: [{ ...session }] });
  snapshot();
  await barrier();
  const progress = (changes: Partial<SessionSummary> = {}) => push({ type: "session_updated", ...session, updatedAt: new Date(++clock.ms).toISOString(), ...changes });
  let ordinal = 0;
  leadWiring(hub).ports.send = async (target, _message, id) => {
    settle(session, [{ id: sendRunId(target, id), ordinal: ++ordinal, status: "running" }], new Date(clock.ms).toISOString());
    push({ type: "session_updated", ...session });
    await barrier();
    return false;
  };
  const ask = async () => {
    const result = await work.callLead({ op: "ask_lead", question: "Which table?" }, work.task.threadRef!.threadId);
    if ("error" in result) throw new Error(result.error.message);
    await flush();
    expect(leadOrigin(hub, bot)).toEqual({ kind: "order", workstreamId: work.order });
    return { ...work.message, answerTo: String(result.result.questionId) };
  };
  return { ...work, link, connect, session, flush, ask, progress, snapshot, barrier };
}

test("a timestamp in flight keeps the writer's fresh answer bound and commits it once before yielding", async () => {
  const work = await linkedWriter();
  const call = await work.ask();
  work.progress();
  expect(leadOrigin(work.hub, bot)).toEqual({ kind: "unknown" });
  const frame = { id: "first", cwd: work.workspaceRoot, threadId: thread.threadId, callId: `cli-1-${crypto.randomUUID()}`, call };
  const calls = leadCalls(work.hub);
  const answer = calls.answer(thread.machineId, frame);
  const rows = work.hub.db.all("SELECT answer_to FROM steers");
  const repeat = calls.answer(thread.machineId, { ...frame, id: "repeat", resent: true });
  const result = await answer;
  expect(result).toMatchObject({ result: { op: "task_message" } });
  expect(rows).toEqual([{ answer_to: call.answerTo }]);
  expect(await repeat).toEqual({ ...result, id: "repeat" });
  expect(work.tasks.askedAt(work.task.taskId)).toBeDefined();
  work.progress();
  expect(await work.callLead(call)).toMatchObject({ error: { code: "invalid" } });
  expect(work.sent).toEqual([work.task.threadRef!.threadId]);
});

test("only task_message keeps a review continuation through pending timestamps", async () => {
  const work = await linkedWriter();
  TaskRecords.put(work.hub.db.conn, { task: { ...work.task, state: "done" } });
  steerTasks(work.hub).message = async (...args) => { await work.tasks.message(...args); };
  work.ports.takeHeld = (...args) => takeHeld(work.hub, ...args);
  await work.flush({ kind: "line", line: "train", workstreamId: work.order, text: "Review needs attention" });
  work.progress();
  work.progress();
  const spawn = work.spawn(work.order);
  const message = work.callLead(work.message);
  expect(await spawn).toMatchObject(refused);
  expect(await message).toMatchObject({ result: { op: "task_message" } });
  expect(work.tasks.get(work.task.taskId)).toMatchObject({ state: "running", threadRef: work.task.threadRef, attempt: work.task.attempt + 1 });
  expect(work.ports.sends).toHaveLength(1);
  expect(await work.callLead(await work.ask())).toHaveProperty("result");
});

test("a restored summary cannot hide a changed contributor, queue, snapshot or session in the burst", async () => {
  const work = await linkedWriter();
  const call = await work.ask();
  const active = work.session.activeRunId!;
  const other = crypto.randomUUID();
  bindInput(work.hub, bot, thread, other, { kind: "steer", personId: bo.personId });
  const changes: Partial<SessionSummary>[] = [
    { turnRunIds: [active, other] }, { turnRunIds: [other] }, { turnRunIds: [] }, { turnInputsComplete: undefined },
    { activeRunId: other, turnRunIds: [other], latestRun: { id: other, ordinal: 2, status: "running" } },
    { activeRunStatus: "running", latestRun: { id: other, ordinal: 2, status: "queued" } },
    { latestRun: { ...work.session.latestRun!, status: "starting" } },
    { latestRun: { ...work.session.latestRun!, carriedRunIds: [other] } },
    { projectId: "elsewhere" }, { latestAssistantTail: "Still working" }, { updatedAt: "invalid" },
  ];
  for (const change of changes) {
    work.progress();
    work.progress(change);
    work.progress();
    expect(await work.callLead(call)).toMatchObject(refused);
    await work.barrier();
  }
  work.snapshot();
  work.progress();
  expect(await work.callLead(call)).toMatchObject(refused);
  await work.barrier();
  expect(work.sent).toEqual([]);
  expect(work.tasks.questions(work.task.taskId)).toHaveLength(1);
  work.tasks.answered(work.task.taskId, call.answerTo);
  work.progress();
  expect(await work.callLead(call)).toMatchObject({ error: { code: "invalid" } });
  expect(work.hub.db.all("SELECT 1 FROM steers")).toHaveLength(0);
});

test("a timestamp cannot supply a missing or conflicting binding, another order or a human requester", async () => {
  const work = await linkedWriter();
  const { hub, order, session } = work;
  const call = await work.ask();
  work.progress();
  bindInput(hub, bot, thread, session.activeRunId!, { kind: "steer", personId: ada.personId });
  expect(await work.callLead(call)).toMatchObject(refused);
  const other = workstream(hub, bot, "Other").workstreamId;
  const starter = chat(hub).add(bot, { author: "human", person: ada, text: "Continue", delivery: "turn" }).message;
  const inputs: (LeadInput | undefined)[] = [
    undefined, { kind: "order", workstreamId: other }, { kind: "background", continuations: [other, order] },
    { kind: "background", continuations: [order], funding: [ada.personId] },
    chatInput(starter), { kind: "steer", personId: ada.personId },
  ];
  for (const input of inputs) {
    const id = crypto.randomUUID();
    if (input) bindInput(hub, bot, thread, id, input);
    settle(session, [{ id, ordinal: 2, status: "running" }], new Date(work.clock.ms).toISOString());
    work.progress();
    await work.barrier();
    work.progress();
    expect(await work.callLead(call)).toMatchObject(refused);
    await work.barrier();
  }
  expect(work.sent).toEqual([]);
  expect(await work.callLead(call)).toHaveProperty("result");
});

test("an identical timestamp-only update still needs an authoritative single running input", async () => {
  const work = await linkedWriter();
  const call = await work.ask();
  const { hub, order, session } = work;
  const second = crypto.randomUUID();
  bindInput(hub, bot, thread, second, { kind: "order", workstreamId: order });
  const incomplete: Partial<SessionSummary>[] = [
    { turnInputsComplete: undefined }, { turnRunIds: [session.activeRunId!, second] },
    { latestRun: { id: second, ordinal: 2, status: "queued" }, activeRunStatus: "running" },
    { latestRun: { ...session.latestRun!, carriedRunIds: null } }, { projectId: "elsewhere" },
  ];
  for (const change of incomplete) {
    work.progress(change);
    await work.barrier();
    work.progress(change);
    expect(await work.callLead(call)).toMatchObject(refused);
    await work.barrier();
  }
  work.progress();
  await work.barrier();
  store(hub).checkoutUpsert(bot, thread.machineId, "another-checkout", "/other");
  work.progress();
  expect(await work.callLead(call)).toMatchObject(refused);
  store(hub).checkoutDelete(thread.machineId, "another-checkout");
  hub.db.conn.query("UPDATE people SET removed_ms = ? WHERE person_id = ?").run(work.clock.ms, ada.personId);
  work.progress();
  expect(await work.callLead(call)).toMatchObject(refused);
  expect(work.sent).toEqual([]);
});

test("a timestamp cannot cross a handoff, false caller, disconnect or unfinished replay", async () => {
  const work = await linkedWriter();
  const call = await work.ask();
  const records = new LeadRecords(work.hub.db);
  work.progress();
  const wrongThread = work.callLead(call, "other-thread");
  store(work.hub).checkoutUpsert(bot, "other-host", "other-shop", "/other");
  const wrongMachine = leadCalls(work.hub).answer("other-host", { id: "other", cwd: work.workspaceRoot, threadId: thread.threadId, call });
  records.leadSwitchSet(bot, "model");
  const moving = work.callLead(call);
  records.leadSwitchSet(bot, false);
  work.link.detach(thread.machineId);
  const offline = work.callLead(call);
  work.connect(2);
  await work.link.awaitLive(thread.machineId);
  work.progress();
  const replaying = work.callLead(call);
  await work.barrier();
  for (const result of await Promise.all([wrongThread, wrongMachine, moving, offline, replaying])) expect(result).toMatchObject(refused);
  expect(work.sent).toEqual([]);
  expect(await work.callLead(call)).toHaveProperty("result");
});

test("batched results continue only their own orders, not orders named in the text", async () => {
  const k = await setup();
  const other = k.open();
  turnFor(k.hub, bot, bo);
  const second = k.open();
  const { flush } = dispatch(k);
  await flush(
    { kind: "line", line: "task_result", workstreamId: k.order, text: `Compared with ${other}` },
    { kind: "line", line: "task_result", workstreamId: second, text: "Report ready" },
  );
  expect(await k.spawn(k.order)).toHaveProperty("result");
  expect(await k.spawn(second)).toHaveProperty("result");
  expect(await k.spawn(other)).toMatchObject(refused);
  await flush({ kind: "line", line: "train", text: `Update on ${k.order}` });
  expect(await k.callLead(k.message)).toMatchObject(refused);
});

test("a later failing commit wakes an idle fix once and the lead can start its writer", async () => {
  const work = await setup();
  const order = work.open();
  const { queued, flush } = dispatch(work);
  const { train } = trainArea(work.hub);
  const repo = "devbox/shop";
  train.sync.base = () => "main";
  train.records.putFixOrder(repo, "mobile", "a".repeat(40), order, work.clock.ms);
  const fail = async (id: number, sha: string, ...jobs: string[]) => {
    train.scheduledReads.clear();
    train.github.scheduledRuns = async () => [{ id, workflow_id: 1, head_sha: sha, conclusion: "failure", html_url: `https://github.com/${repo}/actions/runs/${id}`, updated_at: new Date(work.clock.ms).toISOString() }];
    train.github.runJobs = async () => jobs.map(name => ({ name, conclusion: "failure" }));
    await scheduledPass(train, repo, bot);
    for (const job of jobs) expect(train.records.fixOrderAt(repo, job, sha)).toBe(job === "desktop" ? work.order : order);
  };
  train.records.putFixOrder(repo, "desktop", "a".repeat(40), work.order, work.clock.ms);
  await fail(1, "b".repeat(40), "desktop", "mobile");
  expect(queued).toMatchObject([{ workstreamId: order, text: expect.stringContaining("mobile") }]);
  expect(queued[0]).not.toMatchObject({ text: expect.stringContaining("desktop") });
  await fail(2, "b".repeat(40), "mobile", "lint");
  expect(queued).toHaveLength(1);
  expect(queued).toMatchObject([{ kind: "line", line: "train", workstreamId: order }]);
  await flush({ kind: "line", line: "task_result", workstreamId: work.order, text: "Report ready" });
  expect(await work.callLead({ op: "task_spawn", kind: "write", workstreamId: order, title: "Fix mobile", prompt: "Fix the mobile failure" }))
    .toMatchObject({ result: { task: { workstreamId: order, state: "running" } } });
  await fail(3, "c".repeat(40), "mobile");
  expect(queued).toEqual([]);
});

test("a held quiet lookup does not prevent answering the waiting agent", async () => {
  const k = await setup();
  const { wakes, flush } = dispatch(k);
  wakes.trigger(bot, { kind: "line", line: "quiet", workstreamId: k.order, text: "PR found" });
  await flush({ kind: "line", line: "task_waiting", workstreamId: k.order, text: "Question" });
  expect(await k.callLead(k.message)).toHaveProperty("result");
  expect(k.sent).toEqual([k.task.threadRef!.threadId]);
});

test("the starter's steer, a settled approval and a train update carry only their typed local order", async () => {
  const k = await setup();
  const other = k.open();
  const { flush } = dispatch(k);
  await k.ok(device(ada), "steer_send", k.direct);
  await flush();
  expect(await k.callLead(k.message)).toHaveProperty("result");
  await storeHub(k.hub, async () => []).wakeRequest({
    projectRef: bot, requestId: "Q1", kind: "approval", state: "approved", text: "Report", createdAt: AT,
    permission: { threadId: k.task.threadRef!.threadId, requestId: "prompt", toolName: "Read", summary: "Report" },
  });
  await flush();
  expect(await k.spawn(k.order)).toHaveProperty("result");
  await new HubHost(k.hub).wakeLead(bot, `Check ${other}`, undefined, k.order);
  await flush();
  expect(await k.spawn(k.order)).toHaveProperty("result");
  expect(await k.spawn(other)).toMatchObject(refused);
});

function reviewing(k: Awaited<ReturnType<typeof setup>>) {
  trainCalls(k.hub);
  const { train } = trainArea(k.hub);
  const repo = "devbox/shop";
  const prUrl = `https://github.com/${repo}/pull/1`;
  train.records.create({ changeId: "", projectRef: bot, workstreamId: k.order, taskId: k.task.taskId, repo, prUrl, prNumber: 1,
    branch: "report", headSha: "a".repeat(40), state: "reviewing", reviews: [], createdAt: AT, updatedAt: AT });
  let resolved = 0;
  train.gate.resolved = async () => { resolved++; return undefined; };
  train.kick = () => {};
  return { repo, prUrl, resolved: () => resolved };
}

test("a URL-only enqueue checks the existing change before restarting review", async () => {
  const k = await setup();
  const { prUrl, resolved } = reviewing(k);
  const enqueue = { op: "change_enqueue", prUrl } as const;
  turnFor(k.hub, bot, bo);
  expect(await k.callLead(enqueue)).toMatchObject(refused);
  expect(await k.callLead({ ...enqueue, workstreamId: k.open() })).toMatchObject(refused);
  expect(resolved()).toBe(0);
  turnFor(k.hub, bot, ada);
  expect(await k.callLead(enqueue)).toHaveProperty("result");
  expect(resolved()).toBe(1);
});

test("a lead's review round checks the change's personal account before recording a choice", async () => {
  const k = await setup();
  const { repo } = reviewing(k);
  turnFor(k.hub, bot, bo);
  expect(await k.callLead({ op: "review_choose", repo, number: 1, choice: "round" })).toMatchObject(refused);
});

test("a request cannot nominate a different person's order, including through an order sink", async () => {
  const k = await setup();
  approvalCalls(k.hub);
  turnFor(k.hub, bot, bo);
  const gated = { op: "gated_run", workstreamId: k.order, class: "irreversible", argv: ["true"], reason: "Synthetic report" } as const;
  expect(await k.callLead(gated)).toMatchObject(refused);
  expect(await k.callLead({ op: "request_secret", sink: `order:devbox:${k.order}`, key: "report", text: "Synthetic report" })).toMatchObject(refused);
  expect(approvals(k.hub).listQuiet({})).toHaveLength(0);
  turnFor(k.hub, bot, ada);
  expect(await k.callLead(gated)).toMatchObject({ result: { requestId: "Q1" } });
});

test("a card's routing reference does not authorize an order continuation when settled", async () => {
  const k = await setup();
  const { flush } = dispatch(k);
  turnFor(k.hub, bot, bo);
  // An older request can name an order with no proof the issuing turn could act on it.
  const card = await approvals(k.hub).gatedRun(bot, {
    workstreamId: k.order, class: "irreversible", argv: ["true"], reason: "Synthetic report", timeoutSec: 60,
  });
  await k.ok(device(bo), "approval_answer", { requestId: card.requestId, decision: "deny", message: "No" });
  await flush();
  expect(await k.spawn(k.order)).toMatchObject(refused);
  const wake = storeHub(k.hub, async () => []);
  for (const result of [{}, { answeredByPerson: bo }]) {
    await wake.wakeRequest({ ...card, state: "ran", ...result });
    await flush();
    expect(await k.callLead(k.message)).toMatchObject(refused);
  }
  await wake.wakeRequest({ ...card, state: "ran", answeredByPerson: ada });
  await flush();
  expect(await k.spawn(k.order)).toHaveProperty("result");
});

test("a refused continuation keeps the approved order pending for its starter instead of asking anyone to resend it", async () => {
  const k = await setup();
  TaskRecords.put(k.hub.db.conn, { task: { ...k.task, state: "done" } });
  const { flush } = dispatch(k);
  const fix = async (outcome: Awaited<ReturnType<typeof k.spawn>>) => {
    expect(outcome).toMatchObject({ error: { code: "forbidden" } });
    return "error" in outcome ? outcome.error : undefined;
  };
  // The incident's wake: another bot's merge notice beside the idle reminder, neither carrying this order.
  await flush({ kind: "line", line: "train", text: "Merged in another bot" });
  const notice = await fix(await k.spawn(k.order));
  expect(notice?.message).toContain("wasn't started by the order's starter");
  expect(notice?.fix).toContain("stay as they are");
  expect(notice?.fix).not.toContain("Ask the starter");
  // The starter's own relay still runs on their account; a different person's turn is refused without recreating it.
  answering(k.hub, bot, chat(k.hub).add(bot, { author: "human", person: ada, client: "share", text: "Report data: 12, 19", delivery: "turn" }).message);
  expect(await k.spawn(k.order)).toMatchObject({ result: { task: { workstreamId: k.order } } });
  turnFor(k.hub, bot, bo);
  const other = await fix(await k.spawn(k.order));
  expect(other?.message).toContain("another person's");
  expect(other?.fix).toContain("never duplicate or reassign");
  // The starter's next message, about anything, continues the same order: no second order, no set phrase.
  answering(k.hub, bot, chat(k.hub).add(bot, { author: "human", person: ada, text: "How is the export going?", delivery: "turn" }).message);
  expect(await k.spawn(k.order)).toMatchObject({ result: { task: { workstreamId: k.order } } });
  expect(k.hub.db.all("SELECT 1 FROM workstreams")).toHaveLength(1);
});


test("the idle reminder skips an order whose agent the disk guard holds, and says when a personal order may start", async () => {
  const k = await setup();
  const brief = { goal: "Report", why: "Review", constraints: [], pointers: [], doneWhen: ["Ready"] };
  workstreams(k.hub).briefCreate(bot, k.order, brief);
  // The disk guard holds an agent queued before it claims a slot: the board's queued count doesn't see it.
  TaskRecords.put(k.hub.db.conn, { task: { ...k.task, state: "queued", queuedReason: "guard: disk low" } });
  const { flush } = dispatch(k);
  // The incident's wake: another bot's merge notice. An order opened in it is nobody's own.
  await flush({ kind: "line", line: "train", text: "Merged in another bot" });
  const shared = k.open();
  workstreams(k.hub).briefCreate(bot, shared, brief);
  expect(readWorkstream(k.hub.db.conn, shared)?.startedBy).toBeUndefined();
  const free = { running: 0, cap: 4, queued: 0, source: "project", idleSinceMs: 1, idleMinutes: 30 };
  leadWiring(k.hub).hooks.tasks = { digestLines: () => [], agents: () => free, cancel: async () => {}, leftovers: () => [] };
  const idle = () => new LeadWakes(k.hub).digest(bot).split("\n").find((line) => line.startsWith("Idle:"));
  expect(idle()).toContain("1 approved order is open");
  expect(idle()).not.toContain("own account");
  // A caller that passes no held orders (cloud before it adopts them) counts as before.
  const open = [readWorkstream(k.hub.db.conn, k.order)!, readWorkstream(k.hub.db.conn, shared)!];
  expect(idleLine(free, open, [], false)).toContain("2 approved orders are open");
  // Its agent ended: the personal order counts again, with when it may start, and this wake still can't start it.
  TaskRecords.put(k.hub.db.conn, { task: { ...k.task, state: "done" } });
  expect(idle()).toContain("2 approved orders are open");
  expect(idle()).toContain("1 of them runs on a person's own account");
  expect(await k.spawn(k.order)).toMatchObject(refused);
  expect(await k.spawn(shared)).toMatchObject({ result: { task: { workstreamId: shared } } });
});

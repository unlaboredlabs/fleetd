// An order's account is bound once, when it is approved; inside it, any wake may act on it. No real node, model,
// credentials or external service.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { migrate } from "../src/hub/store/migrations.ts";
import { leadCalls, type LeadCall, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { registerLeadCalls as briefs } from "../src/hub/leads/calls.ts";
import { requireLeadForAdmin } from "../src/hub/api/bot_admin.ts";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { chat } from "../src/hub/chat/index.ts";
import { ClaudeAccountStore, forTask, orderRefusal } from "../src/hub/claude_accounts/index.ts";
import { forLaunch, ModelAccountStore, PROVIDERS } from "../src/hub/model_accounts/index.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { bindInput, chatInput, requester } from "../src/hub/leads/inputs.ts";
import { idleLine } from "../src/hub/leads/digest.ts";
import { LeadWakes } from "../src/hub/leads/lead_wakes.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { standing } from "../src/hub/project_lead/checker_turn.ts";
import { queuePorts } from "../src/hub/leads/seams.ts";
import { readWorkstream } from "../src/hub/leads/records.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { WriteError, WriteQueue } from "../src/hub/queue/index.ts";
import { slots } from "../src/hub/slots/index.ts";
import { start as startSteering } from "../src/hub/steer/loops.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { leadCall, registerLeadCalls as taskCalls } from "../src/hub/tasks/calls.ts";
import { Tasks } from "../src/hub/tasks/index.ts";
import { hubTaskPorts } from "../src/hub/tasks/ports.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import { wakes } from "../src/hub/wakes/index.ts";
import type { Task } from "../src/shared/contracts.ts";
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
  const open = (requestedBy?: string) =>
    workstreams(hub).open({ projectRef: bot, text: "Report", clientRequestId: crypto.randomUUID(), channel: "lead", by: lead.by, ...(requestedBy ? { requestedBy } : {}) }).workstreamId;
  const spawn = (workstreamId: string, title = "Report") => call({ op: "task_spawn", kind, workstreamId, title, prompt: "Check the report" });
  const order = open(turnFor(hub, bot, ada));
  const launched = await spawn(order);
  if ("error" in launched) throw new Error(launched.error.message);
  const task = launched.result.task as Task;
  expect(task.state).toBe("running");
  const message = { op: "task_message", taskId: task.taskId, message: "Update the report" } as const;
  const direct = { target: { taskId: task.taskId }, text: message.message, clientRequestId: "update" };
  return { ...k, callLead: call, ports, tasks, sent, lead, task, order, open, spawn, message, direct, queue, workspaceRoot };
}

const held = { sealedOn: [{ machineId: bot.machineId, fingerprint: "ab12cd34" }], updatedAt: AT, updatedBy: ada };

/** A shared order (no starter: the workspace's shared accounts), with Bo a member who may not use the workspace's key. */
async function sharedOrder() {
  const k = await setup();
  const shared = workstream(k.hub, bot, "Shared").workstreamId;
  const accounts = new ClaudeAccountStore(k.hub.db);
  turnFor(k.hub, bot, bo);
  k.hub.db.conn.query("UPDATE people SET role = 'member' WHERE person_id = ?").run(bo.personId);
  accounts.setSettings({ membersUseHubApi: false });
  return { ...k, shared, accounts };
}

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

test("the idle reminder skips an order whose agent the disk guard holds, and its wake starts any approved order", async () => {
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
  // A caller that passes no held orders (cloud before it adopts them) counts as before.
  const open = [readWorkstream(k.hub.db.conn, k.order)!, readWorkstream(k.hub.db.conn, shared)!];
  expect(idleLine(free, open, [], false)).toContain("2 approved orders are open");
  // Its agent ended: the personal order counts again, and this digest wake starts it on its starter's account.
  TaskRecords.put(k.hub.db.conn, { task: { ...k.task, state: "done" } });
  expect(idle()).toContain("2 approved orders are open");
  expect(idle()).not.toContain("own account");
  expect(await k.spawn(k.order, "Follow-up")).toMatchObject({ result: { task: { workstreamId: k.order, state: "running" } } });
  expect(await k.spawn(shared)).toMatchObject({ result: { task: { workstreamId: shared } } });
});

test("a member's spawn into a shared order is checked on its own model's provider: the owner's ChatGPT sign-in refuses it, a workspace key takes it", async () => {
  const k = await sharedOrder();
  // The owner, Ada, is signed in to ChatGPT only; Claude runs on the workspace's key, which members may use.
  new ModelAccountStore(k.hub.db, PROVIDERS.find((p) => p.name === "openai")!).putSubscription(ada.personId, { connectedAt: AT, sealedOn: held.sealedOn });
  k.accounts.putHubApi(held);
  k.accounts.setSettings({ membersUseHubApi: true });
  const codex = profiles(k.hub).create({ name: "astra", model: "gpt-6.3-astra", effort: "high", default: false }, AT);
  const claude = profiles(k.hub).create({ name: "opus", model: "claude-opus-5-5", effort: "high", default: false }, AT);
  // Bo's turn: a Codex writer would run on Ada's own ChatGPT sign-in, so it is refused...
  k.ports.spawnProfile = () => codex.name;
  expect(await k.spawn(k.shared)).toMatchObject({ error: { code: "forbidden", message: expect.stringContaining("Ada's own account") } });
  // ...while a Claude writer runs on the workspace's key, which Bo may use: the owner's ChatGPT sign-in doesn't hold it up.
  k.ports.spawnProfile = () => claude.name;
  expect(await k.spawn(k.shared)).toMatchObject({ result: { task: { workstreamId: k.shared } } });
});

test("a member's spawn is checked on the account its launch would really pick: an OpenAI key held on another machine doesn't let it onto the owner's sign-in", async () => {
  const k = await sharedOrder();
  store(k.hub).machineUpsert({ machineId: "other", name: "other", nodeVersion: "1", status: "online", lastSeenAt: AT });
  new ModelAccountStore(k.hub.db, PROVIDERS.find((p) => p.name === "openai")!).putSubscription(ada.personId, { connectedAt: AT, sealedOn: held.sealedOn });
  k.accounts.putOpenaiKey({ ...held, endpoint: "https://devbox.test/v1", sealedOn: [{ machineId: "other", fingerprint: "ab12cd34" }] });
  k.accounts.setSettings({ membersUseHubApi: true });
  k.ports.spawnProfile = () => profiles(k.hub).create({ name: "astra", model: "gpt-6.3-astra", effort: "high", default: false }, AT).name;
  // On devbox the launch would pick Ada's own ChatGPT sign-in: the key is on "other" only.
  expect(await k.spawn(k.shared)).toMatchObject({ error: { code: "forbidden", message: expect.stringContaining("Ada's own account") } });
});

test("a member's spawn is checked on the machine its agent would really run on: once the bot moved, the moved checkout's sign-in", async () => {
  const k = await sharedOrder();
  // The lead and the bot's checkout moved to "other", where only Ada's own ChatGPT sign-in is; the key is on devbox.
  store(k.hub).machineUpsert({ machineId: "other", name: "other", nodeVersion: "1", status: "online", lastSeenAt: AT });
  k.ports.link("other");
  slots(k.hub).observeMachine("other", "other", { cpus: 16, load1: 0.5, memTotalBytes: 32 * GIB });
  store(k.hub).checkoutUpsert(bot, "other", "shop-b", "/home/runner/shop", "", Date.now());
  k.hub.db.conn.query("UPDATE leads SET thread_machine = ?").run("other");
  new ModelAccountStore(k.hub.db, PROVIDERS.find((p) => p.name === "openai")!).putSubscription(ada.personId, { connectedAt: AT, sealedOn: [{ machineId: "other", fingerprint: "ab12cd34" }] });
  k.accounts.putOpenaiKey({ ...held, endpoint: "https://devbox.test/v1" });
  k.accounts.setSettings({ membersUseHubApi: true });
  k.ports.spawnProfile = () => profiles(k.hub).create({ name: "astra", model: "gpt-6.3-astra", effort: "high", default: false }, AT).name;
  turnFor(k.hub, bot, bo);
  const spawn = { op: "task_spawn", kind: "read", workstreamId: k.shared, title: "Report", prompt: "Check the report" } as const;
  await expect(leadCall(k.hub, k.tasks, k.lead, spawn)).rejects.toThrow("Ada's own account");
});

test("a local shell cannot spend the owner's plan, but the bot's own shared work still can", async () => {
  const { hub, accounts, ports, workspaceRoot, order, shared, message } = await sharedOrder();
  accounts.putSubscription(ada.personId, { sealedOn: held.sealedOn, connectedAt: AT });
  expect(forTask(hub.db, () => "runs", bot, shared, bot.machineId)).toEqual({ kind: "person", personId: ada.personId });
  const shell = (call: LeadCall) => leadCalls(hub).answer(bot.machineId, { id: "local", cwd: workspaceRoot, call });
  const opened = await shell({ op: "brief_create", text: "Export", brief: { goal: "Export", why: "Report", constraints: [], pointers: [], doneWhen: ["Ready"] } });
  expect(opened).toMatchObject({ error: { code: "forbidden" } });
  const spawn = { op: "task_spawn", kind: "read", title: "Export", prompt: "Check the export" } as const;
  expect(await shell({ ...spawn, workstreamId: shared })).toMatchObject({ error: { code: "forbidden" } });
  expect(await shell({ ...spawn, workstreamId: order })).toMatchObject({ error: { code: "forbidden" } });
  expect(await shell(message)).toMatchObject({ error: { code: "forbidden" } });
  expect(ports.launches).toHaveLength(1);
});

test("only the starter can steer a personal task directly or give its finished agent a new assignment", async () => {
  const { hub, task, direct, refused, ok, sent } = await sharedOrder();
  expect(await refused(device(bo), "steer_send", direct)).toBe("forbidden");
  await ok(device(ada), "steer_send", direct);
  expect(sent).toEqual([task.threadRef!.threadId]);
  TaskRecords.put(hub.db.conn, { task: { ...task, state: "done" } });
  expect(await refused(device(bo), "steer_send", { ...direct, clientRequestId: "continue" })).toBe("forbidden");
  expect(hub.db.all("SELECT 1 FROM steers")).toHaveLength(1);
});

test("only the starter can schedule a personal task, and cancelling it blocks new schedules", async () => {
  const { hub, task, tasks, lead, refused, ok } = await sharedOrder();
  const wake = { target: task.threadRef, schedule: { kind: "every", everySec: 60 }, once: false, message: "Check", clientRequestId: "repeat" };
  expect(await refused(device(bo), "wake_set", wake)).toBe("forbidden");
  await ok(device(ada), "wake_set", wake);
  await tasks.stop(lead, task.taskId);
  expect(await refused(device(ada), "wake_set", { ...wake, clientRequestId: "again" })).toBe("invalid");
  expect(wakes(hub).list({})).toHaveLength(1);
});

for (const end of ["cancel", "close"]) for (const handed of [false, true]) {
  test(`scheduled and ${handed ? "interrupted" : "offline"} task wakes do not dispatch after ${end}`, async () => {
    const { hub, task, tasks, lead, clock, ok, queue, sent, order } = await sharedOrder();
    const timer = wakes(hub);
    const { wakeId } = await ok(device(ada), "wake_set", {
      target: task.threadRef, schedule: { kind: "every", everySec: 60 }, once: false, message: "Check", clientRequestId: "repeat",
    });
    queue.stop();
    const send = queue.writer.sendWith;
    if (handed) queue.writer.sendWith = async () => { throw new WriteError("MachineNotConnected", "link dropped", undefined, true); };
    else queue.writer.isConnected = () => false;
    queuePorts(hub).send = queue.send.bind(queue);
    clock.ms += 60_000;
    await timer["fire"](timer.get(wakeId)!, 0, false);
    expect(hub.db.all("SELECT sent_ms IS NOT NULL AS handed FROM queued_writes")).toEqual([{ handed: Number(handed) }]);
    if (end === "cancel") await tasks.stop(lead, task.taskId);
    else hub.db.conn.query("UPDATE workstreams SET state = 'done', data = json_set(data, '$.state', 'done') WHERE n = ?").run(Number(order.slice(1)));
    queue.writer.isConnected = () => true;
    queue.writer.sendWith = send;
    const restarted = new WriteQueue(hub, queue.writer);
    await restarted["flush"](bot.machineId);
    expect(sent).toEqual([]);
    queuePorts(hub).send = restarted.send.bind(restarted);
    clock.ms += 60_000;
    await timer["fire"](timer.get(wakeId)!, 1, false);
    expect(sent).toEqual([]);
    expect(timer.get(wakeId)?.state).toBe("cancelled");
  });
}

test("automatic reviewers and delayed launches cannot move a departed starter's order to the new owner", async () => {
  const { hub, accounts, order, ports, spawn, tasks } = await sharedOrder();
  ports.pausedWhy = "disk";
  turnFor(hub, bot, ada);
  const queued = await spawn(order, "Delayed report");
  if ("error" in queued) throw new Error(queued.error.message);
  expect(queued.result.task).toMatchObject({ state: "queued" });
  hub.db.conn.query("UPDATE people SET role = 'owner' WHERE person_id = ?").run(bo.personId);
  hub.db.conn.query("UPDATE people SET removed_ms = 1 WHERE person_id = ?").run(ada.personId);
  accounts.putSubscription(bo.personId, { sealedOn: held.sealedOn, connectedAt: AT });
  accounts.putOpenaiKey({ ...held, endpoint: "https://devbox.test/v1" });
  ports.claudeRefusal = hubTaskPorts(hub).claudeRefusal;
  ports.pausedWhy = undefined;
  await tasks["retryQueue"]();
  expect(tasks.get((queued.result.task as Task).taskId)).toMatchObject({ state: "queued", queuedReason: expect.stringContaining("no longer on this workspace") });
  await expect(new HubHost(hub).spawnReview({ projectRef: bot, workstreamId: order, by: "train", title: "Review", prompt: "Review", pr: "https://github.com/devbox/shop/pull/42" }))
    .rejects.toThrow("no longer on this workspace");
  expect(ports.launches).toHaveLength(1);
  expect(forTask(hub.db, () => "runs", bot, order, bot.machineId)).toHaveProperty("message");
  expect(forLaunch(hub.db, "gpt-6.3-astra", order, bot.machineId, () => "runs")).toHaveProperty("message");
});

test("a new order binds only the person whose own message opened it, never another person's account", async () => {
  const k = await setup();
  new ClaudeAccountStore(k.hub.db).putSubscription(ada.personId, { sealedOn: held.sealedOn, connectedAt: AT });
  // Bo's turn opens Bo's order: it runs on Bo's account, which Bo hasn't connected, never on Ada's plan.
  const mine = k.open(turnFor(k.hub, bot, bo));
  expect(readWorkstream(k.hub.db.conn, mine)?.startedBy).toEqual(bo);
  expect(orderRefusal(k.hub.db, bot, mine, bot.machineId)?.message).toBe("Waiting for Bo's Claude accounts: none is connected.");
  expect(orderRefusal(k.hub.db, bot, k.order, bot.machineId)).toBeUndefined();
  // A turn carrying both people's messages: the message the lead names binds its author, whatever else the turn took in.
  const said = (person: typeof ada) => chat(k.hub).add(bot, { author: "human", person, text: "Start the export", delivery: "turn" }).message;
  const [fromAda, fromBo] = [said(ada), said(bo)];
  answering(k.hub, bot, fromAda, fromBo);
  expect(readWorkstream(k.hub.db.conn, k.open(fromBo.messageId))?.startedBy).toEqual(bo);
  // Named by none, in a turn holding both people's words: the lead must say whose ask it is, never Ada's plan by default.
  expect(() => k.open()).toThrow("say whose ask");
  // Stop still wins, and a starter who left the workspace takes their account with them: the order waits.
  k.hub.db.conn.query("UPDATE people SET removed_ms = ? WHERE person_id = ?").run(k.clock.ms, ada.personId);
  expect(await k.spawn(k.order)).toMatchObject({ error: { code: "forbidden", message: expect.stringContaining("no longer on this workspace") } });
});

test("a member's message that joined background work gives another person's order no work, and never stops that order's own wake", async () => {
  const k = await sharedOrder();
  new ModelAccountStore(k.hub.db, PROVIDERS.find((p) => p.name === "openai")!).putSubscription(ada.personId, { connectedAt: AT, sealedOn: held.sealedOn });
  const codex = profiles(k.hub).create({ name: "astra", model: "gpt-6.3-astra", effort: "high", default: false }, AT);
  k.ports.spawnProfile = () => codex.name;
  const { message } = chat(k.hub).add(bot, { author: "human", person: bo, text: "Add a chart", delivery: "turn" });
  bindInput(k.hub, bot, thread, "said", chatInput(message));
  bindInput(k.hub, bot, thread, "other", { kind: "background" });
  nodeTurn(k.hub, thread, ["other", "said"]);
  expect(await k.spawn(k.shared)).toMatchObject({ error: { code: "forbidden", message: expect.stringContaining("Ada's own account") } });
  bindInput(k.hub, bot, thread, "its", { kind: "order", workstreamId: k.shared });
  nodeTurn(k.hub, thread, ["its", "said"]);
  expect(await k.spawn(k.shared)).toMatchObject({ result: { task: { workstreamId: k.shared } } });
});

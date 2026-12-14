// Findings 13 and 14 of the security report (artifact security-hardening-fleetd): a person's own word entering an order
// through its lead. A direct steer of an order's agent, and a wake scheduled on an agent's thread, were refused already
// (order-account.test.ts). These cover the same person reaching the order's agents by steering the order itself, by a
// chat message, by a wake they schedule on the lead's thread, or by asking for a review round. A personal order takes
// these only from its starter; a shared one on the workspace's key, from whoever may use that key. On a throwaway
// in-memory hub: no real node, model, credentials or external service. (The lead's answer to its agent's own question
// in someone else's turn stays allowed: order-account.test.ts.)
import { afterEach, expect, test } from "bun:test";
import { leadCalls, type LeadCall } from "../src/hub/lead_calls/index.ts";
import { chat } from "../src/hub/chat/index.ts";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { bindInput, chatInput } from "../src/hub/leads/inputs.ts";
import { requireChangeOrders } from "../src/hub/leads/order_account.ts";
import { readWorkstream } from "../src/hub/leads/records.ts";
import { queuePorts } from "../src/hub/leads/seams.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { WriteQueue } from "../src/hub/queue/index.ts";
import { slots } from "../src/hub/slots/index.ts";
import { start as startSteering } from "../src/hub/steer/loops.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { registerLeadCalls as taskCalls } from "../src/hub/tasks/calls.ts";
import { Tasks } from "../src/hub/tasks/index.ts";
import { wakes } from "../src/hub/wakes/index.ts";
import type { Change, Task } from "../src/shared/contracts.ts";
import { nodeTurn, turnFor } from "./lead-input.ts";
import { FakePorts, GIB } from "./tasks-kit.ts";
import { AT, key, kit, project, workstream } from "./work-kit.ts";

const bot = { machineId: "devbox", projectId: "shop" };
const thread = { machineId: bot.machineId, threadId: "th-lead" };
// Ada owns the workspace; Bo is a member, with operate on the machine, who may not use the workspace's key.
const ada = { personId: "p-ada", name: "Ada" };
const bo = { personId: "p-bo", name: "Bo" };
const device = (person: typeof ada) => key("operate", { human: true, name: person.name, person });
let cleanup: (() => void) | undefined;
afterEach(() => { cleanup?.(); cleanup = undefined; });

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
  hub.area("tasks", () => new Tasks(hub, ports));
  // What reached which thread. A write to the lead starts its turn, as the node would say.
  const sent: string[] = [];
  const queue = hub.area("write_queue", (h) => new WriteQueue(h, {
    isConnected: () => true,
    awaitLive: async () => {},
    sendWith: async (target, _message, id) => {
      sent.push(target.threadId);
      if (target.threadId === thread.threadId) nodeTurn(hub, target, [sendRunId(target, id)]);
      return {};
    },
  }));
  queuePorts(hub).isConnected = () => true;
  queuePorts(hub).send = queue.send.bind(queue);
  taskCalls(hub);
  startSteering(hub);
  const callLead = (call: LeadCall) => leadCalls(hub).answer(bot.machineId, { id: "test", cwd: workspaceRoot, call, threadId: thread.threadId });
  const spawn = async (workstreamId: string) => {
    const launched = await callLead({ op: "task_spawn", kind: "read", workstreamId, title: "Report", prompt: "Check the report" });
    if ("error" in launched) throw new Error(launched.error.message);
    return launched.result.task as Task;
  };
  // Ada's own message opens her personal order; the shared one has no starter.
  turnFor(hub, bot, ada);
  const personal = workstreams(hub).open({ projectRef: bot, text: "Report", clientRequestId: crypto.randomUUID(), channel: "lead", by: "lead:devbox/shop" }).workstreamId;
  expect(readWorkstream(hub.db.conn, personal)?.startedBy).toEqual(ada);
  const shared = workstream(hub, bot, "Shared").workstreamId;
  const orders = { personal: { order: personal, task: await spawn(personal) }, shared: { order: shared, task: await spawn(shared) } };
  const accounts = new ClaudeAccountStore(hub.db);
  accounts.putHubApi({ sealedOn: [{ machineId: bot.machineId, fingerprint: "ab12cd34" }], updatedAt: AT, updatedBy: ada });
  accounts.setThreadAccount(bot.machineId, orders.shared.task.threadRef!.threadId, { kind: "hub" });
  accounts.setSettings({ membersUseHubApi: false });
  hub.db.conn.query("INSERT INTO people (person_id, name, role, created_ms) VALUES (?, ?, 'member', 0)").run(bo.personId, bo.name);
  // Their devices' keys as the hub stores them: a wake keeps the key that set it, and the key says whose it is.
  for (const person of [ada, bo]) {
    hub.db.conn.query("INSERT INTO agent_keys (key_id, hash, prefix, name, grants, created_ms, kind, person_id) VALUES (?, ?, 'fld_abcdef', ?, '[]', 0, 'human', ?)")
      .run(device(person).keyId, `hash-${person.name}`, person.name, person.personId);
  }
  sent.length = 0;
  const message = (taskId: string) => callLead({ op: "task_message", taskId, message: "Rewrite the report" });
  const steer = (order: string) => ({ target: { workstreamId: order }, text: "Have the agent rewrite the report", clientRequestId: `steer-${order}` });
  /** A turn of the lead's that a wake of `order`'s own started (its agent's result). */
  const ownWake = (order: string) => {
    const run = crypto.randomUUID();
    bindInput(hub, bot, thread, run, { kind: "order", workstreamId: order });
    nodeTurn(hub, thread, [run]);
    return run;
  };
  /** `person` schedules a message to the lead on their device, and it comes due. */
  const wake = async (person: typeof ada) => {
    const { wakeId } = await k.ok(device(person), "wake_set", { target: thread, schedule: { kind: "every", everySec: 60 }, message: "Have the agent rewrite the report", clientRequestId: crypto.randomUUID() });
    const timer = wakes(hub);
    k.clock.ms += 60_000;
    await timer["fire"](timer.get(wakeId)!, 0, false);
  };
  return { ...k, orders, sent, callLead, spawn, message, steer, ownWake, wake };
}

const cases = [
  ["shared", "a shared order on the workspace's key", "a member barred from the key", "owner or admin"],
  ["personal", "a personal order", "someone who isn't its starter", "Ada"],
] as const;

for (const [which, order, who, allowed] of cases) {
  test(`steering ${order} is refused for ${who}, naming who can`, async () => {
    const k = await setup();
    const result = await k.call(device(bo), "steer_send", k.steer(k.orders[which].order));
    expect(result).toMatchObject({ error: { kind: "tool", error: { code: "forbidden", message: expect.stringContaining(allowed) } } });
    expect(k.sent).toEqual([]);
  });

  test(`the lead doesn't pass on to an agent of ${order} what only ${who} asked in chat`, async () => {
    const k = await setup();
    turnFor(k.hub, bot, bo);
    expect(await k.message(k.orders[which].task.taskId)).toMatchObject({ error: { code: "forbidden", message: expect.stringContaining(allowed) } });
    expect(await k.callLead({ op: "task_spawn", kind: "read", workstreamId: k.orders[which].order, title: "More", prompt: "Rewrite the report" }))
      .toMatchObject({ error: { code: "forbidden" } });
    expect(k.sent).toEqual([]);
  });

  test(`a wake ${who} schedules on the lead's thread doesn't reach an agent of ${order}`, async () => {
    const k = await setup();
    await k.wake(bo);
    expect(k.sent).toEqual([thread.threadId]);
    expect(await k.message(k.orders[which].task.taskId)).toMatchObject({ error: { code: "forbidden", message: expect.stringContaining(allowed) } });
    expect(k.sent).toEqual([thread.threadId]);
  });
}

test("a review round asked for on their device follows the same rule as a steer", async () => {
  const k = await setup();
  // What review_choose (round) and review_amend check before any reviewer starts, on the stored change.
  for (const which of ["shared", "personal"] as const) {
    const change = { workstreamId: k.orders[which].order, taskId: k.orders[which].task.taskId } as Change;
    expect(() => requireChangeOrders(k.hub, bot, change, device(bo))).toThrow(which === "shared" ? "owner or admin" : "Ada");
    expect(() => requireChangeOrders(k.hub, bot, change, device(ada))).not.toThrow();
    // The train's own rounds name no person and are never refused.
    expect(() => requireChangeOrders(k.hub, bot, change)).not.toThrow();
  }
});

test("another provider's workspace key doesn't bar a member from a shared agent on the machine's own login", async () => {
  const k = await setup();
  const accounts = new ClaudeAccountStore(k.hub.db);
  // Claude runs on the machine's own login; the only workspace key is Gemini's. No account is recorded for a thread
  // launched on the machine's login.
  accounts.removeHubApi();
  accounts.putGeminiKey({ sealedOn: [{ machineId: bot.machineId, fingerprint: "ab12cd34" }], updatedAt: AT });
  const local = await k.spawn(k.orders.shared.order);
  expect(accounts.threadAccountKey(bot.machineId, local.threadRef!.threadId)).toBeUndefined();
  const onKey = k.orders.shared.task;
  const steer = (taskId: string) => ({ target: { taskId }, text: "Rewrite the report", clientRequestId: `steer-${taskId}` });
  const wake = (task: Task) => ({ target: task.threadRef, schedule: { kind: "every", everySec: 60 }, message: "Check", clientRequestId: `wake-${task.taskId}` });
  // Bo's own steer and scheduled wake, and the lead passing on what Bo alone asked.
  await k.ok(device(bo), "steer_send", steer(local.taskId));
  expect(await k.ok(device(bo), "wake_set", wake(local))).toHaveProperty("wakeId");
  turnFor(k.hub, bot, bo);
  expect(await k.message(local.taskId)).toHaveProperty("result");
  // The agent beside it, launched on a workspace key, is still not Bo's to steer.
  for (const account of ["hub", "google:hub"]) {
    accounts.setThreadAccountKey(bot.machineId, onKey.threadRef!.threadId, account);
    expect(await k.call(device(bo), "steer_send", steer(onKey.taskId))).toMatchObject({ error: { kind: "tool", error: { code: "forbidden", message: expect.stringContaining("owner or admin") } } });
    expect(await k.call(device(bo), "wake_set", wake(onKey))).toMatchObject({ error: { kind: "tool", error: { code: "forbidden" } } });
    expect(await k.message(onKey.taskId)).toMatchObject({ error: { code: "forbidden", message: expect.stringContaining("owner or admin") } });
  }
});

test("the starter, an owner on a shared order and an order's own wakes go on with no refusal", async () => {
  const k = await setup();
  const { personal, shared } = k.orders;
  // Their own steers, chat messages and scheduled wakes.
  for (const { order, task } of [personal, shared]) {
    await k.ok(device(ada), "steer_send", k.steer(order));
    expect(await k.message(task.taskId)).toHaveProperty("result");
    turnFor(k.hub, bot, ada);
    expect(await k.message(task.taskId)).toHaveProperty("result");
    expect(await k.spawn(order)).toMatchObject({ workstreamId: order });
    await k.wake(ada);
    expect(await k.message(task.taskId)).toHaveProperty("result");
  }
  // The order's own wake, and one that Bo's message joined: neither is Bo's turn alone.
  for (const { order, task } of [personal, shared]) {
    const run = k.ownWake(order);
    expect(await k.message(task.taskId)).toHaveProperty("result");
    const joined = crypto.randomUUID();
    bindInput(k.hub, bot, thread, joined, chatInput(chat(k.hub).add(bot, { author: "human", person: bo, text: "Rewrite the report", delivery: "turn" }).message));
    nodeTurn(k.hub, thread, [run, joined]);
    expect(await k.message(task.taskId)).toHaveProperty("result");
    expect(await k.spawn(order)).toMatchObject({ workstreamId: order });
  }
  // Members may use the key again: Bo's word reaches the shared order, never Ada's personal one.
  new ClaudeAccountStore(k.hub.db).setSettings({ membersUseHubApi: true });
  await k.ok(device(bo), "steer_send", { ...k.steer(shared.order), clientRequestId: "allowed" });
  expect(await k.message(shared.task.taskId)).toHaveProperty("result");
  expect(await k.message(personal.task.taskId)).toMatchObject({ error: { code: "forbidden" } });
});

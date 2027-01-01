import { expect, test } from "bun:test";
import { chatState } from "../src/hub/chat/flow.ts";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { launchIds } from "../src/hub/executor/launch_call.ts";
import { sendRunId, sendWith } from "../src/hub/executor/sessions.ts";
import { queuePorts } from "../src/hub/leads/seams.ts";
import { link } from "../src/hub/link/server.ts";
import { picks, pickProfile } from "../src/hub/projects/picks.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { slots } from "../src/hub/slots/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { parkedOf } from "../src/hub/usage/classify.ts";
import { usageContinueId } from "../src/hub/usage/service.ts";
import { PROBE_WAIT_MS } from "../src/hub/usage/state.ts";
import { usage } from "../src/hub/usage/wire.ts";
import { CAP_ACCOUNT_SLOTS, CAP_CLAUDE_ACCOUNTS } from "../src/shared/node_link.ts";
import { tasksKit } from "./tasks-kit.ts";

test("a breaker probe bypasses its own pause but waits for an agent slot", async () => {
  const kit = tasksKit();
  const project = kit.lead.projectRef;
  const meter = usage(kit.hub);
  const direct: string[] = [];
  queuePorts(kit.hub).send = async (target) => {
    direct.push(target.threadId);
    return { queued: false };
  };
  kit.ports.parkedOf = parkedOf;
  kit.ports.usageGate = () => meter.gate(project.machineId);
  const probe = await kit.spawn("Probe", "read");
  await kit.spawn("Busy", "read");
  kit.threadRow("s2", "running");
  const second = await kit.spawn("Next probe", "read");
  const since = kit.t.nowIso();
  kit.thread("thread.usage_limited", "s1", { usageClass: "pool_exhausted", model: "claude-opus-5-5" });
  kit.thread("thread.usage_limited", "s3", { usageClass: "pool_exhausted", model: "claude-opus-5-5" });
  await meter.drain();
  await kit.t.sweep();
  slots(kit.hub).setCap({ cap: 1 });
  kit.clock.ms += 61_000;
  await meter["tick"]();
  await kit.t.sweep();
  expect(direct).toEqual([]);
  expect(kit.ports.sends).toHaveLength(0);
  expect(kit.t.get(probe.taskId)?.state).toBe("queued");
  kit.clock.ms += PROBE_WAIT_MS + 1;
  await meter["tick"]();
  await kit.t.sweep();
  expect(kit.t.get(second.taskId)?.state).toBe("idle");
  kit.threadRow("s2", "completed");
  kit.thread("thread.completed", "s2");
  await kit.t.sweep();
  await kit.t.startsRecorded();
  expect(meter.gate(project.machineId)).toBeDefined();
  expect(kit.ports.sends).toMatchObject([{ thread: probe.threadRef!, id: usageContinueId(probe.threadRef!, since), message: "Continue where you left off." }]);
  kit.hub.shutdown.abort();
});

test("both tasks at a proxy reset can start before the next login check", async () => {
  const kit = tasksKit();
  const meter = usage(kit.hub);
  kit.ports.parkedOf = parkedOf;
  kit.ports.usageGate = () => meter.gate(kit.lead.projectRef.machineId);
  for (const title of ["Probe", "First", "Second"]) await kit.spawn(title, "read");
  for (const id of ["s1", "s2", "s3"]) {
    const resumeAt = new Date(kit.clock.ms + (id === "s1" ? 3_600_000 : 90_000)).toISOString();
    kit.thread("thread.usage_limited", id, { usageClass: "usage_limit", proxy: true, resumeAt });
  }
  await meter.drain();
  await kit.t.sweep();
  kit.clock.ms += 60_000;
  await meter["tick"]();
  await kit.t.sweep();
  await kit.t.startsRecorded();
  expect(kit.ports.sends.map(s => s.thread.threadId)).toEqual(["s1"]);
  kit.thread("thread.started", "s1");
  await meter.drain();
  kit.clock.ms += 30_000;
  await meter["tick"]();
  await meter["tick"]();
  await kit.t.sweep();
  await kit.t.startsRecorded();
  expect(kit.ports.sends.map(s => s.thread.threadId)).toEqual(["s1", "s2", "s3"]);
  kit.hub.shutdown.abort();
});

test("a usage reset admits parked agents in order as slots free", async () => {
  const kit = tasksKit();
  const project = kit.lead.projectRef;
  const board = slots(kit.hub);
  kit.ports.parkedOf = parkedOf;
  const direct: string[] = [];
  queuePorts(kit.hub).send = async (target) => {
    direct.push(target.threadId);
    return { queued: false };
  };
  const parked = [];
  for (let index = 0; index < 10; index++) {
    const task = await kit.spawn(`Part ${index}`, "read");
    const thread = task.threadRef!;
    const since = kit.t.nowIso();
    kit.thread("thread.usage_limited", thread.threadId, { usageClass: "usage_limit", resumeAt: new Date(kit.clock.ms + 3_600_000).toISOString() });
    parked.push({ thread, id: usageContinueId(thread, since) });
  }
  await kit.t.sweep();
  board.setCap({ maxAgents: { projectRef: project, maxAgents: 3 } });
  expect(await usage(kit.hub).resume(project.machineId, "person")).toBe(10);
  await kit.t.sweep();
  await kit.t.startsRecorded();
  expect(direct).toEqual([]);
  expect(board.agents(project)).toMatchObject({ running: 3, queued: 7 });
  for (const [index, { thread, id }] of parked.entries()) {
    expect(kit.ports.sends).toHaveLength(Math.min(index + 3, 10));
    expect(kit.ports.sends[index]).toMatchObject({ thread, id });
    kit.thread("thread.completed", thread.threadId, { runId: sendRunId(thread, id) });
    await kit.t.sweep();
    await kit.t.startsRecorded();
  }
  expect(board.agents(project)).toMatchObject({ running: 0, queued: 0 });
  kit.hub.shutdown.abort();
});

test("an agent whose model key ran out of credit stops its bot, and goes on by itself once the key is taken again", async () => {
  const kit = tasksKit();
  const { hub, clock, t } = kit;
  kit.ports.parkedOf = parkedOf;
  const accounts = new ClaudeAccountStore(hub.db);
  accounts.putHubApi({ sealedOn: [{ machineId: "lab-a", fingerprint: "ab12cd34" }], updatedAt: t.nowIso() });
  hub.db.conn.query("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_adaadaad', 'Ada', 'owner', 0)").run();
  kit.ports.claudeAccountKey = () => "hub" as never;
  kit.ports.usageGate = () => usage(hub).gateFor("lab-a", "hub") as never;
  const stop = { why: "credit", provider: "claude", line: "Claude key is out of credit" };
  const { taskId } = await kit.spawn("Add a cart", "read");
  accounts.setThreadAccountKey("lab-a", "s1", "hub");
  kit.threadRow("s1", "failed", "", { model: "claude-opus-5-5" });
  kit.thread("thread.usage_limited", "s1", { runId: "r1", model: "claude-opus-5-5", usageAccount: "hub", usageClass: "usage_limit", stop });
  await usage(hub).drain();
  await t.sweep();
  // Its lead has nothing waiting: the bot is stopped all the same, and the agent waits, no failure told.
  expect(chatState(hub, kit.lead.projectRef)).toMatchObject({ needsYou: true, needsYouFor: ["p_adaadaad"], waitEndedNotice: { stop } });
  expect(t.get(taskId)).toMatchObject({ state: "idle", parked: { stop } });
  expect(t.get(taskId)?.recovery).toBeUndefined();
  expect(kit.ports.wakes).toEqual([]);
  kit.thread("thread.completed", "elsewhere", { model: "claude-opus-5-5", usageAccount: "hub", runId: "r2" });
  clock.ms += 61_000;
  await usage(hub)["tick"]();
  await t.sweep();
  await t.startsRecorded();
  expect(kit.ports.sends).toHaveLength(1);
  hub.shutdown.abort();
});

async function limitedWriter() {
  const { hub, clock, t: tasks, threadRow, thread, ports, spawn, lead } = tasksKit();
  const { projectRef } = lead;
  const { machineId } = projectRef;
  const at = new Date(clock.ms).toISOString();
  const accounts = new ClaudeAccountStore(hub.db);
  const first = "p_adaadaad";
  const second = `${first}.${"a".repeat(32)}`;
  const sealedOn = [{ machineId, fingerprint: "ab12cd34" }];
  store(hub).machineUpsert({ machineId, name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: at });
  hub.db.conn.query("INSERT INTO people (person_id, name, role, created_ms) VALUES (?, 'Ada', 'owner', 0)").run(first);
  for (const key of [first, second]) accounts.putSubscription(key, { sealedOn, connectedAt: at });
  accounts.putOpenaiKey({ sealedOn, updatedAt: at });
  link(hub).can = (_, cap) => cap === CAP_ACCOUNT_SLOTS || cap === CAP_CLAUDE_ACCOUNTS;
  const model = "claude-opus-5-5";
  picks(hub).set(projectRef, "leads", { model: "gpt-6.3-astra", reasoning: "high" });
  picks(hub).set(projectRef, "agents", { model, reasoning: "high" });
  const profile = pickProfile(hub, projectRef, "agents");
  ports.parkedOf = parkedOf;
  const hit = async () => {
    accounts.setThreadAccountKey(machineId, "s1", first);
    threadRow("s1", "failed", "", { model });
    thread("thread.usage_limited", "s1", { runId: "limited", model, usageAccount: first, usageClass: "usage_limit", resumeAt: new Date(clock.ms + 3_600_000).toISOString() });
    await usage(hub).drain();
  };
  const task = await spawn("Add a cart", "write", { profile });
  return { hub, machineId, accounts, second, profile, task, tasks, ports, hit };
}

test("a writer continued on a second subscription does not also restart on another model", async () => {
  const { hub, machineId, accounts, second, profile, task, tasks, ports, hit } = await limitedWriter();
  const continued: string[] = [];
  executors(hub).callPatient = async (_, operation, call) => {
    if (call.op !== "send") throw new Error(`unexpected ${operation}`);
    continued.push(call.sessionId);
    return { kind: "sent", runId: call.runId, queued: false };
  };
  ports.send = async (target, message, id) => void await sendWith(hub, target, message, id);
  await hit();
  await tasks.sweep();
  await tasks.startsRecorded();
  expect(continued).toEqual(["s1"]);
  expect(accounts.threadAccountKey(machineId, "s1")).toBe(second);
  expect(tasks.get(task.taskId)).toMatchObject({ state: "running", profile, threadRef: { threadId: "s1" } });
  expect(ports.launches).toHaveLength(1);
  hub.shutdown.abort();
});

test("writer capacity handoff keeps the checkout and input, ignores the old park and returns after reset", async () => {
  const { hub, clock, t: tasks, threadRow, thread, ports, spawn, lead } = tasksKit();
  const { projectRef } = lead;
  const { machineId } = projectRef;
  const accounts = new ClaudeAccountStore(hub.db);
  const opus = "claude-opus-5-5";
  const astra = "gpt-6.3-astra";
  store(hub).machineUpsert({ machineId, name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: new Date(clock.ms).toISOString() });
  accounts.putOpenaiKey({ sealedOn: [{ machineId, fingerprint: "ab12cd34" }], updatedAt: new Date(clock.ms).toISOString() });
  picks(hub).set(projectRef, "leads", { model: astra, reasoning: "medium" });
  picks(hub).set(projectRef, "agents", { model: opus, reasoning: "high" });
  const profile = pickProfile(hub, projectRef, "agents");
  ports.parkedOf = parkedOf;
  const task = await spawn("Add a cart", "write", { profile });
  const started = () => new Promise<void>(resolve => {
    const off = events(hub).subscribe(event => {
      if (event.type !== "task.started") return;
      off();
      resolve();
    });
  });
  const reset = clock.ms + 3_600_000;
  threadRow("s1", "failed", "Cart view is ready");
  ports.runInput = async () => "Also show the total";
  const switched = started();
  thread("thread.usage_limited", "s1", { runId: "follow-up", usageClass: "usage_limit", model: opus, resumeAt: new Date(reset).toISOString() });
  await tasks.sweep();
  expect(tasks.get(task.taskId)?.preferredProfile).toBe(profile);
  await switched;
  const launch = ports.launches[1]!.request;
  expect(profiles(hub).byName(launch.profile)).toMatchObject({ model: astra, effort: "high" });
  expect(launch.worktree).toMatchObject({ from: "s1", branch: task.branch });
  expect(launch.prompt).toContain("Cart view is ready");
  expect(launch.prompt).toContain("Also show the total");
  expect(usage(hub).parkedOf({ machineId, threadId: "s1" })).toBeUndefined();
  expect(tasks.get(task.taskId)?.recovery?.count).toBe(0);
  expect(events(hub).page(0).events.filter(event => event.type === "chat.activity" && event.summary.includes("switched to GPT-6.3 Astra"))).toHaveLength(1);
  clock.ms = reset;
  expect(await usage(hub).resume(machineId, "person")).toBe(0);
  threadRow("s2", "completed");
  thread("thread.completed", "s2", { runId: "replacement", toolCalls: 1 });
  await tasks.sweep();
  const restored = started();
  await tasks.message(lead, task.taskId, "Check the total again");
  await restored;
  expect(ports.launches[2]?.request).toMatchObject({ profile, worktree: { from: "s2" } });
  expect(tasks.get(task.taskId)?.preferredProfile).toBeUndefined();
  const retry = ports.launches[2]!.request;
  const { runId } = launchIds(machineId, retry.clientRequestId);
  ports.runInput = async () => retry.prompt;
  threadRow("s3", "failed");
  const back = started();
  thread("thread.failed", "s3", { runId, error: { class: "invalid_request", message: "Your credit balance is too low" } });
  await tasks.sweep();
  await back;
  const fallback = ports.launches[3]!.request;
  expect(fallback.profile).toBe(launch.profile);
  expect(fallback.prompt.match(/Check the total again/g)).toHaveLength(1);
  threadRow("s4", "completed", "Checked");
  thread("thread.completed", "s4", { runId: "checked", toolCalls: 1 });
  await tasks.sweep();
  await tasks.message(lead, task.taskId, "Fix the review finding");
  expect(ports.sends.at(-1)).toMatchObject({ thread: { threadId: "s4" }, message: "Fix the review finding" });
  expect(ports.launches).toHaveLength(4);
  hub.shutdown.abort();
});

test("a writer stays parked when the other login is also out of credit", async () => {
  const { hub, clock, t: tasks, threadRow, thread, ports, spawn, lead } = tasksKit();
  const { projectRef } = lead;
  const { machineId } = projectRef;
  const accounts = new ClaudeAccountStore(hub.db);
  const at = new Date(clock.ms).toISOString();
  store(hub).machineUpsert({ machineId, name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: at });
  accounts.putOpenaiKey({ sealedOn: [{ machineId, fingerprint: "ab12cd34" }], updatedAt: at });
  picks(hub).set(projectRef, "leads", { model: "gpt-6.3-astra", reasoning: "high" });
  picks(hub).set(projectRef, "agents", { model: "claude-opus-5-5", reasoning: "high" });
  const profile = pickProfile(hub, projectRef, "agents");
  ports.parkedOf = parkedOf;
  const task = await spawn("Add a cart", "write", { profile });
  accounts.setThreadAccountKey(machineId, "another", "openai:hub");
  thread("thread.usage_limited", "another", { usageClass: "usage_limit", model: "gpt-6.3-astra", error: { class: "usage_limit", message: "insufficient_quota" } });
  threadRow("s1", "failed");
  thread("thread.usage_limited", "s1", { runId: "limited", model: "claude-opus-5-5", usageClass: "usage_limit" });
  await tasks.sweep();
  expect(tasks.get(task.taskId)).toMatchObject({ state: "idle", profile, parked: { class: "usage_limit" } });
  expect(ports.launches).toHaveLength(1);
  hub.shutdown.abort();
});

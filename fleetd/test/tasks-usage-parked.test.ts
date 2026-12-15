// A task parked on a usage limit that a person wrote to: queued behind the pause, it runs once the usage gate's
// "continue" runs its thread, and the words held for it go to that run.
import { expect, test } from "bun:test";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { launchIds } from "../src/hub/executor/launch_call.ts";
import { sendWith } from "../src/hub/executor/sessions.ts";
import { queuePorts } from "../src/hub/leads/seams.ts";
import { link } from "../src/hub/link/server.ts";
import { picks, pickProfile } from "../src/hub/projects/picks.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { TaskPorts } from "../src/hub/tasks/ports.ts";
import { parkedOf } from "../src/hub/usage/classify.ts";
import { usage } from "../src/hub/usage/wire.ts";
import { CAP_ACCOUNT_SLOTS, CAP_CLAUDE_ACCOUNTS } from "../src/shared/node_link.ts";
import { tasksKit, until } from "./tasks-kit.ts";

async function limitedWriter(duringLaunch = false) {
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
  if (duringLaunch) {
    const launch = ports.launch;
    ports.launch = async (...args) => {
      const result = await launch(...args);
      await hit();
      return result;
    };
  }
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
  queuePorts(hub).send = (target, message, id) => sendWith(hub, target, message, id);
  await hit();
  await tasks.sweep();
  expect(continued).toEqual(["s1"]);
  expect(accounts.threadAccountKey(machineId, "s1")).toBe(second);
  expect(tasks.get(task.taskId)).toMatchObject({ state: "running", profile, threadRef: { threadId: "s1" } });
  expect(ports.launches).toHaveLength(1);
  hub.shutdown.abort();
});

test("a refused subscription retry still lets the writer recover on another model", async () => {
  const { hub, task, tasks, hit } = await limitedWriter();
  queuePorts(hub).send = async () => { throw new Error("retry refused"); };
  await hit();
  await tasks.sweep();
  expect(tasks.get(task.taskId)?.recovery?.signature).toBe("Capacity");
  hub.shutdown.abort();
});

test("a writer limited before launch binds its thread still recovers without a subscription retry", async () => {
  const { hub, task, tasks } = await limitedWriter(true);
  await tasks.sweep();
  expect(tasks.get(task.taskId)?.recovery?.signature).toBe("Capacity");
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

test("a writer skips a login paused by another model's usage limit", async () => {
  const { hub, clock, thread, ports, spawn, lead } = tasksKit();
  const { projectRef } = lead;
  const { machineId } = projectRef;
  const at = new Date(clock.ms).toISOString();
  store(hub).machineUpsert({ machineId, name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: at });
  new ClaudeAccountStore(hub.db).putOpenaiKey({ sealedOn: [{ machineId, fingerprint: "ab12cd34" }], updatedAt: at });
  picks(hub).set(projectRef, "leads", { model: "gpt-6.3-astra", reasoning: "high" });
  picks(hub).set(projectRef, "agents", { model: "claude-sonnet-5-5", reasoning: "high" });
  const meter = usage(hub);
  const taskPorts: TaskPorts = ports;
  taskPorts.claudeAccountKey = (_project, _order, _machine, profile) => profile?.includes("astra") ? "openai:hub" : undefined;
  taskPorts.usageGate = (machine, account) => meter.gateFor(machine, account);
  for (const id of ["one", "two"]) thread("thread.usage_limited", id, { usageClass: "usage_limit", model: "claude-opus-5-5", resumeAt: new Date(clock.ms + 3_600_000).toISOString() });
  await meter.drain();
  const task = await spawn("Add a cart", "write", { profile: pickProfile(hub, projectRef, "agents") });
  expect(task.state).toBe("running");
  expect(profiles(hub).byName(task.profile!)?.model).toBe("gpt-6.3-astra");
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

test("a parked task that words queued behind the pause runs once a continue runs its thread, with those words", async () => {
  const k = tasksKit();
  void k.t.run();
  const resumeAt = new Date(k.clock.ms + 30 * 60_000).toISOString();
  k.ports.parkedOf = () => ({ class: "rate_limit", since: new Date(k.clock.ms).toISOString(), resumeAt });
  const steers: string[] = [];
  k.ports.takeHeld = (taskId) => {
    steers.push(taskId);
    return { id: "S1", riders: [] };
  };
  await k.spawn("Add a cart");
  k.ports.sends = [];

  // Its run ends on a limit: parked, not failed.
  k.thread("thread.usage_limited", "s1", { runId: "r1" });
  await until(() => k.t.get("T1")?.state === "idle");
  expect(k.t.get("T1")?.parked?.resumeAt).toBe(resumeAt);

  // A person's words for it queue it behind the pause, its thread kept.
  k.ports.usagePaused = "usage: paused until 14:00 (rate limit on devbox's login)";
  await k.t.message(k.lead, "T1", "Go on with the cart.");
  expect(k.t.get("T1")).toMatchObject({ state: "queued", queuedReason: "usage: paused until 14:00 (rate limit on devbox's login)" });
  expect(k.t.get("T1")?.parked).toBeDefined();
  expect(k.ports.sends).toEqual([]);

  // The pause lifts and the usage gate's continue runs its thread: the task runs, no longer queued nor parked, and the
  // words held for it go to that run with their steer.
  k.ports.usagePaused = undefined;
  k.threadRow("s1", "running");
  k.thread("thread.started", "s1", { runId: "usage-continue" });
  await until(() => k.t.get("T1")?.state !== "queued");
  const task = k.t.get("T1");
  expect(task?.state).toBe("running");
  expect(task?.queuedReason).toBeUndefined();
  expect(task?.parked).toBeUndefined();
  await until(() => k.ports.sends.length > 0);
  expect(k.ports.sends.map((s) => [s.thread.threadId, s.message])).toEqual([["s1", "Go on with the cart."]]);
  expect(steers).toEqual(["T1"]);
  // The queue's later tries find it running and start nothing more.
  k.t.retrySoon();
  await Bun.sleep(50);
  expect(k.ports.launches.length).toBe(1);
  expect(k.ports.sends.length).toBe(1);
  k.hub.shutdown.abort();
});

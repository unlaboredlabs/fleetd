// A writer's helpers (tasks/helpers.ts), behind its bot's cheap-helpers switch: a read task on Haiku in the writer's
// order that edits nothing, whose answer goes back to the writer and not to the lead.
import { expect, test } from "bun:test";
import { executors, type HubToNodeSession } from "../src/hub/executor/index.ts";
import type { LeadCaller } from "../src/hub/lead_calls/types.ts";
import { setCheapHelpers } from "../src/hub/project_lead/store.ts";
import { switches } from "../src/hub/projects/models.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { HELPER_MODEL, HELPER_TOOLS, LADDER_MODEL } from "../src/hub/tasks/cheap_rules.ts";
import { startHelper } from "../src/hub/tasks/helpers.ts";
import { hubTaskPorts } from "../src/hub/tasks/ports.ts";
import { args, type SessionSpec } from "../src/node/runner/claude_spec.ts";
import { autoAnswer } from "../src/node/sessions/state.ts";
import type { Task } from "../src/shared/contracts.ts";
import type { SessionLaunch } from "../src/shared/sessions.ts";
import { P, tasksKit, until } from "./tasks-kit.ts";
import { AT, kit } from "./work-kit.ts";

const asTask = (taskId: string): LeadCaller => ({ projectRef: P, by: "lead:lab-a/p1", agent: { kind: "task", taskId } });

test("a writer's helper runs on Haiku in its order and answers the writer, not the lead; only while the switch is on", async () => {
  const k = tasksKit();
  void k.t.run();
  await k.spawn("Dark mode");
  const ask = (taskId: string, question = "Where is the theme read? Start at src/theme.") => startHelper(k.hub, k.t, asTask(taskId), question);
  // Off, the default: refused, and the writer looks itself.
  await expect(ask("T1")).rejects.toThrow("Cheap helpers are off for this bot.");
  for (const model of [LADDER_MODEL, HELPER_MODEL]) switches(k.hub).set(model, true);
  setCheapHelpers(k.hub.db.conn, P, true);
  const started = await ask("T1");
  const helper = k.t.get(started.taskId) as Task;
  expect([helper.kind, helper.helperOf, helper.workstreamId, helper.profile]).toEqual(["read", "T1", k.w.workstreamId, `${HELPER_MODEL}-high`]);
  const request = k.ports.launches.at(-1)!.request;
  expect([request.kind, request.helper, request.worktree?.branch]).toEqual(["read", true, undefined]);
  // A helper starts none of its own, nor does a reader.
  await expect(ask(helper.taskId)).rejects.toThrow("only writers start helpers");
  // Its answer goes to its writer; its lead isn't woken by it.
  k.threadRow("s2", "completed", "src/theme/read.ts:12 reads it from the settings file. Sure: I ran its test.");
  k.thread("thread.completed", "s2", { runId: "r2", endCause: "completed" });
  await until(() => k.ports.tells.length === 1);
  expect(k.ports.tells[0]?.from).toBe(helper.taskId);
  expect(k.ports.tells[0]?.to).toBe("T1");
  expect(k.ports.tells[0]?.text).toContain("src/theme/read.ts:12");
  expect(k.ports.wakes.filter((w) => w.text.includes(helper.taskId))).toEqual([]);
  // A node too old for a worktree of its own would run it in the bot's checkout, the human's: it never starts there.
  k.ports.detachedWorktrees = () => false;
  const launches = k.ports.launches.length;
  await expect(ask("T1")).rejects.toThrow("a helper needs a worktree of its own");
  expect(k.ports.launches.length).toBe(launches);
  k.hub.shutdown.abort();
});

test("a writer that ends its turn for its helper's answer is waiting, not finished; a stopped helper and a long answer still reach it whole", async () => {
  const k = tasksKit();
  k.ports.background = false;
  void k.t.run();
  await k.spawn("Dark mode");
  for (const model of [LADDER_MODEL, HELPER_MODEL]) switches(k.hub).set(model, true);
  setCheapHelpers(k.hub.db.conn, P, true);
  const ask = (question: string) => startHelper(k.hub, k.t, asTask("T1"), question);
  const first = await ask("Where is the theme read?");
  // The writer ends its turn as start_helper says: no unarmed-wait nudge, and its lead hears of no result.
  k.threadRow("s1", "completed", `Started ${first.taskId}; waiting for its answer.`);
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed" });
  await until(() => k.t.get("T1")?.state === "done");
  expect(k.t.waitingOn("T1")).toBe(`a helper (${first.taskId})`);
  expect(k.ports.sends.filter((x) => x.message.includes("nothing is armed"))).toEqual([]);
  expect(k.ports.wakes.filter((w) => w.kind === "task_result" && w.fold === "task:T1")).toEqual([]);
  // A helper stopped from the Agents panel or by the lead tells its writer no answer comes.
  await k.t.cancel(k.lead, first.taskId, "no longer needed");
  await until(() => k.ports.tells.length === 1);
  expect(k.ports.tells[0]?.text).toContain("Helper stopped, no answer");
  expect(k.t.waitingOn("T1")).toBeUndefined();
  // A long answer goes once its reply is read whole, with the pointers its node's tail cut off.
  const second = await ask("Find the theme reader.");
  const thread = (k.t.get(second.taskId) as Task).threadRef!.threadId;
  const whole = Promise.withResolvers<string | undefined>();
  k.ports.latestRead = () => whole.promise;
  const tail = "s".repeat(2000);
  k.threadRow(thread, "completed", tail);
  k.thread("thread.completed", thread, { runId: "r3", endCause: "completed" });
  await until(() => k.t.get(second.taskId)?.state === "done");
  await Bun.sleep(1_200);
  expect(k.ports.tells.length).toBe(1);
  whole.resolve(`src/theme/read.ts:12\n\n${tail}`);
  await until(() => k.ports.tells.length === 2);
  expect(k.ports.tells[1]?.text).toContain("src/theme/read.ts:12");
  k.hub.shutdown.abort();
});

test("a helper's session has no tool that edits: its claude gets Read, Grep, Glob and Bash alone", async () => {
  const k = kit();
  store(k.hub).machineUpsert({ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT });
  const ex = executors(k.hub);
  const calls: HubToNodeSession[] = [];
  ex.attach("devbox", { linkId: 1, send: (f) => void calls.push(f) });
  await Bun.sleep(5);
  ex.handleFrame("devbox", { t: "session_reply", id: calls.shift()!.id, result: { ok: { kind: "done" } } });
  await ex.awaitLive("devbox");
  ex.rememberRunner("devbox", { runner: "claude", supported: ">=2", versionOk: true, login: "logged_in" });
  const launching = hubTaskPorts(k.hub).launch("devbox", {
    projectId: "p1",
    projectRef: { machineId: "devbox", projectId: "p1" },
    prompt: "Where is the theme read?",
    profile: "high",
    title: "T2: Helper",
    clientRequestId: "helper-1",
    kind: "read",
    helper: true,
  });
  let launch: SessionLaunch | undefined;
  for (let i = 0; i < 100 && launch === undefined; i++) {
    const at = calls.findIndex((c) => c.call.op === "launch");
    if (at >= 0) launch = calls[at]!.call as { op: "launch" } & SessionLaunch;
    else await Bun.sleep(5);
  }
  void launching.catch(() => undefined);
  expect([launch?.allowedTools, launch?.allowedOnly]).toEqual([HELPER_TOOLS, true]);
  // The node's claude for that launch: only those tools exist, and any other is refused.
  const spec: SessionSpec = {
    sessionId: "s1",
    resume: false,
    mustResume: false,
    cwd: "/devbox/w",
    addDirs: [],
    model: HELPER_MODEL,
    effort: "high",
    runtimeMode: "full-access",
    allowedTools: launch!.allowedTools ?? [],
    allowedOnly: true,
    disallowedTools: launch!.disallowedTools ?? [],
    strictMcp: false,
    pluginDirs: [],
    env: {},
    isolated: false,
  };
  const a = args(spec);
  expect(a[a.indexOf("--tools") + 1]).toBe("Read,Grep,Glob,Bash");
  for (const tool of ["Edit", "Write", "NotebookEdit", "mcp__fleetd__start_helper"]) expect(autoAnswer("full-access", true, tool, {})?.behavior).toBe("deny");
  k.hub.shutdown.abort();
});

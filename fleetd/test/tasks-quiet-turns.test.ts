// What a task's end wakes its lead with: a final result, a failure or a new PR wakes it; a turn the task ends while it
// still waits (a Monitor, wait_ci) is a quiet line in the lead's next wake, unless its wait goes with no turn after.
import { expect, test } from "bun:test";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { leadCall } from "../src/hub/tasks/calls.ts";
import { endWakesLead, newPr, taskResultLines, taskTurnLines } from "../src/hub/tasks/render.ts";
import type { TaskResult } from "../src/shared/contracts.ts";
import { P, tasksKit, until } from "./tasks-kit.ts";

const at = (ms: number) => new Date(ms).toISOString();

/** A Monitor of its own that may still wake the task for half an hour, as its node says it. */
const armed = (k: ReturnType<typeof tasksKit>) => ({ watchingUntil: at(k.clock.ms + 30 * 60_000), watching: ["QA finishes"] });

test("only a failure or a done task that waits on nothing wakes its lead; a PR is new against the one known before", () => {
  const result = (status: TaskResult["status"]): TaskResult => ({ status, tail: "x", at: "2026-12-01T10:00:00.000Z" });
  expect(endWakesLead(result("done"), false, undefined)).toBe(true);
  expect(endWakesLead(result("done"), false, "a Monitor")).toBe(false);
  expect(endWakesLead(result("failed"), false, "a Monitor")).toBe(true);
  expect(endWakesLead(result("done"), true, "wait_ci on #3")).toBe(true);
  expect(newPr(undefined, "https://github.com/acme/shop/pull/3")).toBe(true);
  expect(newPr("https://github.com/acme/shop/pull/3", "https://github.com/Acme/shop/pull/3")).toBe(false);
  expect(newPr("https://github.com/acme/shop/pull/3", "https://github.com/acme/shop/pull/4")).toBe(true);
  // Its line is one line of its result, however long.
  expect(taskTurnLines("T4", "Deploy", { ...result("done"), tail: "Pushed.\n\nWaiting on QA." }, "a Monitor (QA finishes)")).toBe(
    "- T4 ended a turn and still waits on a Monitor (QA finishes): Deploy\n  > Pushed. Waiting on QA.",
  );
  // An end that wakes the lead all the same says what the task still waits on, its result whole; a failure stays one.
  const reply = { ...result("done"), tail: "Because it is flaky.\nRe-ran it." };
  expect(taskResultLines("T4", "Deploy", reply, false, "wait_ci on #3")).toBe(
    "- T4 ended a turn and still waits on wait_ci on #3: Deploy\n  > Because it is flaky.\n  > Re-ran it.",
  );
  expect(taskResultLines("T4", "Deploy", reply, false)).toBe("- T4 finished: Deploy\n  > Because it is flaky.\n  > Re-ran it.");
  expect(taskResultLines("T4", "Deploy", result("failed"), false, "a Monitor")).toBe("- T4 failed: Deploy\n  > x");
});

test("a turn a task ends while its Monitor waits is a quiet line; its last turn, waiting on nothing, wakes the lead", async () => {
  const k = tasksKit();
  void k.t.run();
  await k.spawn("Deploy", "read");
  k.threadRow("s1", "completed", "Deployed; my Monitor watches the rollout.", armed(k));
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed" });
  await until(() => k.t.get("T1")?.state === "done");
  expect(k.ports.wakes).toEqual([
    {
      r: P,
      kind: "quiet",
      fold: "task:T1",
      text: "- T1 ended a turn and still waits on a Monitor (QA finishes): Deploy\n  > Deployed; my Monitor watches the rollout.",
    },
  ]);
  // Its Monitor wakes it; this turn ends on nothing more to wait for: its final result wakes the lead.
  k.threadRow("s1", "running");
  k.thread("thread.started", "s1", { runId: "t1-woke-1" });
  await until(() => k.t.get("T1")?.state === "running");
  k.threadRow("s1", "completed", "Rollout healthy.");
  k.thread("thread.completed", "s1", { runId: "t1-woke-1", endCause: "completed" });
  await until(() => k.ports.wakes.length === 2);
  expect(k.ports.wakes[1]).toEqual({ r: P, kind: "task_result", fold: "task:T1", text: "- T1 finished: Deploy\n  > Rollout healthy." });
  k.hub.shutdown.abort();
});

test("a writer's quiet turn that opened a PR wakes its lead with it; the same PR on a later turn doesn't", async () => {
  const k = tasksKit();
  k.ports.branchPrAnswer = async () => "https://github.com/acme/shop/pull/12";
  void k.t.run();
  await k.spawn("Dark mode");
  k.threadRow("s1", "completed", "Opened the PR; waiting on CI with a Monitor.", armed(k));
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed" });
  await until(() => k.ports.prsFound.length === 1);
  expect(k.ports.wakes.map((w) => w.kind)).toEqual(["quiet", "task_result"]);
  expect(k.ports.wakes[1]?.text).toBe("- T1's PR: https://github.com/acme/shop/pull/12");
  // Woken by its Monitor, it pushes a fix and waits again: the PR is the one its lead knows.
  k.threadRow("s1", "running");
  k.thread("thread.started", "s1", { runId: "t1-woke-1" });
  await until(() => k.t.get("T1")?.state === "running");
  k.threadRow("s1", "completed", "Pushed the fix; waiting again.", armed(k));
  k.thread("thread.completed", "s1", { runId: "t1-woke-1", endCause: "completed" });
  await until(() => k.ports.prsFound.length === 2);
  expect(k.ports.wakes.slice(2).map((w) => w.kind)).toEqual(["quiet", "quiet"]);
  k.hub.shutdown.abort();
});

test("a quiet turn whose wait goes with no turn after wakes the lead with its result, on the second sweep", async () => {
  const k = tasksKit();
  void k.t.run();
  await k.spawn("Deploy", "read");
  k.threadRow("s1", "completed", "Watching the rollout.", armed(k));
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed" });
  await until(() => k.t.get("T1")?.state === "done");
  // Still waiting: nothing.
  k.t.sweepQuietEnds();
  expect(k.ports.wakes.map((w) => w.kind)).toEqual(["quiet"]);
  // Its Monitor went without waking it: one sweep leaves room for a wake on its way, the next tells the lead.
  k.threadRow("s1", "completed", "Watching the rollout.");
  k.t.sweepQuietEnds();
  expect(k.ports.wakes).toHaveLength(1);
  k.t.sweepQuietEnds();
  expect(k.ports.wakes[1]).toEqual({ r: P, kind: "task_result", fold: "task:T1", text: "- T1 finished: Deploy\n  > Watching the rollout." });
  // Once.
  k.t.sweepQuietEnds();
  expect(k.ports.wakes).toHaveLength(2);
  k.hub.shutdown.abort();
});

test("a task that still waits when the workspace starts is watched the same way", async () => {
  const k = tasksKit();
  await k.spawn("Deploy", "read");
  k.threadRow("s1", "completed", "Watching the rollout.", armed(k));
  k.clock.ms += 10 * 60_000;
  await k.t.sweep();
  expect(k.t.get("T1")?.state).toBe("done");
  // A new tasks area, as after a restart, finds it waiting.
  const { Tasks } = await import("../src/hub/tasks/index.ts");
  const again = new Tasks(k.hub, k.ports);
  void again.run();
  k.threadRow("s1", "completed", "Watching the rollout.");
  const before = k.ports.wakes.length;
  again.sweepQuietEnds();
  again.sweepQuietEnds();
  expect(k.ports.wakes.slice(before).map((w) => w.kind)).toEqual(["task_result"]);
  k.hub.shutdown.abort();
});

test("the turn that answers its lead's message wakes the lead, even while the task still waits", async () => {
  const k = tasksKit();
  void k.t.run();
  await k.spawn("Fix the flaky test", "read");
  k.threadRow("s1", "completed", "Pushed; my Monitor watches CI.", armed(k));
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed" });
  await until(() => k.t.get("T1")?.state === "done");
  expect(k.ports.wakes.map((w) => w.kind)).toEqual(["quiet"]);
  // The lead asks why; the reply ends with the Monitor still armed.
  await leadCall(k.hub, k.t, { ...k.lead, agent: { kind: "lead" as const } }, { op: "task_message", taskId: "T1", message: "Why did you re-run it?" });
  await until(() => k.t.get("T1")?.state === "running");
  const r2 = sendRunId({ machineId: "lab-a", threadId: "s1" }, k.ports.sends.at(-1)?.id as string);
  k.threadRow("s1", "completed", "Because the snapshot test is flaky; I re-ran it.", armed(k));
  k.thread("thread.started", "s1", { runId: r2 });
  k.thread("thread.completed", "s1", { runId: r2, endCause: "completed" });
  await until(() => k.ports.wakes.length === 2);
  expect(k.ports.wakes[1]).toEqual({
    r: P,
    kind: "task_result",
    fold: "task:T1",
    // Not "finished": the Monitor it still waits on wakes it again, and the lead must not take it as done.
    text: "- T1 ended a turn and still waits on a Monitor (QA finishes): Fix the flaky test\n  > Because the snapshot test is flaky; I re-ran it.",
  });
  // A later turn its Monitor starts is quiet again.
  k.threadRow("s1", "running");
  k.thread("thread.started", "s1", { runId: "t1-woke-1" });
  await until(() => k.t.get("T1")?.state === "running");
  k.threadRow("s1", "completed", "CI still running.", armed(k));
  k.thread("thread.completed", "s1", { runId: "t1-woke-1", endCause: "completed" });
  await until(() => k.ports.wakes.length === 3);
  expect(k.ports.wakes[2]?.kind).toBe("quiet");
  k.hub.shutdown.abort();
});

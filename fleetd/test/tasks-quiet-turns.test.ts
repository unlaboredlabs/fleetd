// What a task's end wakes its lead with: a final result, a failure or a new PR wakes it; a turn the task ends while it
// still waits (a Monitor, wait_ci) is a quiet line in the lead's next wake, unless its wait goes with no turn after.
import { expect, test } from "bun:test";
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

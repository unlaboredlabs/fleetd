// The routine ladder (tasks/ladder.ts), behind a bot's cheap-helpers switch: a routine job starts on Sonnet only while
// the switch is on, and a run of it that fails there restarts once, fresh, on Opus, whatever the bot's Agents pick.
import { expect, test } from "bun:test";
import type { Task } from "../src/shared/contracts.ts";
import { tasksKit, until } from "./tasks-kit.ts";

test("a routine job whose run fails on Sonnet restarts fresh on Opus, once; failing there, it ends failed", async () => {
  const k = tasksKit();
  k.ports.spawnProfile = (_r, ask) => (ask.routine === true ? "sonnet" : "opus");
  k.ports.climbProfile = (_r, profile) => (profile === "sonnet" ? "opus" : undefined);
  void k.t.run();
  await k.spawn("Rebase the dark mode PR", "write", { routine: true });
  expect(k.ports.launches.at(-1)?.request.profile).toBe("sonnet");
  k.ports.runs.set("s1", "r1");
  // A death no resume would fix: on its own it would end the task failed.
  k.thread("thread.failed", "s1", { runId: "r1", endCause: "failed", error: { class: "invalid_request", message: "the rebase went wrong" } });
  await until(() => k.ports.launches.length === 2);
  const climbed = k.t.get("T1") as Task;
  expect(k.ports.launches.at(-1)?.request.profile).toBe("opus");
  expect([climbed.state, climbed.profile, climbed.routine, climbed.recovery?.mode, climbed.recovery?.count]).toEqual(["running", "opus", true, "fresh", 0]);
  expect(climbed.recovery?.lastCauseText).toContain("moved up to opus");
  // On Opus it is any task: the same death ends it failed.
  const thread = climbed.threadRef!.threadId;
  k.ports.runs.set(thread, "r2");
  k.thread("thread.failed", thread, { runId: "r2", endCause: "failed", error: { class: "invalid_request", message: "the rebase went wrong" } });
  await until(() => k.t.get("T1")?.state === "failed");
  expect(k.ports.launches.length).toBe(2);
  k.hub.shutdown.abort();
});

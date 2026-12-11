// The routine ladder (tasks/ladder.ts), behind a bot's cheap-helpers switch: a routine job starts on Sonnet only while
// the switch is on, and a run of it that fails there restarts once, fresh, on the bot's Agents pick.
import { afterEach, expect, test } from "bun:test";
import { Registry } from "../src/hub/api/registry.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { LADDER_MODEL } from "../src/hub/tasks/ladder.ts";
import { spawnProfile } from "../src/hub/tasks/ports.ts";
import type { Task } from "../src/shared/contracts.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";
import { tasksKit, until } from "./tasks-kit.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0).reverse()) done();
});

test("a routine job runs on Sonnet only while its bot's cheap-helpers switch is on; any other job on the pick", async () => {
  const t = testHub();
  cleanups.push(t.done);
  const tools = new Registry();
  registerAll(tools);
  const set = async (on: boolean) => {
    const out = await tools.call(t.hub, caller("admin", true), "project_set", { ...PROJECT, cheapHelpers: on });
    if (!("output" in out)) throw new Error(JSON.stringify(out.error));
  };
  const modelOf = (ask: Parameters<typeof spawnProfile>[2]) => profiles(t.hub).chosen(spawnProfile(t.hub, PROJECT, ask)).model;
  const pick = modelOf({ kind: "write" });
  expect(pick).not.toBe(LADDER_MODEL);
  // Off, the default: routine or not, the pick.
  expect(modelOf({ kind: "write", routine: true })).toBe(pick);
  await set(true);
  expect(modelOf({ kind: "write", routine: true })).toBe(LADDER_MODEL);
  expect(modelOf({ kind: "review", routine: true })).toBe(LADDER_MODEL);
  expect(modelOf({ kind: "write" })).toBe(pick);
  // A lead that names a model gets it.
  expect(modelOf({ kind: "write", routine: true, model: "claude-opus-5-5" })).toBe("claude-opus-5-5");
  await set(false);
  expect(modelOf({ kind: "write", routine: true })).toBe(pick);
});

test("a routine job whose run fails on Sonnet restarts fresh on the Agents pick, once; failing there, it ends failed", async () => {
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
  // On the pick it is any task: the same death ends it failed.
  const thread = climbed.threadRef!.threadId;
  k.ports.runs.set(thread, "r2");
  k.thread("thread.failed", thread, { runId: "r2", endCause: "failed", error: { class: "invalid_request", message: "the rebase went wrong" } });
  await until(() => k.t.get("T1")?.state === "failed");
  expect(k.ports.launches.length).toBe(2);
  k.hub.shutdown.abort();
});

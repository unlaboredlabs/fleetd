// The routine ladder (tasks/ladder.ts), behind a bot's cheap-helpers switch: a routine job starts on Sonnet only while
// the switch is on, and a run of it that fails there restarts once, fresh, on Opus, whatever the bot's Agents pick.
import { afterEach, expect, test } from "bun:test";
import { Registry } from "../src/hub/api/registry.ts";
import { switches } from "../src/hub/projects/models.ts";
import { picks } from "../src/hub/projects/picks.ts";
import { profiles } from "../src/hub/projects/profiles.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { CLIMB_MODEL, HELPER_MODEL, LADDER_MODEL } from "../src/hub/tasks/cheap_rules.ts";
import { ledRoutine } from "../src/hub/tasks/ladder.ts";
import { hubTaskPorts, spawnProfile } from "../src/hub/tasks/ports.ts";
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
  const call = async (name: string, input: Record<string, unknown>) => {
    const out = await tools.call(t.hub, caller("admin", true), name, input);
    if (!("output" in out)) throw new Error(JSON.stringify(out.error));
  };
  const set = (on: boolean) => call("project_set", { ...PROJECT, cheapHelpers: on });
  // As an owner switches it in Settings › AI (ai_model_set).
  const sonnet = (enabled: boolean) => switches(t.hub).set(LADDER_MODEL, enabled);
  // The helpers' model, which the switch also needs (test/helpers.test.ts).
  switches(t.hub).set(HELPER_MODEL, true);
  const modelOf = (ask: Parameters<typeof spawnProfile>[2]) => profiles(t.hub).chosen(spawnProfile(t.hub, PROJECT, ask)).model;
  const pick = modelOf({ kind: "write" });
  expect(pick).not.toBe(LADDER_MODEL);
  // Off, the default: routine or not, the pick.
  expect(modelOf({ kind: "write", routine: true })).toBe(pick);
  // The catalog ships Sonnet switched off: the switch won't go on until it is, and says where.
  await expect(set(true)).rejects.toThrow(/switch it on in Settings › AI/);
  sonnet(true);
  // Still off: a routine job a lead put on Sonnet itself never moves up when its run fails; it ends as it does today.
  const ports = hubTaskPorts(t.hub);
  const onSonnet = spawnProfile(t.hub, PROJECT, { kind: "write", routine: true, model: LADDER_MODEL });
  expect(ports.climbProfile?.(PROJECT, onSonnet)).toBeUndefined();
  // A lead's job on Sonnet is routine only while the switch is on, and a review never.
  const led = (kind: string) => ledRoutine(t.hub.db.conn, PROJECT, { kind, model: LADDER_MODEL });
  expect(led("write")).toBe(false);
  await set(true);
  expect([led("write"), led("read"), led("review"), ledRoutine(t.hub.db.conn, PROJECT, { kind: "write" })]).toEqual([true, true, false, false]);
  expect(modelOf({ kind: "write", routine: true })).toBe(LADDER_MODEL);
  expect(modelOf({ kind: "review", routine: true })).toBe(LADDER_MODEL);
  expect(modelOf({ kind: "write" })).toBe(pick);
  // On, a run that fails on Sonnet moves up to Opus: from the shipped pick, and from a pick of Haiku (bare or routed)
  // or Sonnet, which would be a step down or none.
  const climb = () => profiles(t.hub).chosen(ports.climbProfile!(PROJECT, onSonnet)!).model;
  expect(climb()).toBe(CLIMB_MODEL);
  for (const model of [HELPER_MODEL, "proxy/claude-haiku-5-5", LADDER_MODEL]) {
    picks(t.hub).set(PROJECT, "agents", { model, reasoning: "high" });
    expect([model, climb()]).toEqual([model, CLIMB_MODEL]);
  }
  picks(t.hub).set(PROJECT, "agents", undefined);
  // Opus switched off: no step up, and the job ends failed as any task's does.
  switches(t.hub).set(CLIMB_MODEL, false);
  expect(ports.climbProfile?.(PROJECT, onSonnet)).toBeUndefined();
  switches(t.hub).set(CLIMB_MODEL, true);
  // A lead that names a model gets it.
  expect(modelOf({ kind: "write", routine: true, model: "claude-opus-5-5" })).toBe("claude-opus-5-5");
  // Sonnet switched off later: the job runs on the pick, not refused.
  sonnet(false);
  expect(modelOf({ kind: "write", routine: true })).toBe(pick);
  sonnet(true);
  await set(false);
  expect(modelOf({ kind: "write", routine: true })).toBe(pick);
});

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

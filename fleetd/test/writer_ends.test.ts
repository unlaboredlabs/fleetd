// A writer ends once its PR is open and leaves its CI and merge to the train (W1053 change 3): its CI wait on its own
// PR ends without waking it once the PR passed review and is green or merged, a merge wait it asked for still wakes it,
// and the train's send-back reaches it ended, continuing it in its thread.
import { expect, test } from "bun:test";
import { type CiReads, type Merge, pollCiWaits, type Read, type Target, targetUrl } from "../src/hub/tasks/ci_wait.ts";
import { PASSED_REVIEW, quietOwnWake, waitNext } from "../src/hub/tasks/ci_rules.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { leadCall } from "../src/hub/tasks/calls.ts";
import { PromptSet } from "../src/hub/prompts/set.ts";
import { tellWriter } from "../src/hub/train/back.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import { fixYourPr } from "../src/hub/train/prompts.ts";
import type { Train } from "../src/hub/train/service.ts";
import type { Change, ChangeState, ProjectRef } from "../src/shared/contracts.ts";
import { P, tasksKit, until } from "./tasks-kit.ts";

const PR = "https://github.com/acme/shop/pull/7";
const OTHER = "https://github.com/acme/shop/pull/8";
const GREEN: Read = { kind: "finished", label: "3f9c2ab", failing: [], total: 12 };
const RED: Read = { kind: "finished", label: "3f9c2ab", failing: ["check"], total: 12 };
const MERGED: Read = { kind: "over", why: "was merged" };

/** GitHub and the train as the test sets them: each PR's checks, its Change's state and writer. */
class Reads implements CiReads {
  reads = new Map<string, Read>();
  states = new Map<string, ChangeState>();
  writers = new Map<string, string>();
  merges = new Map<string, Merge>();
  read = async (t: Target) => this.reads.get(targetUrl(t)) ?? { kind: "running" };
  merge = async (_: ProjectRef, t: Target) => this.merges.get(targetUrl(t)) ?? { kind: "pending" };
  writer = (t: Target) => this.writers.get(targetUrl(t));
  state = (t: Target) => this.states.get(targetUrl(t));
}

/** T1, a writer whose turn ended once its PR #7 was open, in a project whose repo is acme/shop. */
async function ended() {
  const k = tasksKit();
  void k.t.run();
  await k.spawn("Search");
  k.threadRow("s1", "completed", `Opened ${PR}.`);
  k.thread("thread.completed", "s1", { runId: "r1" });
  await until(() => k.t.get("T1")?.state === "done");
  k.hub.db.conn
    .query(
      "INSERT INTO repos (machine_id, project_id, checkout_machine_id, checkout_project_id, name, repo_key) VALUES ('lab-a', 'p1', 'lab-a', 'p1', 'shop', 'github.com/acme/shop')",
    )
    .run();
  const agent = { projectRef: P, by: "lead:lab-a/p1", agent: { kind: "task" as const, taskId: "T1" } };
  const wait = (url: string, merged = false) => leadCall(k.hub, k.t, agent, { op: "wait_ci", url, ...(merged ? { merged } : {}) });
  const reads = new Reads();
  reads.writers.set(PR, "T1");
  const poll = () => pollCiWaits(k.t, k.hub.db.conn, k.clock.ms, reads);
  const waits = () => k.hub.db.conn.query<{ url: string }, []>("SELECT url FROM ci_waits").all().map((r) => r.url);
  let lastId: string | undefined;
  const sent = () => {
    const out = k.ports.sends.map((s) => s.message);
    lastId = k.ports.sends.at(-1)?.id ?? lastId;
    k.ports.sends = [];
    return out;
  };
  /** The run the last wake continued ends its turn. */
  const endTurn = async () => {
    await until(() => k.t.get("T1")?.state === "running");
    const runId = sendRunId({ machineId: "lab-a", threadId: "s1" }, lastId!);
    k.ports.runs.set("s1", runId);
    k.thread("thread.completed", "s1", { runId });
    await until(() => k.t.get("T1")?.state === "done");
  };
  return { ...k, wait, reads, poll, waits, sent, endTurn };
}

test("the writer's brief: end once the PR is open, wait on its own merge only for a live check or a stack, no polish pushes", () => {
  const brief = PromptSet.defaults().render("task.brief.write", { branch: "fleetd/T7-search", baseBranch: "main" });
  expect(brief).toContain("Once the PR is open, end your turn and leave its review, CI and merge to the train");
  expect(brief).toContain("come back to you as a new turn, even after you've ended");
  expect(brief).toContain("Wait on your own PR's merge only when your brief checks something live after it lands (a deploy, a release) or a PR of yours builds on it.");
  expect(brief).toContain("Once it passed review, don't push to it again for a non-blocking finding or polish");
  expect(brief).toContain("put what's worth doing in a follow-up PR");
  expect(brief).toContain("call `wait_ci` with its URL, never a Monitor polling GitHub");
  expect(brief).not.toContain("CI is watched for you");
});

test("a writer's own green or merged PR is no news once it passed review; red, unreviewed or another's still is", () => {
  for (const s of PASSED_REVIEW) expect(quietOwnWake(GREEN, s)).toBe(true);
  expect(quietOwnWake(MERGED, "merged")).toBe(true);
  // Not reviewed yet, back with its writer, or off the train: the line goes as before.
  for (const s of ["queued", "reviewing", "needs_rebase", "ci_failed", "refused", "abandoned"] as ChangeState[]) expect(quietOwnWake(GREEN, s)).toBe(false);
  expect(quietOwnWake(GREEN, undefined)).toBe(false);
  // Red checks, a PR closed unmerged, or one GitHub says merged while the train doesn't yet.
  expect(quietOwnWake(RED, "ready")).toBe(false);
  expect(quietOwnWake({ kind: "over", why: "was closed" }, "ready")).toBe(false);
  expect(quietOwnWake(MERGED, "ready")).toBe(false);
  expect(quietOwnWake({ kind: "running" }, "ready")).toBe(false);
});

test("wait_ci on its own PR tells the writer it needn't wait; on another's, the line is as it was", async () => {
  expect(waitNext(false)).not.toContain("your own PR");
  expect(waitNext(true)).not.toContain("your own PR");
  expect(waitNext(false, true)).toContain("this wait ends without waking you once it has passed review and its checks pass");
  expect(waitNext(true, true)).toContain("unless your brief checks something live after it lands or a PR of yours builds on it");
  const k = await ended();
  k.hub.db.conn.query("UPDATE tasks SET data = json_set(data, '$.pr', ?) WHERE n = 1").run(PR);
  expect(String((await k.wait(PR)).next)).toContain("It is your own PR");
  expect(String((await k.wait(OTHER)).next)).not.toContain("It is your own PR");
  k.hub.shutdown.abort();
});

test("an ended writer's CI wait on its own approved PR ends without waking it, green or merged", async () => {
  const k = await ended();
  await k.wait(PR);
  k.reads.reads.set(PR, GREEN);
  k.reads.states.set(PR, "ready");
  expect(await k.poll()).toBe(0);
  expect(k.sent()).toEqual([]);
  expect(k.waits()).toEqual([]);
  expect(k.t.get("T1")?.state).toBe("done");
  // Merged while it still waited: no wake either.
  await k.wait(PR);
  k.reads.reads.set(PR, MERGED);
  k.reads.states.set(PR, "merged");
  expect(await k.poll()).toBe(0);
  expect(k.waits()).toEqual([]);
  expect(k.t.get("T1")?.state).toBe("done");
  k.hub.shutdown.abort();
});

test("before review passes, on red, and on another writer's PR, the CI wait wakes as before", async () => {
  const k = await ended();
  await k.wait(PR);
  k.reads.reads.set(PR, GREEN);
  k.reads.states.set(PR, "reviewing");
  expect(await k.poll()).toBe(1);
  expect(k.sent()).toEqual([`CI you waited on (wait_ci) finished: ${PR} at 3f9c2ab: all 12 checks passed.`]);
  await k.endTurn();

  await k.wait(PR);
  k.reads.reads.set(PR, RED);
  k.reads.states.set(PR, "ready");
  expect(await k.poll()).toBe(1);
  expect(k.sent()[0]).toContain("1 of 12 checks failed: check");
  await k.endTurn();

  // Another writer's approved PR it builds on: its line is news to this one.
  await k.wait(OTHER);
  k.reads.writers.set(OTHER, "T9");
  k.reads.reads.set(OTHER, GREEN);
  k.reads.states.set(OTHER, "ready");
  expect(await k.poll()).toBe(1);
  expect(k.sent()[0]).toContain(`${OTHER} at 3f9c2ab: all 12 checks passed.`);
  k.hub.shutdown.abort();
});

test("a merge wait the writer asked for on its own PR still wakes it when the PR merges", async () => {
  const k = await ended();
  await k.wait(PR, true);
  k.reads.reads.set(PR, GREEN);
  k.reads.states.set(PR, "ready");
  expect(await k.poll()).toBe(0);
  k.reads.merges.set(PR, { kind: "merged" });
  expect(await k.poll()).toBe(1);
  expect(k.sent()).toEqual([`A PR you waited on to merge (wait_ci merged) has merged: ${PR}.`]);
  k.hub.shutdown.abort();
});

test("the train's send-back reaches a writer that ended with nothing armed: the hub's host continues it with Fix your PR", async () => {
  const k = await ended();
  expect(k.waits()).toEqual([]);
  // The train's own path to its writer: back.tellWriter through the hub's TrainHost onto the real tasks area.
  k.hub.area("tasks", () => k.t);
  const kept: string[] = [];
  const records = { get: () => undefined, endWait: () => {}, startWait: (_c: Change, kind: string, _h: string, _at: number, state: string) => kept.push(`${kind}:${state}`) };
  const train = { host: new HubHost(k.hub), records, nowMs: () => k.clock.ms } as unknown as Train;
  const change = {
    changeId: "X1",
    projectRef: P,
    workstreamId: k.w.workstreamId,
    taskId: "T1",
    repo: "acme/shop",
    prNumber: 7,
    prUrl: PR,
    branch: "fleetd/T1-search",
    headSha: "a".repeat(40),
    state: "ci_failed",
    lastError: "its CI failed: check",
  } as unknown as Change;
  const text = fixYourPr(PromptSet.defaults(), change, "the merge train's CI failed on it: check", "");
  expect(await tellWriter(train, change, "T1", text)).toBeUndefined();
  const t1 = k.t.get("T1")!;
  expect(t1.state).toBe("running");
  expect(t1.attempt).toBe(2);
  expect(k.ports.sends.at(-1)?.thread).toEqual({ machineId: "lab-a", threadId: "s1" });
  expect(k.ports.sends.at(-1)?.message).toContain(`Fix your PR ${PR} (X1): the merge train's CI failed on it: check.`);
  // Marked woken for this send-back, so the train's next pass doesn't continue it a second time.
  expect(kept).toEqual(["back:woken"]);
  k.hub.shutdown.abort();
});

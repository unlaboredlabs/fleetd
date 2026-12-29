// wait_ci with `merged` (W520): a PR's wait wakes its task when the PR
// merges, fails on the train or closes, read from the merge train; its checks finishing doesn't.
import { expect, test } from "bun:test";
import { type CiReads, type Merge, pollCiWaits, type Read, type Target, targetUrl } from "../src/hub/tasks/ci_wait.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { leadCall } from "../src/hub/tasks/calls.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { sweepWorktrees } from "../src/hub/tasks/worktrees.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { PortError } from "../src/hub/tasks/ports.ts";
import { P, tasksKit, until } from "./tasks-kit.ts";

const PR = "https://github.com/acme/shop/pull/7";
const PR2 = "https://github.com/acme/shop/pull/8";

test("a slow removal coalesces later pages and retires verified earlier threads even on the current machine", async () => {
  const kit = await ended();
  const gate = Promise.withResolvers<void>();
  try {
    const stored = TaskRecords.get(kit.hub.db.conn, "T1")!;
    const previous = ["first", "second"].map((threadId) => ({ machineId: "devbox", threadId }));
    stored.task.previousThreads = [...previous, { machineId: P.machineId, threadId: "earlier" }];
    TaskRecords.put(kit.hub.db.conn, stored);
    const remove = kit.ports.removeWorktree;
    kit.ports.removeWorktree = async (thread) => {
      await gate.promise;
      await remove(thread);
    };
    const first = kit.t.reconcileStorage("devbox", ["first"]);
    await kit.t.reconcileStorage("devbox", ["second", "first", "unknown"]);
    gate.resolve();
    await first;
    await kit.t.reconcileStorage(P.machineId, ["earlier", "unknown"]);
    expect(kit.ports.removed).toEqual(stored.task.previousThreads);
    expect(TaskRecords.worktreeRemoved(kit.hub.db.conn, "T1")).toBe(false);
  } finally {
    gate.resolve();
    kit.hub.shutdown.abort();
  }
});

test("a node's ledger corrects a stale removal receipt only after the current task's leases end", async () => {
  const kit = await ended();
  try {
    await kit.waitMerged(PR);
    kit.hub.db.conn.run("UPDATE tasks SET worktree = 'removed'");
    await kit.t.reconcileStorage(P.machineId, ["s1"]);
    expect(kit.ports.removed).toEqual([]);
    kit.hub.db.conn.run("DELETE FROM ci_waits");
    await kit.t.reconcileStorage("devbox", ["s1"]);
    expect(kit.ports.removed).toEqual([]);
    await kit.t.reconcileStorage(P.machineId, ["s1", "s1"]);
    expect(kit.ports.removed).toEqual([{ machineId: P.machineId, threadId: "s1" }]);
  } finally {
    kit.hub.shutdown.abort();
  }
});

/** GitHub as the test sets it: each target's read, running until set; each PR's way to merging, pending until set. */
class Reads implements CiReads {
  reads = new Map<string, Read>();
  merges = new Map<string, Merge>();
  read = async (t: Target) => this.reads.get(targetUrl(t)) ?? { kind: "running" };
  /** Whether each merge read was for the PR's own writer. */
  asked: boolean[] = [];
  merge = async (_: ProjectRef, t: Target, own: boolean) => (this.asked.push(own), this.merges.get(targetUrl(t)) ?? { kind: "pending" });
  writers = new Map<string, string>();
  writer = (t: Target) => this.writers.get(targetUrl(t));
  main: string[] = [];
  mainFailing = (_: string) => this.main;
}

/** T1, a writer that ended its turn waiting, in a project whose repo is acme/shop. */
async function ended() {
  const k = tasksKit();
  void k.t.run();
  await k.spawn("build on the seam");
  k.threadRow("s1", "completed", "Waiting on #7 and #8 to merge.");
  k.thread("thread.completed", "s1", { runId: "r1" });
  await until(() => k.t.get("T1")?.state === "done");
  k.hub.db.conn
    .query(
      "INSERT INTO repos (machine_id, project_id, checkout_machine_id, checkout_project_id, name, repo_key) VALUES ('lab-a', 'p1', 'lab-a', 'p1', 'shop', 'github.com/acme/shop')",
    )
    .run();
  const agent = { projectRef: P, by: "lead:lab-a/p1", agent: { kind: "task" as const, taskId: "T1" } };
  const waitMerged = (url: string) => leadCall(k.hub, k.t, agent, { op: "wait_ci", url, merged: true });
  const poll = (reads: Reads) => pollCiWaits(k.t, k.hub.db.conn, k.clock.ms, reads);
  const sent = () => {
    const out = k.ports.sends.map((s) => s.message);
    k.ports.sends = [];
    return out;
  };
  const finishTurn = async () => {
    k.thread("thread.completed", "s1");
    await k.t.sweep();
    await k.t.startsRecorded();
  };
  return { ...k, waitMerged, poll, sent, finishTurn };
}

test("an ended task waiting on two PRs to merge is woken as they merge", async () => {
  const k = await ended();
  const asked = await k.waitMerged(`${PR}/files`);
  expect(asked.url).toBe(PR);
  expect(String(asked.next)).toContain("when the PR merges");
  await k.waitMerged(PR2);
  const reads = new Reads();
  const green: Read = { kind: "finished", label: "3f9c2ab", failing: [], total: 12 };
  reads.reads.set(PR, green);
  reads.reads.set(PR2, green);
  expect(await k.poll(reads)).toBe(0);
  expect(k.sent()).toEqual([]);
  reads.merges.set(PR, { kind: "merged" });
  expect(await k.poll(reads)).toBe(1);
  reads.merges.set(PR2, { kind: "merged" });
  expect(await k.poll(reads)).toBe(1);
  expect(k.ports.sends).toHaveLength(1);
  await k.finishTurn();
  expect(k.sent()).toEqual([
    `A PR you waited on to merge (wait_ci merged) has merged: ${PR}.`,
    `A PR you waited on to merge (wait_ci merged) has merged: ${PR2}.`,
  ]);
  expect(await k.poll(reads)).toBe(0);
  k.hub.shutdown.abort();
});

test("a merge wait wakes early when its PR closes unmerged or is nobody's work any more, once for each case", async () => {
  const k = await ended();
  await k.waitMerged(PR);
  await k.waitMerged(PR2);
  const reads = new Reads();
  reads.merges.set(PR2, { kind: "over", why: "it was closed without merging" });
  expect(await k.poll(reads)).toBe(1);
  expect(k.sent()).toEqual([
    `A PR you waited on to merge (wait_ci merged) won't merge: ${PR2}: it was closed without merging. Ask your lead what to build on instead.`,
  ]);
  expect(await k.poll(reads)).toBe(0);
  reads.merges.set(PR, { kind: "failed", why: "it is on hold (its `hold` label)" });
  expect(await k.poll(reads)).toBe(1);
  await k.finishTurn();
  expect(k.sent()).toEqual([
    `A PR you waited on to merge (wait_ci merged) won't merge as things stand: ${PR}: it is on hold (its \`hold\` label). Ask your lead who takes it on, or what to build on instead; you still wait on it, and are woken when it merges.`,
  ]);
  expect(await k.poll(reads)).toBe(0);
  // Asked again while it still fails, it isn't told again.
  await k.waitMerged(PR);
  expect(await k.poll(reads)).toBe(0);
  reads.merges.set(PR, { kind: "pending" });
  expect(await k.poll(reads)).toBe(0);
  await k.finishTurn();
  reads.merges.set(PR, { kind: "failed", why: "it is on hold (its `hold` label)" });
  expect(await k.poll(reads)).toBe(1);
  reads.merges.set(PR, { kind: "merged" });
  expect(await k.poll(reads)).toBe(1);
  await k.finishTurn();
  expect(k.sent().length).toBe(2);
  expect(await k.poll(reads)).toBe(0);
  k.hub.shutdown.abort();
});

test("a writer's merge wait on its own PR still wakes it when the PR fails on the train", async () => {
  const k = await ended();
  await k.waitMerged(PR);
  const reads = new Reads();
  reads.writers.set(PR, "T1");
  reads.merges.set(PR, { kind: "failed", why: "its CI failed" });
  expect(await k.poll(reads)).toBe(1);
  expect(k.sent()[0]).toStartWith(`A PR you waited on to merge (wait_ci merged) failed on the merge train: ${PR}: its CI failed.`);
  expect(reads.asked).toEqual([true]);
  k.hub.shutdown.abort();
});

// Nov 12: T3085's first PR merged while it waited on that merge to open its next; the merge's worktree removal took
// its scratch dir, and its Postgres, 22 s before the wake continued it.
test("a merged PR's writer keeps its worktree while a wait of its own will continue it, and loses it once none is left", async () => {
  const k = await ended();
  await k.waitMerged(PR);
  const merged = () => k.thread("pr.merged", "s1", { taskId: "T1", prNumber: 7 });
  merged();
  await Bun.sleep(50);
  expect(k.ports.removed).toEqual([]);
  // The wake continues it; done again with nothing waiting, its next merge removes the worktree.
  const reads = new Reads();
  reads.merges.set(PR, { kind: "merged" });
  expect(await k.poll(reads)).toBe(1);
  await until(() => k.t.get("T1")?.state === "running");
  k.threadRow("s1", "completed", "Opened #9.");
  k.thread("thread.completed", "s1", { runId: sendRunId({ machineId: "lab-a", threadId: "s1" }, k.ports.sends.at(-1)!.id) });
  await until(() => k.t.get("T1")?.state === "done");
  merged();
  await until(() => k.ports.removed.length === 1);
  expect(k.ports.removed[0]?.threadId).toBe("s1");
  k.hub.shutdown.abort();
});

test("a writer done with its PR still on its way in keeps its installed packages until the PR is over or its order closes", async () => {
  const k = await ended();
  try {
    const change = (prUrl: string, data: Record<string, unknown> = {}) => k.hub.db.conn
      .query("INSERT INTO changes (repo, pr_number, state, machine_id, project_id, train_order, data) VALUES ('acme/shop', ?, 'ci', 'lab-a', 'p1', 1, ?)")
      .run(Number(prUrl.split("/").at(-1)), JSON.stringify({ prUrl, ...data }));
    const report = async () => {
      await k.t.reconcileStorage(P.machineId, ["s1"]);
      return k.ports.removed.splice(0).length;
    };
    change(PR, { taskId: "T1" });
    expect(await report()).toBe(0);
    k.hub.db.conn.run("UPDATE changes SET state = 'merged'");
    expect(await report()).toBe(1);
    // One the train found by its branch names no task: the PR's address does.
    const stored = TaskRecords.get(k.hub.db.conn, "T1")!;
    stored.task.result = { ...stored.task.result!, prUrl: PR2 };
    TaskRecords.put(k.hub.db.conn, stored);
    change(PR2);
    expect(await report()).toBe(0);
    k.ports.workstreamOf = () => ({ ...k.w, state: "done" });
    expect(await report()).toBe(1);
  } finally {
    k.hub.shutdown.abort();
  }
});

test("a writer's PR that is still looked up, read for the train or days in CI keeps its worktree from every clean-up", async () => {
  const k = tasksKit();
  const host = Promise.withResolvers<string | undefined>();
  const entering = new Set<string>();
  k.ports.branchPr = () => host.promise;
  k.ports.prEntering = (url) => entering.has(url);
  void k.t.run();
  try {
    await k.spawn("build it");
    k.threadRow("s1", "completed", "Opened a PR.");
    k.thread("thread.completed", "s1", { runId: "r1" });
    await until(() => k.t.get("T1")?.state === "done");
    const removed = async () => {
      await k.t.reconcileStorage(P.machineId, ["s1"]);
      await sweepWorktrees(k.t);
      return k.ports.removed.splice(0).length;
    };
    expect(TaskRecords.prLookupPending(k.hub.db.conn, "T1")).toBe(true);
    expect(await removed()).toBe(0);
    entering.add(PR);
    host.resolve(PR);
    await until(() => k.t.get("T1")?.result?.prUrl === PR);
    expect(await removed()).toBe(0);
    k.hub.db.conn
      .query("INSERT INTO changes (repo, pr_number, state, machine_id, project_id, train_order, data) VALUES ('acme/shop', 7, 'ci', 'lab-a', 'p1', 1, ?)")
      .run(JSON.stringify({ taskId: "T1", prUrl: PR }));
    entering.clear();
    k.clock.ms += 4 * 24 * 3600_000;
    expect(await removed()).toBe(0);
    // Enqueued by its lead, with no task, for a repo the agent spelled in another case.
    k.hub.db.conn.query("UPDATE changes SET data = ?").run(JSON.stringify({ prUrl: PR.toUpperCase() }));
    expect(await removed()).toBe(0);
    k.hub.db.conn.run("UPDATE changes SET state = 'refused'");
    expect(await removed()).toBeGreaterThan(0);
  } finally {
    host.resolve(undefined);
    k.hub.shutdown.abort();
  }
});

test("a finished reviewer or reader of an open PR gives its worktree up at the next report, like before", async () => {
  for (const kind of ["review", "read"] as const) {
    const k = tasksKit();
    try {
      k.hub.db.conn
        .query("INSERT INTO changes (repo, pr_number, state, machine_id, project_id, train_order, data) VALUES ('acme/shop', 7, 'ci', 'lab-a', 'p1', 1, ?)")
        .run(JSON.stringify({ prUrl: PR }));
      const { taskId } = await k.spawn("look at it", kind, { pr: PR });
      k.ports.removeErrors.set("s1", new PortError(true, "offline"));
      k.threadRow("s1", "completed", "approved");
      k.thread("thread.completed", "s1", { runId: "r1" });
      await k.t.sweep();
      expect(k.t.get(taskId)?.state).toBe("done");
      k.ports.removeErrors.clear();
      await k.t.reconcileStorage(P.machineId, ["s1"]);
      expect(k.ports.removed.map((t) => t.threadId)).toEqual(["s1"]);
    } finally {
      k.hub.shutdown.abort();
    }
  }
});

test("a wake that comes during its worktree's removal stops the removal, then continues the agent", async () => {
  const k = await ended();
  const removing = Promise.withResolvers<void>();
  const stopped: string[] = [];
  try {
    k.ports.removeWorktree = () => removing.promise;
    k.ports.stopRemoval = async (thread) => {
      stopped.push(thread.threadId);
      removing.reject(new Error("session s1 not removed: its agent was woken"));
    };
    const removal = k.t.reconcileStorage(P.machineId, ["s1"]);
    expect(stopped).toEqual([]);
    await k.t.message({ projectRef: P, by: "lead:lab-a/p1" }, "T1", "CI passed");
    await until(() => k.t.get("T1")?.state === "running");
    await removal;
    expect(stopped).toEqual(["s1"]);
    expect(k.sent()).toEqual(["CI passed"]);
    expect(TaskRecords.worktreeRemoved(k.hub.db.conn, "T1")).toBe(false);
  } finally {
    removing.resolve();
    k.hub.shutdown.abort();
  }
});

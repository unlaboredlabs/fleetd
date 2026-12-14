import { afterEach, expect, test } from "bun:test";
import type { Change, Task } from "../src/shared/contracts.ts";
import { CAP_LAUNCH_AHEAD } from "../src/shared/node_link.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { chat } from "../src/hub/chat/index.ts";
import { executors } from "../src/hub/executor/index.ts";
import { sendRunId } from "../src/hub/executor/sessions.ts";
import { leads } from "../src/hub/leads/index.ts";
import { bindInput, chatInput } from "../src/hub/leads/inputs.ts";
import { LeadWakes } from "../src/hub/leads/lead_wakes.ts";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { recoveryExpired, withRecovery } from "../src/hub/leads/stalled.ts";
import { link } from "../src/hub/link/server.ts";
import { fillHolds } from "../src/hub/prs/index.ts";
import { row, rowCtx } from "../src/hub/prs/join.ts";
import { WriteError, WriteQueue } from "../src/hub/queue/index.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { tasks } from "../src/hub/tasks/index.ts";
import { pollCiWaits, targetUrl, waitCi } from "../src/hub/tasks/ci_wait.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { tellWriter } from "../src/hub/train/back.ts";
import { trainArea } from "../src/hub/train/index.ts";
import { writerOf } from "../src/hub/train/next.ts";
import { BACK_IDLE_MS } from "../src/hub/train/notes.ts";
import { WAIT_BACK } from "../src/hub/train/records.ts";
import { tempHome } from "./helpers.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";
import { workstream } from "./work-kit.ts";

const repo = "acme/web";
const head = "a".repeat(40);
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

function rig() {
  const { hub, clock, done } = testHub();
  cleanups.push(done);
  const order = workstream(hub, PROJECT, "Ship web");
  const { train, host } = trainArea(hub);
  tasks(hub);
  const createdAt = new Date(clock.ms).toISOString();
  const writer = (state: Task["state"], pr?: string) => TaskRecords.create(hub.db.conn, {
    taskId: "", projectRef: PROJECT, workstreamId: order.workstreamId, kind: "write", state, title: "Update web", prompt: "", attempt: 1, createdAt, ...(pr ? { pr } : {}),
  });
  const labels: { name: string }[] = [];
  train.github.pull = async (_, number) => ({ number, title: "Web", draft: false, state: "open", merged: false, head: { ref: "web", sha: head }, base: { ref: "main" }, labels });
  train.github.defaultBranch = async () => "main";
  train.github.checkRuns = async () => [];
  const park = (number: number, task: Task, extra: Partial<Change> = {}) => train.records.create({
    changeId: "", projectRef: PROJECT, workstreamId: order.workstreamId, repo, prNumber: number, prUrl: `https://github.com/${repo}/pull/${number}`,
    branch: "web", headSha: head, state: "needs_rebase", lastError: "conflicts with main", taskId: task.taskId, reviews: [], createdAt, updatedAt: createdAt, ...extra,
  });
  const wait = (task: Task, url: string, merge = true) => hub.db.conn.query("INSERT INTO ci_waits (task_id, url, created_ms, merged) VALUES (?, ?, ?, ?)").run(task.taskId, url, clock.ms, merge ? "" : null);
  const scan = async () => {
    clock.ms += BACK_IDLE_MS;
    await train.refresh(repo);
  };
  const preview = () => leads(hub).wakes.digest(PROJECT);
  return { hub, order, train, host, labels, writer, park, wait, scan, preview, clock };
}

for (const state of ["needs_rebase", "ci_failed"] as const) {
  test(`${state} follows a writer who took over by result URL alone`, async () => {
    const kit = rig();
    const change = kit.park(7, kit.writer("done"), { state });
    const owner = kit.writer("done");
    TaskRecords.put(kit.hub.db.conn, { task: { ...owner, result: { at: owner.createdAt, status: "done", prUrl: change.prUrl, tail: "" } } });
    kit.writer("running", change.prUrl + "1");
    const sent: string[] = [];
    kit.host.messageTask = async (_, __, taskId) => { sent.push(taskId); };
    await kit.train.tellAuthor(change, state);
    expect(sent).toEqual([owner.taskId]);
  });
}

test("an explicit older writer remains assigned until a new takeover", async () => {
  const kit = rig();
  const chosen = kit.writer("running");
  const change = kit.park(7, kit.writer("done", `https://github.com/${repo}/pull/7`));
  await kit.train.enqueue(PROJECT, { taskId: chosen.taskId, prUrl: change.prUrl });
  expect(writerOf(kit.train, change.prUrl)).toBe(chosen.taskId);
  const successor = kit.writer("running", change.prUrl);
  expect(writerOf(kit.train, change.prUrl)).toBe(successor.taskId);
});

test("another open order can take over only by naming the PR and the replaced writer", async () => {
  const kit = rig();
  const old = kit.writer("failed");
  const change = kit.park(7, old);
  const other = workstream(kit.hub, PROJECT, "Recover web");
  const sibling = { ...old, taskId: "", state: "running" as const, workstreamId: other.workstreamId, pr: change.prUrl };
  TaskRecords.create(kit.hub.db.conn, sibling);
  expect(writerOf(kit.train, change.prUrl)).toBe(old.taskId);
  const takeover = { ...sibling, notDuplicateOf: [old.taskId] };
  const owner = TaskRecords.create(kit.hub.db.conn, takeover);
  const sent: string[] = [];
  kit.host.messageTask = async (_, __, taskId) => { sent.push(taskId); };
  await kit.train.tellAuthor(change, "conflicts with main");
  expect(sent).toEqual([owner.taskId]);
  const local = kit.writer("running", change.prUrl);
  const competing = { ...sibling, notDuplicateOf: [owner.taskId] };
  TaskRecords.create(kit.hub.db.conn, competing);
  expect(writerOf(kit.train, change.prUrl)).toBe(local.taskId);
});

for (const source of ["local", "recovery", "separate recovery", "recovery back to local"]) {
  test(`the last writer gets the first wake through a takeover: ${source}`, async () => {
    const kit = rig();
    const first = kit.writer("failed", `https://github.com/${repo}/pull/7`);
    const change = kit.park(7, first);
    const other = workstream(kit.hub, PROJECT, "Recover web");
    const replace = (notDuplicateOf: string[], order = other) => {
      const task = { ...first, taskId: "", workstreamId: order.workstreamId, state: "running" as const, notDuplicateOf };
      return TaskRecords.create(kit.hub.db.conn, task);
    };
    const order = source === "separate recovery" ? workstream(kit.hub, PROJECT, "First recovery") : other;
    const middle = source === "local" ? kit.writer("done", change.prUrl) : replace([first.taskId], order);
    kit.wait(middle, change.prUrl);
    const current = replace([first.taskId, middle.taskId], source === "recovery back to local" ? kit.order : other);
    const sent: string[] = [];
    kit.host.messageTask = async (_, __, taskId) => { sent.push(taskId); };
    await kit.train.tellAuthor(change, "conflicts with main");
    const service = tasks(kit.hub);
    service.message = async (_, taskId) => {
      sent.push(taskId);
      return service.get(taskId)!;
    };
    await pollCiWaits(service, kit.hub.db.conn, kit.clock.ms, {
      writer: target => writerOf(kit.train, targetUrl(target)),
      read: async () => ({ kind: "running" }),
      merge: async () => ({ kind: "merged" }),
    });
    expect(sent).toEqual([current.taskId, current.taskId]);
  });
}

test("closing the original order cannot drop a recovery writer's inherited merge wait alongside its CI wait", async () => {
  const kit = rig();
  const first = kit.writer("done", `https://github.com/${repo}/pull/7`);
  const change = kit.park(7, first, { state: "reviewing" });
  const service = tasks(kit.hub);
  const arm = (task: Task, merge: boolean) => waitCi(service, kit.hub.db.conn, kit.clock.ms, task.taskId, change.prUrl, merge);
  arm(first, true);
  const other = workstream(kit.hub, PROJECT, "Recover web");
  const takeover = { ...first, taskId: "", workstreamId: other.workstreamId, state: "running" as const, notDuplicateOf: [first.taskId] };
  const current = TaskRecords.create(kit.hub.db.conn, takeover);
  arm(current, false);
  expect(writerOf(kit.train, change.prUrl)).toBe(current.taskId);
  kit.train.update(change.changeId, undefined, stored => ({ ...stored, state: "merged" }));
  service.endFor(PROJECT, kit.order.workstreamId);
  const sent: string[] = [];
  service.message = async (_, taskId) => {
    sent.push(taskId);
    return service.get(taskId)!;
  };
  await pollCiWaits(service, kit.hub.db.conn, kit.clock.ms, {
    writer: target => writerOf(kit.train, targetUrl(target)), state: () => "merged",
    read: async () => ({ kind: "over", why: "was merged" }), merge: async () => ({ kind: "merged" }),
  });
  expect(sent).toEqual([current.taskId]);
});

for (const late of [false, true]) {
  test(`green CI ${late ? "after review" : "during review"} does not consume an inherited merge wait`, async () => {
    const kit = rig();
    const old = kit.writer("running", `https://github.com/${repo}/pull/7`);
    const change = kit.park(7, old, { state: late ? "ready" : "reviewing" });
    const current = kit.writer("running", change.prUrl);
    if (!late) kit.wait(old, change.prUrl);
    kit.wait(current, change.prUrl, false);
    const sent: string[] = [];
    const service = tasks(kit.hub);
    service.message = async (_, taskId, text) => {
      sent.push(`${taskId}: ${text.split(" ")[0]}`);
      return service.get(taskId)!;
    };
    const state = () => kit.train.records.get(change.changeId)!.state;
    const poll = () => pollCiWaits(service, kit.hub.db.conn, kit.clock.ms, {
      writer: target => writerOf(kit.train, targetUrl(target)), state,
      read: async () => {
        if (late) kit.wait(old, change.prUrl);
        return { kind: "finished", label: head, failing: [], total: 1 };
      },
      merge: async () => state() === "merged" ? { kind: "merged" } : { kind: "pending" },
    });
    await poll();
    const green = late ? [] : [`${current.taskId}: CI`];
    expect(sent).toEqual(green);
    kit.train.update(change.changeId, undefined, stored => ({ ...stored, state: "merged" }));
    await poll();
    expect(sent).toEqual([...green, `${current.taskId}: A`]);
  });
}

for (const scenario of ["mixed waits", "skipped writer", "late wait"]) {
  test(`a pending merge reaches only the current writer: ${scenario}`, async () => {
    const kit = rig();
    const url = `https://github.com/${repo}/pull/7`;
    const original = kit.writer("running", scenario === "late wait" ? undefined : url);
    const change = kit.park(7, original, { state: "ready" });
    const waiting = scenario === "skipped writer" ? kit.writer("running", url) : original;
    const owner = kit.writer("running", url);
    if (scenario === "late wait") await kit.train.enqueue(PROJECT, { taskId: owner.taskId, prUrl: url });
    kit.wait(waiting, url);
    if (scenario === "mixed waits") kit.wait(owner, url, false);
    kit.train.update(change.changeId, undefined, current => ({ ...current, state: "merged" }));
    const service = tasks(kit.hub);
    const sent: string[] = [];
    service.message = async (_, taskId) => {
      sent.push(taskId);
      return service.get(taskId)!;
    };
    await pollCiWaits(service, kit.hub.db.conn, kit.clock.ms, {
      writer: target => writerOf(kit.train, targetUrl(target)),
      state: () => "merged",
      read: async () => ({ kind: "over", why: "was merged" }),
      merge: async () => ({ kind: "merged" }),
    });
    expect(sent).toEqual([owner.taskId]);
  });
}

for (const merged of [false, true]) {
  test(`a takeover transfers only the old writer's ${merged ? "merge" : "CI"} wait`, async () => {
    const kit = rig();
    const old = kit.writer("failed");
    const change = kit.park(7, old);
    const dependent = kit.writer("done");
    kit.wait(old, change.prUrl, merged);
    kit.wait(dependent, change.prUrl, merged);
    const owner = kit.writer("done", change.prUrl);
    const service = tasks(kit.hub);
    const sent: string[] = [];
    service.message = async (_, taskId) => {
      sent.push(taskId);
      return service.get(taskId)!;
    };
    await pollCiWaits(service, kit.hub.db.conn, kit.clock.ms, {
      writer: target => writerOf(kit.train, targetUrl(target)),
      read: async () => ({ kind: "finished", label: head, failing: ["tests"], total: 1 }),
      merge: async () => ({ kind: "merged" }),
    });
    expect(sent.sort()).toEqual([dependent.taskId, owner.taskId]);
  });
}

test("a takeover during a CI read keeps the replacement's own merge wait instead of waking either writer twice", async () => {
  const kit = rig();
  const old = kit.writer("done");
  const change = kit.park(7, old);
  kit.wait(old, change.prUrl, false);
  const service = tasks(kit.hub);
  const sent: string[] = [];
  let merged = false;
  service.message = async (_, taskId) => {
    sent.push(taskId);
    return service.get(taskId)!;
  };
  const poll = () => pollCiWaits(service, kit.hub.db.conn, kit.clock.ms, {
    writer: target => writerOf(kit.train, targetUrl(target)),
    state: () => merged ? "merged" : "reviewing",
    read: async () => {
      if (merged) return { kind: "over", why: "was merged" };
      kit.wait(kit.writer("done", change.prUrl), change.prUrl);
      return { kind: "finished", label: head, failing: ["tests"], total: 1 };
    },
    merge: async () => ({ kind: "merged" }),
  });
  expect(await poll()).toBe(0);
  merged = true;
  expect(await poll()).toBe(1);
  expect(sent).toEqual(["T2"]);
});

test("an active sibling does not hide a change whose writer failed after the train woke it", async () => {
  const kit = rig();
  const change = kit.park(7, kit.writer("failed"));
  kit.train.records.startWait(change, WAIT_BACK, head, kit.clock.ms, "woken");
  kit.writer("running", `https://github.com/${repo}/pull/8`);
  await kit.scan();
  expect(kit.preview()).toContain("Recovery needed: acme/web#7");
});

test("a refused transfer from a cancelled writer leaves the change pending", async () => {
  const kit = rig();
  const writer = kit.writer("cancelled");
  const change = kit.park(7, writer);
  kit.host.spawnWriter = async () => { throw new Error("refused"); };
  expect(await tellWriter(kit.train, change, writer.taskId, "Fix it")).toContain("refused");
  await kit.scan();
  expect(kit.preview()).toContain("Recovery needed: acme/web#7");
});

test("a merge wait on the writer's own blocked change is not a recovery", async () => {
  const kit = rig();
  const writer = kit.writer("done");
  const change = kit.park(7, writer, { state: "ci_failed", lastError: "CI failed: tests" });
  kit.train.records.startWait(change, WAIT_BACK, head, kit.clock.ms, "woken");
  kit.wait(writer, change.prUrl);
  await kit.scan();
  expect(kit.preview()).toContain("Recovery needed: acme/web#7");
  expect(kit.preview()).toContain("waiting on this PR cannot unblock it");
});

test("the train observes the live PR and actual waits without altering gates or starting a writer", async () => {
  const kit = rig();
  const pr = kit.park(7, kit.writer("done"));
  kit.writer("queued", pr.prUrl);
  const stacked = kit.writer("done");
  kit.park(8, stacked);
  kit.wait(stacked, pr.prUrl);
  const checks = kit.writer("done");
  const red = kit.park(9, checks, { state: "ci_failed", lastError: "CI failed: tests" });
  kit.wait(checks, red.prUrl, false);
  const helper = kit.writer("done");
  kit.park(10, helper);
  TaskRecords.put(kit.hub.db.conn, { task: { ...kit.writer("running"), helperOf: helper.taskId, kind: "read" } });
  kit.park(11, kit.writer("running"));
  kit.park(12, kit.writer("idle"));
  await kit.scan();
  expect(kit.preview()).not.toContain("Recovery needed:");
  expect(kit.train.records.get(red.changeId)).toEqual(red);
});

test("a replacement on the PR keeps ownership while waiting on its dependency", async () => {
  const kit = rig();
  const change = kit.park(7, kit.writer("cancelled"));
  const successor = kit.writer("running", change.prUrl);
  await kit.scan();
  kit.wait(successor, `https://github.com/${repo}/pull/8`);
  TaskRecords.put(kit.hub.db.conn, { task: { ...successor, state: "done" } });
  await kit.scan();
  expect(kit.preview()).not.toContain("Recovery needed:");
  kit.hub.db.conn.query("DELETE FROM ci_waits WHERE task_id = ?").run(successor.taskId);
  kit.wait(successor, change.prUrl);
  await kit.scan();
  expect(kit.preview()).toContain("Recovery needed:");
});

test("an open question or live Monitor defers recovery until the wait ends", async () => {
  const kit = rig();
  const watching = kit.writer("done");
  const threadRef = { machineId: PROJECT.machineId, threadId: "watcher" };
  TaskRecords.put(kit.hub.db.conn, { task: { ...watching, threadRef } });
  store(kit.hub).threadUpsert({ thread: {
    ...threadRef, projectId: PROJECT.projectId, status: "idle", lastProgressAt: watching.createdAt,
    watchingUntil: new Date(kit.clock.ms + BACK_IDLE_MS + 1).toISOString(),
  } as never });
  kit.park(7, watching);
  const asking = kit.writer("done");
  kit.park(8, asking);
  kit.hub.db.conn.query("INSERT INTO task_questions (task_id, question_id, asked_ms, question) VALUES (?, 'q', ?, 'Which base?')").run(asking.taskId, kit.clock.ms);
  await kit.scan();
  expect(kit.preview()).not.toContain("Recovery needed:");
  tasks(kit.hub).answered(asking.taskId, "q");
  await kit.scan();
  expect(kit.preview().match(/Recovery needed:/g)).toHaveLength(2);
});

test("a held, superseded or stopped change drops out; an accepted handoff clears Shipping immediately", async () => {
  const kit = rig();
  const change = kit.park(7, kit.writer("cancelled"));
  const shipping = () => {
    const ctx = rowCtx([]);
    fillHolds(kit.hub, ctx, [change]);
    return row(repo, undefined, change, ctx)?.queue?.reason;
  };
  await kit.scan();
  expect(shipping()).toContain("no accepted handoff");
  kit.labels.push({ name: "hold" });
  await kit.scan();
  expect(kit.preview()).not.toContain("Recovery needed:");
  kit.labels.pop();
  await kit.scan();
  expect(kit.preview()).toContain("Recovery needed:");
  kit.writer("running", change.prUrl);
  expect(shipping()).toBe("conflicts with main");
  kit.park(8, kit.writer("failed"));
  kit.park(9, kit.writer("failed"));
  await kit.scan();
  kit.park(8, kit.writer("done"), { state: "merged" });
  expect(kit.preview()).not.toContain("acme/web#8");
  expect(kit.preview()).toContain("acme/web#9");
  leads(kit.hub).records.workstreamPut({ ...kit.order, state: "stopped" });
  expect(kit.preview()).not.toContain("Recovery needed:");
});

test("stale red CI and a failed screen gate need reconciliation, not clearance", async () => {
  const kit = rig();
  const writer = kit.writer("failed");
  TaskRecords.put(kit.hub.db.conn, { task: { ...writer, recovery: { count: 3, max: 3, streak: 1, lastCause: "failed", lastCauseText: "offline" } } });
  const ci = kit.park(7, writer, { state: "ci_failed", lastError: "CI failed: tests" });
  const screen = kit.park(8, kit.writer("done"), { state: "reviewing", lastError: "waiting for a new head: checked on screens: step 2 failed twice" });
  kit.train.github.checkRuns = async () => [{ id: 2, name: "tests", status: "completed", conclusion: "success", head_sha: head }];
  kit.train.gate.again = async () => ({ kind: "blocked" });
  await kit.scan();
  expect(kit.preview()).toContain("exhausted automatic retries");
  expect(kit.preview()).toContain("check runs read on this head were green");
  expect(kit.preview()).toContain("compare the failed check with the current user steps");
  for (const change of [ci, screen]) expect(kit.train.records.get(change.changeId)).toEqual(change);
});

const thread = { machineId: PROJECT.machineId, threadId: "lead" };
const starter = { personId: "ada", name: "Ada" };

function delivery() {
  const kit = rig();
  const { hub, order, clock } = kit;
  hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('ada', 'Ada', 'owner', 1), ('bo', 'Bo', 'member', 2)");
  leads(hub).records.workstreamPut({ ...order, startedBy: starter });
  leads(hub).records.leadPut({ projectRef: PROJECT, threadId: thread.threadId, startedAt: order.createdAt, sessionGeneration: 1 });
  const sent: { text: string; id: string }[] = [];
  const wiring = leadWiring(hub);
  wiring.ports.send = async (_, text, id) => { sent.push({ text, id }); return false; };
  const wake = async (...orders: string[]) => {
    const flush: (() => void)[] = [];
    const wakes = new LeadWakes(hub, () => new Promise(resolve => flush.push(resolve)));
    for (const workstreamId of orders) wakes.trigger(PROJECT, { kind: "line", line: "task_result", workstreamId, text: "Result" });
    clock.ms += 10_000;
    for (const release of flush) release();
    await new Promise<void>(resolve => setImmediate(resolve));
    return sent.at(-1)!;
  };
  return { ...kit, sent, wake, wiring };
}

test("each blocker goes once, only on an independent eligible wake, even across restarts and failed sends", async () => {
  const kit = delivery();
  const { hub, order, wake } = kit;
  const first = kit.park(7, kit.writer("failed"));
  const second = kit.park(8, kit.writer("cancelled"));
  await kit.scan();
  expect(kit.sent).toHaveLength(0);
  // Ada's too: a wake splits per payer, and this one stays a mixed wake of two orders.
  const other = workstream(hub, PROJECT, "Other order");
  leads(hub).records.workstreamPut({ ...other, startedBy: starter });
  expect((await wake(order.workstreamId, other.workstreamId)).text).not.toContain("Recovery needed:");
  expect((await wake(other.workstreamId)).text).not.toContain("Recovery needed:");
  kit.wiring.hooks.leadWorking = () => true;
  expect((await wake(order.workstreamId)).text).not.toContain("Recovery needed:");
  kit.wiring.hooks.leadWorking = () => false;
  const send = kit.wiring.ports.send;
  kit.wiring.ports.send = async () => { throw new Error("refused send"); };
  await wake(order.workstreamId);
  kit.wiring.ports.send = send;
  const receipt = await wake(order.workstreamId);
  expect(receipt.text.match(/Recovery needed:/g)).toHaveLength(2);
  await kit.scan();
  expect((await wake(order.workstreamId)).text).not.toContain("Recovery needed:");
  recoveryExpired(hub, receipt.id);
  kit.train.records.put({ ...second, state: "abandoned" });
  expect((await wake(order.workstreamId)).text.match(/Recovery needed:/g)).toHaveLength(1);
  kit.train.records.put({ ...first, lastError: "conflicts with release" });
  await kit.scan();
  expect((await wake(order.workstreamId)).text).toContain("conflicts with release");
  expect((await wake(order.workstreamId)).text).not.toContain("Recovery needed:");
});

test("concurrent dispatchers share a receipt across restarts, but not across revisions", async () => {
  const kit = delivery();
  const { hub, order, train } = kit;
  const change = kit.park(7, kit.writer("failed"));
  await kit.scan();
  const dispatch = (id: string) => withRecovery(new Hub(hub.config, hub.db, hub.clock), PROJECT,
    { kind: "order", workstreamId: order.workstreamId }, id, "Update", async text => text);
  const sent = await Promise.all([dispatch("one"), dispatch("two")]);
  expect(sent.join("\n").match(/Recovery needed:/g)).toHaveLength(1);
  expect(await dispatch("restart")).toBe("Update");
  const pull = await train.github.pull(repo, change.prNumber);
  const next = "b".repeat(40);
  train.github.pull = async () => ({ ...pull, head: { ...pull.head, sha: next } });
  train.records.put({ ...change, headSha: next });
  await kit.scan();
  expect(await dispatch("next")).toContain("Recovery needed: acme/web#7 at bbbbbbbbbbbb");
  recoveryExpired(hub, "one");
  expect(await dispatch("again")).toBe("Update");
});

test("a lost acknowledgement never frees a notice for a different request", async () => {
  const kit = delivery();
  const { hub, order } = kit;
  kit.park(7, kit.writer("failed"));
  await kit.scan();
  const input = { kind: "order", workstreamId: order.workstreamId } as const;
  const ack = Promise.withResolvers<void>();
  const first = withRecovery(hub, PROJECT, input, "first", "Update", async text => { await ack.promise; return text; });
  kit.clock.ms += BACK_IDLE_MS;
  const restarted = new Hub(hub.config, hub.db, hub.clock);
  const second = await withRecovery(restarted, PROJECT, input, "second", "Next", async text => text);
  ack.resolve();
  expect(await first).toContain("Recovery needed:");
  expect(second).toBe("Next");
});

async function freshDelivery() {
  const kit = delivery();
  const { hub, order } = kit;
  leads(hub).records.workstreamPut({ ...order, startedBy: starter, source: { at: order.createdAt, by: "human", channel: "app", text: order.title } });
  kit.park(7, kit.writer("failed"));
  await kit.scan();
  const input = { kind: "order", workstreamId: order.workstreamId } as const;
  const at = new Date(kit.clock.ms).toISOString();
  store(hub).threadUpsert({ thread: { ...thread, projectId: PROJECT.projectId, title: "lead", status: "idle", headline: "", latestMessageTail: "", lastProgressAt: at, stale: true, asOf: at } });
  const capable = (target: Hub, machine = PROJECT.machineId) => (link(target) as unknown as { capabilities: Map<string, Set<string>> }).capabilities
    .set(machine, new Set([CAP_LAUNCH_AHEAD]));
  capable(hub);
  return { ...kit, input, capable };
}

test.each(["accepted", "refused"])("moving a fresh lead keeps the update and releases its recovery only if refused: %s", async outcome => {
  const kit = await freshDelivery();
  const { hub, input, order, wiring } = kit;
  kit.capable(hub, "devbox");
  const received: string[] = [];
  const queue = hub.area("write_queue", () => new WriteQueue(hub, {
    isConnected: machine => machine === "devbox",
    awaitLive: async (_, signal) => new Promise(resolve => signal?.addEventListener("abort", () => resolve())),
    sendWith: async (_, text) => {
      received.push(text);
      if (outcome === "refused") throw new Error("refused");
      return {};
    },
  }));
  wiring.ports.launch = async machine => `${machine}-fresh`;
  try {
    await leads(hub).freshIfDue(PROJECT, "Update", input);
    expect(hub.db.all("SELECT sent_ms FROM queued_writes")).toEqual([{ sent_ms: null }]);
    expect(await leads(hub).moveLead(PROJECT, "devbox", "offline")).toBe(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(received).toHaveLength(1);
    expect(received[0]).toContain("Update\n\nRecovery needed: acme/web#7");
    expect(hub.db.all("SELECT 1 FROM queued_writes")).toHaveLength(0);
    recoveryExpired(hub);
    if (outcome === "refused") expect((await kit.wake(order.workstreamId)).text).toContain("Recovery needed: acme/web#7");
    expect((await kit.wake(order.workstreamId)).text).not.toContain("Recovery needed:");
  } finally {
    queue.stop();
  }
});

test("a crash preparing a fresh session leaves recovery for its first durable turn", async () => {
  const { hub, wiring, input, capable } = await freshDelivery();
  const snapshot = tempHome();
  cleanups.push(snapshot.done);
  wiring.ports.launch = async () => {
    await Promise.resolve();
    hub.db.conn.query("VACUUM INTO ?").run(`${snapshot.dir}/hub.sqlite`);
    throw new Error("interrupted launch");
  };
  await expect(leads(hub).freshIfDue(PROJECT, "Update", input)).rejects.toThrow("interrupted launch");
  const db = HubDb.open(snapshot.dir);
  const restarted = new Hub({ ...hub.config, home: snapshot.dir }, db, hub.clock);
  capable(restarted);
  const received: string[] = [];
  const queue = restarted.area("write_queue", () => new WriteQueue(restarted, {
    isConnected: () => true,
    awaitLive: async () => {},
    sendWith: async (_, text) => { received.push(text); return {}; },
  }));
  try {
    recoveryExpired(restarted);
    expect(leads(restarted).wakes.digest(PROJECT)).toContain("Recovery needed: acme/web#7");
    leadWiring(restarted).ports.launch = async (_, args) => {
      expect(args.ahead).toBe(true);
      expect(args.prompt).not.toContain("Recovery needed:");
      return "fresh-lead";
    };
    await leads(restarted).freshIfDue(PROJECT, "Next update", input);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(received).toHaveLength(1);
    expect(received[0]).toContain("Next update\n\nRecovery needed: acme/web#7");
    expect(leads(restarted).wakes.digest(PROJECT)).not.toContain("Recovery needed:");
  } finally {
    queue.stop();
    db.close();
  }
});

test.each(["open", "stopped", "held before handoff", "held after handoff", "held with lost acknowledgement", "held with partial delivery"] as const)("a connected recovery rechecks the order on replay with the original request: %s", async state => {
  const kit = delivery();
  const { hub, order } = kit;
  kit.park(7, kit.writer("failed"));
  const partial = state === "held with partial delivery";
  const lost = state === "held with lost acknowledgement" || partial;
  if (partial) kit.park(8, kit.writer("failed"));
  await kit.scan();
  const input = { kind: "order", workstreamId: order.workstreamId } as const;
  const request = "connected";
  bindInput(hub, PROJECT, thread, sendRunId(thread, request), input);
  const snapshot = tempHome();
  cleanups.push(snapshot.done);
  const queue = new WriteQueue(hub, {
    isConnected: () => true,
    awaitLive: async () => {},
    sendWith: async () => {
      hub.db.conn.query("VACUUM INTO ?").run(`${snapshot.dir}/hub.sqlite`);
      return {};
    },
  });
  await withRecovery(hub, PROJECT, input, request, "Update", text => queue.send(thread, text, request));
  await new Promise<void>(resolve => setImmediate(resolve));
  queue.stop();
  const db = HubDb.open(snapshot.dir);
  const restarted = new Hub({ ...hub.config, home: snapshot.dir }, db, hub.clock);
  const received: { id: string; text: string }[] = [];
  const { train } = trainArea(restarted);
  tasks(restarted);
  train.github.defaultBranch = kit.train.github.defaultBranch;
  train.github.checkRuns = kit.train.github.checkRuns;
  let held: number | undefined;
  train.github.pull = async (repo, number) => ({ ...await kit.train.github.pull(repo, number), labels: number === held ? [{ name: "hold" }] : [] });
  const scan = async (number?: number) => {
    held = number;
    kit.clock.ms += BACK_IDLE_MS;
    await train.refresh(repo);
  };
  const executor = executors(restarted);
  executor.settled = async () => {};
  executor.call = async (_, _op, call) => {
    const first = received[0]!;
    if (call.op !== "window" || call.itemId !== first.id) throw new Error(call.op);
    return { kind: "window", entries: [{ kind: "message", role: "user", id: first.id, runId: first.id, text: first.text, createdAt: order.createdAt }] };
  };
  executor.callPatient = async (_, _op, call) => {
    if (call.op !== "send") throw new Error(call.op);
    received.push({ id: call.runId, text: call.text });
    if (lost && received.length === 1) {
      await scan(partial ? 8 : undefined);
      throw new WriteError("MachineNotConnected", "acknowledgement lost", undefined, true);
    }
    const different = state === "held after handoff" || call.text !== received[0]!.text;
    return { kind: "sent", runId: call.runId, queued: false, ...(different ? { differentText: true as const } : {}) };
  };
  const replay = new WriteQueue(restarted, {
    isConnected: () => true,
    awaitLive: async () => {},
    sendWith: executor.sendWith.bind(executor),
  });
  try {
    recoveryExpired(restarted);
    if (state === "stopped") leads(restarted).records.workstreamPut({ ...order, startedBy: starter, state });
    if (state.startsWith("held")) await scan(7);
    replay.start();
    await new Promise<void>(resolve => setImmediate(resolve));
    const id = sendRunId(thread, request);
    const attempt = { id, text: state === "open" || partial ? expect.stringContaining(`Update\n\nRecovery needed: acme/web#${partial ? 8 : 7}`) : "Update" };
    expect(received).toEqual(lost ? [attempt, { id, text: "Update" }] : [attempt]);
    expect(db.all("SELECT 1 FROM queued_writes")).toHaveLength(0);
    if (held) await scan();
    const next = await withRecovery(restarted, PROJECT, input, "next", "Next", async text => text);
    if (state === "held before handoff" || lost) expect(next).toContain("Recovery needed: acme/web#7");
    else expect(next).toBe("Next");
    expect(next).not.toContain("acme/web#8");
    expect(await withRecovery(restarted, PROJECT, input, "again", "Again", async text => text)).toBe("Again");
  } finally {
    replay.stop();
    db.close();
  }
});

test("an offline write keeps its ordinary text but rechecks each recovery before first handoff", async () => {
  const kit = delivery();
  const { hub, order } = kit;
  const merged = kit.park(7, kit.writer("failed"));
  kit.park(8, kit.writer("failed"));
  await kit.scan();
  const input = { kind: "order", workstreamId: order.workstreamId } as const;
  bindInput(hub, PROJECT, thread, sendRunId(thread, "offline"), input);
  const received: string[] = [];
  const queue = (online: boolean) => new WriteQueue(hub, {
    isConnected: () => online,
    awaitLive: async (_, signal) => new Promise(resolve => signal?.addEventListener("abort", () => resolve())),
    sendWith: async (_, text) => { received.push(text); return {}; },
  });
  const offline = queue(false);
  await withRecovery(hub, PROJECT, input, "offline", "Ordinary update", text => offline.send(thread, text, "offline"));
  kit.park(9, kit.writer("failed"));
  await kit.scan();
  bindInput(hub, PROJECT, thread, sendRunId(thread, "mixed"), input);
  await withRecovery(hub, PROJECT, input, "mixed", "Mixed update", text => offline.send(thread, text, "mixed"));
  bindInput(hub, PROJECT, thread, sendRunId(thread, "mixed"), { kind: "unknown" });
  offline.stop();
  kit.train.records.put({ ...merged, state: "merged" });
  await kit.scan();
  const online = queue(true);
  online.start();
  await new Promise<void>(resolve => setImmediate(resolve));
  online.stop();
  expect(received).toHaveLength(2);
  expect(received[0]).toStartWith("Ordinary update\n\nRecovery needed: acme/web#8");
  expect(received[0]).not.toContain("acme/web#7");
  expect(received[1]).toBe("Mixed update");
  expect(kit.preview()).toContain("Recovery needed: acme/web#9");
});

test("only the starter's own message carries a personal follow-up", async () => {
  const kit = delivery();
  const { hub } = kit;
  kit.park(7, kit.writer("done"));
  await kit.scan();
  const add = (person: typeof starter) => chat(hub).add(PROJECT, { author: "human", person, text: "Update?", delivery: "turn" }).message;
  const own = add(starter);
  const other = add({ personId: "bo", name: "Bo" });
  const send = (...messages: typeof own[]) => withRecovery(hub, PROJECT, chatInput(...messages), "chat", "Update?", async text => text);
  expect(await send(other)).toBe("Update?");
  expect(await send(own, other)).toBe("Update?");
  expect(await send(own)).toContain("Recovery needed:");
  expect(await send(own)).toBe("Update?");
});

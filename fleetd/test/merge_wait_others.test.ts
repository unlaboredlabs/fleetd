// What an agent waiting on somebody else's PR (wait_ci with `merged`) hears of it: nothing while its writer fixes a
// failure, and which case it is once nobody works on it: closed, its writer failed or stopped, its order closed, on hold.
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Change, Task } from "../src/shared/contracts.ts";
import { mergeOf } from "../src/hub/tasks/ci_wait.ts";
import { taskHooks } from "../src/hub/tasks/ports.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { trainArea } from "../src/hub/train/index.ts";
import { start } from "../src/hub/train/loops.ts";
import { BACK_IDLE_MS, BLOCKED_PREFIX, HELD, peopleUnread } from "../src/hub/train/notes.ts";
import { testHub } from "./hub-helpers.ts";
import { workstream } from "./work-kit.ts";

const NOW = Date.parse("2026-11-08T10:00:00.000Z");
const at = (ms: number) => new Date(ms).toISOString();
const PR = "https://github.com/acme/web/pull/7";
const TARGET = { kind: "pr" as const, repo: "acme/web", number: 7 };

function rig() {
  const { hub, clock, done } = testHub(NOW);
  const { workstreamId, projectRef } = workstream(hub, { machineId: "lab-a", projectId: "p1" }, "Ship web");
  const { train } = trainArea(hub);
  const pull = { state: "open", merged: false, mergeable: true };
  train.github.pull = async (_, number) => ({ number, title: "Web", draft: false, ...pull, head: { ref: "web", sha: "a".repeat(40) }, base: { ref: "main" }, labels: [] });
  start(hub);
  /** A writer in `state`, which it ended `ago` ms before now. */
  const writer = (state: Task["state"], ago = BACK_IDLE_MS, more: Partial<Task> = {}) =>
    TaskRecords.create(hub.db.conn, {
      taskId: "", projectRef, workstreamId, kind: "write", state, title: "Update web", prompt: "", attempt: 1, createdAt: at(NOW - 2 * BACK_IDLE_MS),
      ...(["done", "failed", "cancelled"].includes(state) ? { endedAt: at(NOW - ago) } : {}), ...more,
    } as Task);
  const change = (state: Change["state"], lastError: string | undefined, task?: Task) =>
    train.records.create({
      changeId: "", projectRef, workstreamId, repo: "acme/web", prNumber: 7, prUrl: PR, branch: "web", headSha: "a".repeat(40), state,
      ...(lastError ? { lastError } : {}), ...(task ? { taskId: task.taskId } : {}), reviews: [], createdAt: at(NOW - 2 * BACK_IDLE_MS), updatedAt: at(NOW - BACK_IDLE_MS),
    });
  const closeOrder = () => hub.db.conn.run("UPDATE workstreams SET state = 'done', data = json_set(data, '$.state', 'done')");
  const heard = (own = false, ref = projectRef) => mergeOf(taskHooks(hub).train?.merges, ref, TARGET, own);
  return { hub, train, projectRef, clock, pull, writer, change, closeOrder, heard, done };
}
let r: ReturnType<typeof rig>;
beforeEach(() => void (r = rig()));
afterEach(() => r.done());

const PENDING = { kind: "pending" as const };
const failed = (why: string) => ({ kind: "failed" as const, why });

test("a failure the PR's writer is on is no news to the others, and is to the writer", async () => {
  r.change("ci_failed", "unit is red", r.writer("running"));
  expect(await r.heard()).toEqual(PENDING);
  expect(await r.heard(true)).toEqual(failed("its CI failed"));
});

test("a PR closed without merging", async () => {
  r.pull.state = "closed";
  expect(await r.heard()).toEqual({ kind: "over", why: "it was closed without merging" });
});

test("a PR whose writer failed, once nobody took it over for half an hour", async () => {
  r.change("ci_failed", "unit is red", r.writer("failed", BACK_IDLE_MS - 1));
  expect(await r.heard()).toEqual(PENDING);
  r.clock.ms += 1;
  expect(await r.heard()).toEqual(failed("its CI failed, and its writer failed with nobody taking it over"));
  // Another agent started for it has it in hand.
  r.writer("running", 0, { pr: PR });
  expect(await r.heard()).toEqual(PENDING);
});

test("a PR whose writer was stopped", async () => {
  r.change("needs_rebase", "conflicts with main", r.writer("cancelled"));
  expect(await r.heard()).toEqual(failed("it conflicts with its base and is back with its writer, and its writer was stopped with nobody taking it over"));
});

test("a PR whose writer ended without fixing what its review found", async () => {
  r.change("reviewing", `${BLOCKED_PREFIX}1 blocking finding`, r.writer("done"));
  expect(await r.heard()).toEqual(failed("its review found blocking issues, and its writer ended without fixing it"));
});

const BLOCKED = `${BLOCKED_PREFIX}1 blocking finding`;
const LEFT = failed("its review found blocking issues, and its writer ended without fixing it");

test("a PR whose long review just found something gives its writer half an hour from then", async () => {
  const change = r.change("reviewing", undefined, r.writer("done"));
  const { train } = trainArea(r.hub);
  train.note(change.changeId, BLOCKED);
  expect(await r.heard()).toEqual(PENDING);
  r.clock.ms += BACK_IDLE_MS - 1;
  expect(await r.heard()).toEqual(PENDING);
  // More findings go to it: half an hour from those.
  train.note(change.changeId, `${BLOCKED_PREFIX}2 blocking findings`);
  r.clock.ms += BACK_IDLE_MS - 1;
  expect(await r.heard()).toEqual(PENDING);
  r.clock.ms += 1;
  expect(await r.heard()).toEqual(LEFT);
});

test("a PR whose ended writer waits on its checks, unless it conflicts and gets none, or on its merge", async () => {
  const writer = r.writer("done");
  const change = r.change("reviewing", BLOCKED, writer);
  const wait = (merged: string | null) => {
    r.hub.db.conn.run("DELETE FROM ci_waits");
    r.hub.db.conn.run("INSERT INTO ci_waits (task_id, url, created_ms, merged) VALUES (?, ?, ?, ?)", [writer.taskId, PR, NOW, merged]);
  };
  wait(null);
  expect(await r.heard()).toEqual(PENDING);
  wait("");
  expect(await r.heard()).toEqual(LEFT);
  wait(null);
  r.hub.db.conn.run("UPDATE changes SET state = 'needs_rebase', data = json_set(data, '$.state', 'needs_rebase', '$.lastError', 'conflicts with main') WHERE n = ?", [Number(change.changeId.slice(1))]);
  expect(await r.heard()).toEqual(failed("it conflicts with its base and is back with its writer, and its writer ended without fixing it"));
});

test("a PR whose ended writer waits for its lead's answer", async () => {
  const writer = r.writer("done");
  r.change("reviewing", BLOCKED, writer);
  r.hub.db.conn.run("INSERT INTO task_questions (task_id, question_id, asked_ms, question) VALUES (?, 'q', ?, 'Build?')", [writer.taskId, NOW]);
  expect(await r.heard()).toEqual(PENDING);
  r.hub.db.conn.run("DELETE FROM task_questions");
  expect(await r.heard()).toEqual(LEFT);
});

test("a PR whose ended writer has a helper at work on it, heard from another bot", async () => {
  const writer = r.writer("done");
  r.change("ci_failed", "unit is red", writer);
  const other = { ...r.projectRef, projectId: "p2" };
  const helper = r.writer("running", 0, { kind: "read", helperOf: writer.taskId });
  expect(await r.heard(false, other)).toEqual(PENDING);
  r.hub.db.conn.run("DELETE FROM tasks WHERE n = ?", [Number(helper.taskId.slice(1))]);
  expect(await r.heard(false, other)).toEqual(failed("its CI failed, and its writer ended without fixing it"));
});

test("a PR whose ended writer waits on its checks, once its base no longer conflicts with the same head", async () => {
  const writer = r.writer("done");
  const change = r.change("ci_failed", "unit is red", writer);
  r.hub.db.conn.run("INSERT INTO ci_waits (task_id, url, created_ms, merged) VALUES (?, ?, ?, NULL)", [writer.taskId, PR, NOW]);
  r.train.github.checkRuns = async () => [];
  const read = async (mergeable: boolean) => {
    r.pull.mergeable = mergeable;
    r.train.invalidatePull(change.repo, 7);
    r.clock.ms += 60_000;
    await r.train.refresh(change.repo);
    return r.heard();
  };
  const left = failed("its CI failed, and its writer ended without fixing it");
  expect(await read(false)).toEqual(left);
  expect(await read(true)).toEqual(PENDING);
  expect(await read(false)).toEqual(left);
});

test("a PR whose people's reviews couldn't be read yet has nothing for its writer to fix", async () => {
  r.change("reviewing", peopleUnread("acme/web"), r.writer("done"));
  expect(await r.heard()).toEqual(PENDING);
});

test("a PR whose order is closed, unless the train is already merging it", async () => {
  const change = r.change("reviewing", undefined, r.writer("done"));
  expect(await r.heard()).toEqual(PENDING);
  r.closeOrder();
  expect(await r.heard()).toEqual(failed("it hasn't merged yet, and its order is closed"));
  trainArea(r.hub).train.update(change.changeId, undefined, (c) => ({ ...c, state: "merging" }));
  expect(await r.heard()).toEqual(PENDING);
});

test("a PR on hold", async () => {
  r.change("ready", HELD, r.writer("running"));
  expect(await r.heard()).toEqual(failed("it is on hold (its `hold` label)"));
});

test("a PR not on the train yet, by its writer", async () => {
  expect(await r.heard()).toEqual(PENDING);
  r.writer("failed", BACK_IDLE_MS, { result: { prUrl: PR } } as Partial<Task>);
  expect(await r.heard()).toEqual(failed("it is not on the train yet, and its writer failed with nobody taking it over"));
  r.writer("running", 0, { pr: PR });
  expect(await r.heard()).toEqual(PENDING);
});

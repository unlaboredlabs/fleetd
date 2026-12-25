// A PR taken over by another agent of its order, which pushes to the opener's branch and says so nowhere: from then on
// the review's findings, red CI and conflicts go to it alone, once. And when the agent that should fix a PR hasn't
// started, its lead hears.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { Task, ThreadRef } from "../src/shared/contracts.ts";
import type { ThreadItem } from "../src/shared/sessions.ts";
import { executors } from "../src/hub/executor/index.ts";
import { pushesOf } from "../src/hub/executor/pushes.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { trainArea } from "../src/hub/train/index.ts";
import { start } from "../src/hub/train/loops.ts";
import { writerOf } from "../src/hub/train/next.ts";
import { keepPushes } from "../src/hub/train/pushes.ts";
import { UNSTARTED_MS } from "../src/hub/train/unstarted.ts";
import { testHub } from "./hub-helpers.ts";
import { Kit, PROJECT, REPO } from "./train_kit.ts";
import { workstream } from "./work-kit.ts";

setDefaultTimeout(30_000);
const cleanups: (() => void)[] = [];
afterEach(() => { for (const done of cleanups.splice(0)) done(); });

const AT = "2026-11-08T10:00:00.000Z";
const later = (sec: number) => new Date(Date.parse(AT) + sec * 1000).toISOString();
const ran = (command: string, output = "", more: Partial<ThreadItem> = {}, exitCode = 0): ThreadItem =>
  ({ id: "i1", runId: "r1", title: "Bash", startedAt: AT, updatedAt: AT, status: "completed", ...more, kind: { type: "command", command, output, exitCode } });
const pushItem = (branch: string, at: string, repo = "acme/web") =>
  ran(`git push origin HEAD:${branch}`, `To https://github.com/${repo}.git\n   ab12cd3..ef45ab6  HEAD -> ${branch}\n`, { id: at, updatedAt: at, completedAt: at });

test("a finished command's pushes are the branches git says it updated, or its own words name when git said nothing", () => {
  const branches = (...a: Parameters<typeof ran>) => pushesOf(ran(...a)).map((p) => `${p.repo ?? ""}#${p.branch}`);
  const to = "To https://github.com/Acme/web.git\n";
  expect(branches("git push origin HEAD:fix/a", `${to}   ab12cd3..ef45ab6  HEAD -> fix/a\n`)).toEqual(["acme/web#fix/a"]);
  expect(branches("git push --force-with-lease", `${to} + ab12cd3...ef45ab6 fix/a -> fix/a (forced update)\n`)).toEqual(["acme/web#fix/a"]);
  expect(branches("bun run check && git push -u origin fix/a", "ok\nTo git@github.com:acme/web.git\n * [new branch]      fix/a -> fix/a\nbranch 'fix/a' set up to track 'origin/fix/a'.\n")).toEqual(["acme/web#fix/a"]);
  // A push whose output was kept short, or thrown away.
  expect(branches("git push -q origin HEAD:refs/heads/fix/a")).toEqual(["#fix/a"]);
  expect(branches("cd web && git -c a.b=c push origin +HEAD:fix/a >/dev/null 2>&1; echo pushed", "pushed\n")).toEqual(["#fix/a"]);
  // One that pushed nothing: refused, up to date, failed, still running, tried only, a deletion, a fetch, other words.
  expect(branches("git push origin HEAD:fix/a", `${to} ! [rejected]        HEAD -> fix/a (fetch first)\nerror: failed to push some refs\n`, {}, 1)).toEqual([]);
  expect(branches("git push origin HEAD:fix/a | tail -3", " ! [rejected]        HEAD -> fix/a (fetch first)\n")).toEqual([]);
  expect(branches("git push origin fix/a", "Everything up-to-date\n")).toEqual([]);
  expect(branches("git push origin fix/a", "", { status: "failed" }, 128)).toEqual([]);
  expect(branches("git push origin fix/a", "", { status: "running" })).toEqual([]);
  expect(branches("git push --dry-run origin fix/a")).toEqual([]);
  // A dry run prints what a real push does: it counts for nothing, and the real one beside it still counts.
  const would = `${to}   ab12cd3..ef45ab6  fix/a -> fix/a\n`;
  for (const flag of ["--dry-run", "-n", "-un", "--dry"]) expect(branches(`git push ${flag} origin fix/a`, would)).toEqual([]);
  expect(branches("git push origin fix/a \\\n  --dry-run 2>&1 | tail -2", would)).toEqual([]);
  expect(branches("git --no-pager push --dry-run origin fix/a", would)).toEqual([]);
  expect(branches("git push -n origin fix/a && git push origin fix/a", would + would)).toEqual(["acme/web#fix/a"]);
  expect(branches("git push -n origin fix/a && git push -q origin fix/a", would)).toEqual(["#fix/a"]);
  expect(branches("git push -n origin fix/a; git push origin fix/a", `${would}${to} ! [rejected]        fix/a -> fix/a (fetch first)\n`, {}, 1)).toEqual([]);
  expect(branches("git push origin --delete fix/a", `${to} - [deleted]         fix/a\n`)).toEqual([]);
  expect(branches("git push origin :fix/a")).toEqual([]);
  expect(branches('git push origin HEAD:"$BRANCH"')).toEqual([]);
  expect(branches("git fetch origin && echo push", "From https://github.com/acme/web\n   ab12cd3..ef45ab6  main -> origin/main\n")).toEqual([]);
  expect(branches("grep -rn 'git push origin main' docs")).toEqual([]);
});

/** A kit whose agent `n` runs, with nothing said of any PR, and pushes to `branch`. */
function takeover() {
  const k = new Kit();
  cleanups.push(() => k.done());
  const take = (n: number, workstreamId: string, ...branches: string[]) => {
    const taskId = `T${n}`;
    const threadId = `thread-${n}`;
    k.host.tasks.set(taskId, { taskId, projectRef: PROJECT, workstreamId, kind: "write", state: "running" });
    k.host.underWay.push({ taskId, workstreamId, text: "Take it over" });
    k.db.conn.query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) VALUES (?, ?, ?, ?, 'running', ?, ?)")
      .run(n, PROJECT.machineId, PROJECT.projectId, workstreamId, threadId, JSON.stringify({ taskId, projectRef: PROJECT, workstreamId, kind: "write", state: "running", branch: `fleetd/${taskId}-own` }));
    keepPushes(k.db, { machineId: PROJECT.machineId, threadId }, branches.flatMap((branch) => pushesOf(pushItem(branch, later(1), REPO))));
  };
  const told = (n: number, part: string) => k.host.sends.filter(([, text]) => text.includes(`/pull/${n}`) && text.includes(part)).map(([taskId]) => taskId);
  return { k, take, told };
}

test("red CI and a conflict go once to the agent that took the PRs over by pushing to their branches, though nobody named it", async () => {
  const { k, take, told } = takeover();
  k.pr(10, "fleetd/T10-a", { "shared.md": "ten\n" });
  k.pr(11, "fleetd/T11-b", { "red.md": "eleven\n" });
  k.pr(12, "fleetd/T12-c", { "red.md": "twelve\n" });
  const change = await k.enqueue(10);
  await k.enqueue(11);
  await k.enqueue(12);
  take(20, change.workstreamId, "fleetd/T10-a", "fleetd/T11-b");
  k.commitMain({ "shared.md": "main\n" });
  k.gh.runs = () => [{ id: 1, name: "ci", status: "completed", conclusion: "failure", html_url: `https://github.com/${REPO}/actions/runs/1/job/2` }];
  await k.settle(20);
  await k.settle();
  expect([10, 11, 12].map((n) => k.change(n).state)).toEqual(["needs_rebase", "ci_failed", "ci_failed"]);
  expect(told(10, "conflicts with main")).toEqual(["T20"]);
  // Red on its own head, then on the head the train rebased.
  for (const part of ["leaves it out of every batch", "the merge train did not merge it"]) {
    expect(told(11, part)).toEqual(["T20"]);
    // The PR it didn't push to stays with its own writer.
    expect(told(12, part)).toEqual(["T12"]);
  }
  expect(k.host.sends.map(([taskId]) => taskId).sort()).toEqual(["T12", "T12", "T20", "T20", "T20"]);
});

test("a review's must-fix goes once to the agent that took the PR over by a push; one the lead names holds against earlier pushes", async () => {
  const { k, take, told } = takeover();
  const reviews = withReviews(k.train, k.host);
  k.pr(10, "fleetd/T10-a", { "a.txt": "a\n" });
  const change = await k.enqueue(10);
  take(20, change.workstreamId, "fleetd/T10-a");
  const finding = { severity: "blocking", path: "a.txt", line: 1, claim: "a.txt:1 breaks", repro: { command: "bun test x.test.ts", output: "1 fail", test: "test('x', () => expect(f()).toBe(1));" } };
  k.db.conn.query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES ('T50', NULL, ?, 1, 0, ?)")
    .run(change.headSha, JSON.stringify({ taskId: "T50", prHeadSha: change.headSha, blocking: 1, nonBlocking: 0, summary: "ran the nearest tests", findings: [finding] }));
  await reviews.handle({ seq: 0, eventType: "review.verdict", data: { taskId: "T50", prHeadSha: change.headSha, blocking: 1, nonBlocking: 0 } });
  await k.settle();
  expect(k.change(10).taskId).toBe("T20");
  expect(told(10, "a.txt:1 breaks")).toEqual(["T20"]);
  k.host.tasks.set("T15", { taskId: "T15", projectRef: PROJECT, workstreamId: change.workstreamId, kind: "write", state: "running" });
  await k.train.enqueue(PROJECT, { taskId: "T15", prUrl: change.prUrl });
  expect(told(10, "a.txt:1 breaks")).toEqual(["T20", "T15"]);
  expect(k.train.withWriter(k.change(10)).taskId).toBe("T15");
});

function rig() {
  const { hub, clock, done } = testHub(Date.parse(AT));
  cleanups.push(done);
  const { workstreamId, projectRef } = workstream(hub, { machineId: "lab-a", projectId: "p1" }, "Ship web");
  const { train, host } = trainArea(hub);
  const head = "a".repeat(40);
  const labels = new Map<number, string>();
  train.github.pull = async (_, number) => ({ number, title: "Web", draft: false, state: "open", merged: false, head: { ref: "web", sha: head }, base: { ref: "main" }, labels: labels.has(number) ? [{ name: labels.get(number)! }] : [] });
  train.github.defaultBranch = async () => "main";
  train.github.checkRuns = async () => [];
  const writer = (state: Task["state"], more: Partial<Task> = {}) => {
    const task = TaskRecords.create(hub.db.conn, { taskId: "", projectRef, workstreamId, kind: "write", state, title: "Update web", prompt: "", attempt: 1, createdAt: AT, ...more } as Task);
    const threadRef: ThreadRef = { machineId: projectRef.machineId, threadId: `thread-${task.taskId}` };
    const stored = { ...task, branch: `fleetd/${task.taskId}-web`, ...(state === "queued" ? {} : { threadRef }) };
    TaskRecords.put(hub.db.conn, { task: stored });
    return { ...stored, threadId: threadRef.threadId };
  };
  const park = (prNumber: number, task: { taskId: string; branch: string }) => train.records.create({
    changeId: "", projectRef, workstreamId, repo: "acme/web", prNumber, prUrl: `https://github.com/acme/web/pull/${prNumber}`,
    branch: task.branch, headSha: head, state: "needs_rebase", lastError: "conflicts with main", taskId: task.taskId, reviews: [], createdAt: AT, updatedAt: AT,
  });
  return { hub, clock, projectRef, train, host, labels, writer, park };
}

test("an agent's push on its machine's stream makes it the PR's writer, until another pushes; the opener's own pushes keep no row", async () => {
  const { hub, projectRef, train, writer, park } = rig();
  start(hub);
  const opener = writer("running");
  const change = park(7, opener);
  const push = (threadId: string, at: string) =>
    executors(hub).handleFrame(projectRef.machineId, { t: "thread_event", sessionId: threadId, at, event: { type: "item", ...pushItem(opener.branch, at) } });
  const rows = () => hub.db.all("SELECT head FROM train_waits WHERE kind = 'pushed'");
  push(opener.threadId, AT);
  expect(rows()).toEqual([]);
  expect(writerOf(train, change.prUrl)).toBe(opener.taskId);
  const taker = writer("running");
  push(taker.threadId, later(5));
  expect(writerOf(train, change.prUrl)).toBe(taker.taskId);
  // The opener's earlier push, read again when its thread is followed afresh, takes nothing back; a later one does.
  push(opener.threadId, AT);
  expect(writerOf(train, change.prUrl)).toBe(taker.taskId);
  push(opener.threadId, later(9));
  expect(writerOf(train, change.prUrl)).toBe(opener.taskId);
  // One started for the PR since then takes it from the one that last pushed.
  const named = writer("running", { pr: change.prUrl, createdAt: later(12) });
  expect(writerOf(train, change.prUrl)).toBe(named.taskId);
  expect(rows()).toHaveLength(1);
});

test("an agent started before the PR's opener takes it over by a push too", () => {
  const { hub, projectRef, train, writer, park } = rig();
  const older = writer("running");
  const opener = writer("done", { result: { prUrl: "https://github.com/acme/web/pull/7" } } as Partial<Task>);
  const change = park(7, opener);
  keepPushes(hub.db, { machineId: projectRef.machineId, threadId: older.threadId }, pushesOf(pushItem(opener.branch, later(5))));
  expect(writerOf(train, change.prUrl)).toBe(older.taskId);
  expect(writerOf(train, change.prUrl)).toBe(older.taskId);
  // So does it from an opener whose branch isn't named after it.
  const second = park(8, { taskId: opener.taskId, branch: "fix/login" });
  keepPushes(hub.db, { machineId: projectRef.machineId, threadId: older.threadId }, pushesOf(pushItem("fix/login", later(5))));
  TaskRecords.put(hub.db.conn, { task: { ...TaskRecords.get(hub.db.conn, opener.taskId)!.task, result: { prUrl: second.prUrl } } as Task });
  expect(writerOf(train, second.prUrl)).toBe(older.taskId);
});

test("an agent started for a PR loses it to one that pushes to its branch later, whichever was started first", () => {
  const { hub, projectRef, train, writer, park } = rig();
  const opener = writer("running");
  const change = park(7, opener);
  const helper = writer("done", { pr: change.prUrl, createdAt: later(2) });
  const push = (threadId: string, at: string) => keepPushes(hub.db, { machineId: projectRef.machineId, threadId }, pushesOf(pushItem(opener.branch, at)));
  push(helper.threadId, later(5));
  expect(writerOf(train, change.prUrl)).toBe(helper.taskId);
  push(opener.threadId, later(20));
  expect(writerOf(train, change.prUrl)).toBe(opener.taskId);
});

test("the opener's first push after an agent was started for its PR takes it back", () => {
  const { hub, projectRef, train, writer, park } = rig();
  const opener = writer("running");
  const change = park(7, opener);
  const push = (threadId: string, at: string) => keepPushes(hub.db, { machineId: projectRef.machineId, threadId }, pushesOf(pushItem(opener.branch, at)));
  const helper = writer("running", { pr: change.prUrl, createdAt: later(5) });
  // Its push from before, read again now, takes nothing back.
  push(opener.threadId, later(3));
  expect(writerOf(train, change.prUrl)).toBe(helper.taskId);
  push(opener.threadId, later(10));
  expect(writerOf(train, change.prUrl)).toBe(opener.taskId);
});

test("the writer a lead named keeps the PR by a push over an agent started for it before that push", () => {
  const { hub, projectRef, train, writer, park } = rig();
  const opener = writer("running");
  const change = park(7, opener);
  const push = (threadId: string, at: string) => keepPushes(hub.db, { machineId: projectRef.machineId, threadId }, pushesOf(pushItem(opener.branch, at)));
  const named = writer("running");
  train.assignWriter(change, named.taskId, true);
  writer("running", { pr: change.prUrl, createdAt: later(20) });
  push(named.threadId, later(30));
  expect(writerOf(train, change.prUrl)).toBe(named.taskId);
});

test("a push counts from an agent on another machine than its project's, and from a thread it had before a fresh restart", () => {
  const { hub, train, writer, park } = rig();
  start(hub);
  const opener = writer("running");
  const change = park(7, opener);
  const push = (machineId: string, threadId: string, at: string) =>
    executors(hub).handleFrame(machineId, { t: "thread_event", sessionId: threadId, at, event: { type: "item", ...pushItem(opener.branch, at) } });
  const { threadId: _, ...away } = writer("running");
  TaskRecords.put(hub.db.conn, { task: { ...away, threadRef: { machineId: "lab-b", threadId: "thread-away" } } });
  push("lab-b", "thread-away", later(5));
  expect(writerOf(train, change.prUrl)).toBe(away.taskId);
  const { threadId: earlier, ...restarted } = writer("running");
  const previous = restarted.threadRef!;
  TaskRecords.put(hub.db.conn, { task: { ...restarted, threadRef: { ...previous, threadId: "thread-fresh" }, previousThreads: [previous] } as Task });
  push(previous.machineId, earlier, later(9));
  expect(writerOf(train, change.prUrl)).toBe(restarted.taskId);
});

test("when the agent that should fix a PR hasn't started for five minutes its lead hears once why, and what to do; one at work is left alone", async () => {
  const { hub, clock, train, host, labels, writer, park } = rig();
  const queued = writer("queued", { title: "Show the screen", queuedReason: "machine cap: 8 of 8 running" });
  const starting = writer("running", { title: "Read the notes" });
  executors(hub).waitsToStart = (r) => r.threadId === starting.threadId;
  park(1, queued);
  park(2, starting);
  park(3, writer("running"));
  labels.set(4, "hold");
  park(4, queued);
  const lines: string[] = [];
  host.wakeLead = async (_, line) => { lines.push(line); };
  await train.refresh("acme/web");
  clock.ms += UNSTARTED_MS - 1000;
  await train.refresh("acme/web");
  expect(lines).toEqual([]);
  clock.ms += 1000;
  await train.refresh("acme/web");
  await train.refresh("acme/web");
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain(`it needs a rebase, and ${queued.taskId} "Show the screen", which has the message, hasn't started in 5 min.`);
  expect(lines[0]).toContain("start another agent with `spawn_agent` and this PR as `pr`");
  expect(lines[0]).toContain("It is queued: machine cap: 8 of 8 running.");
  expect(lines[1]).toContain("#2");
  expect(lines[1]).toContain("Its computer hasn't started it yet.");
  clock.ms += UNSTARTED_MS;
  await train.refresh("acme/web");
  expect(lines).toHaveLength(2);
});

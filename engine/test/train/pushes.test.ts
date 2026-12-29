// Who works on a PR now, read off the agents' own pushes: what a finished command pushed to, and a push on a machine's
// stream that makes its agent the PR's writer. The node is fleetd's fake with sessions (../tasks/machine.ts).
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import type { SessionCall, SessionSummary, ThreadItem } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import { executors } from "../../src/tasks/executor/index.ts";
import { pushesOf } from "fleetd/hub/executor/pushes";
import { pushed } from "../../src/train/pushes.ts";
import { currentWriter } from "../../src/train/records.ts";
import { starts } from "../../src/tasks/launch.ts";
import { database, instance, project, type TestDb } from "../harness.ts";
import { clock, fresh, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, AT, LATER, type Machine, online, running, snapshot } from "../tasks/machine.ts";

/** An order's write agents as rows, each with its thread, start time and what else is given, and their pushes to `web#7`'s branch. */
async function crew(name: string) {
  const t = await fresh(db, name, [one.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  const at = (sec: number) => Date.parse(AT) + sec * 1000;
  const change = { projectRef: order.projectRef, workstreamId: order.workstreamId, prUrl: "https://github.com/acme/web/pull/7", branch: "fleetd/T1-web" };
  return {
    start: async (sec: number, more: Partial<Task> = {}) => {
      const { taskId } = await starts(one.service).create(t.id, { ...order, title: "Work on web", kind: "write", prompt: "Go on.", notDuplicateOf: ["T1"] });
      await db.admin`update tasks set thread_id = ${taskId}, state = 'running', data = data || ${{ state: "running", createdAt: new Date(at(sec)).toISOString(), threadRef: { machineId: "devbox", threadId: taskId }, ...more }}::jsonb where team_id = ${t.id} and 'T' || n = ${taskId}`;
      return taskId;
    },
    push: (taskId: string, sec: number) => one.service.db.transaction(t.id, (tx) => pushed(tx, { machineId: "devbox", threadId: taskId }, [{ branch: change.branch, repo: "acme/web", atMs: at(sec) }])),
    cancel: (taskId: string) => db.admin`update tasks set state = 'cancelled', data = data || '{"state":"cancelled"}'::jsonb where team_id = ${t.id} and 'T' || n = ${taskId}`,
    writer: (opener: string, writerAfter?: number) => one.service.db.transaction(t.id, (tx) => currentWriter(tx, { ...change, taskId: opener, ...(writerAfter === undefined ? {} : { writerAfter }) })),
    prUrl: change.prUrl,
    branch: change.branch,
  };
}

const ran = (command: string, output = "", more: Partial<ThreadItem> = {}, exitCode = 0): ThreadItem =>
  ({ id: "i1", runId: "r1", title: "Bash", startedAt: AT, updatedAt: AT, status: "completed", ...more, kind: { type: "command", command, output, exitCode } });
const branches = (command: string, output?: string, more?: Partial<ThreadItem>, exitCode?: number) => pushesOf(ran(command, output, more, exitCode)).map((p) => `${p.repo ?? ""}#${p.branch}`);

test("a finished command's pushes are the branches git says it updated, or its own words name when git said nothing", () => {
  const to = "To https://github.com/Acme/web.git\n";
  expect(branches("git push origin HEAD:fix/a", `${to}   ab12cd3..ef45ab6  HEAD -> fix/a\n`)).toEqual(["acme/web#fix/a"]);
  expect(branches("git push --force-with-lease", `${to} + ab12cd3...ef45ab6 fix/a -> fix/a (forced update)\n`)).toEqual(["acme/web#fix/a"]);
  expect(branches("bun run check && git push -u origin fix/a", `ok\nTo git@github.com:acme/web.git\n * [new branch]      fix/a -> fix/a\nbranch 'fix/a' set up to track 'origin/fix/a'.\n`)).toEqual(["acme/web#fix/a"]);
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

let db: TestDb;
let one: Instance;
const teams: TestTeam[] = [];
beforeAll(async () => {
  db = await database();
  one = await instance(db, "one", { clock });
});
afterAll(async () => {
  await Promise.all(teams.map((t) => t.stop()));
  await one.stop();
  await db.drop();
});

/** A node that starts each session it is asked for and answers a follow with it and the items it has. */
function agent(items: Map<string, ThreadItem[]>) {
  let seq = 1;
  const started = new Map<string, SessionSummary>();
  return (call: SessionCall, m: Machine): Answer => {
    if (call.op === "subscribe") return snapshot(1, [...started.values()])(call, m);
    if (call.op === "default_branch") return { kind: "default_branch", branch: "main" };
    if (call.op === "follow" && started.has(call.sessionId)) return { kind: "snapshot", summary: started.get(call.sessionId)!, messages: [], items: items.get(call.sessionId) ?? [], runs: [], truncated: false };
    if (call.op !== "launch") return undefined;
    const summary = running(call.sessionId, call.runId);
    started.set(call.sessionId, summary);
    m.say(++seq, { type: "session_updated", ...summary });
    return { kind: "launched", summary };
  };
}

test("an agent's push on its machine's stream makes it the PR's writer, until another pushes; the opener's own pushes keep no row", async () => {
  const t = await fresh(db, "takeover", [one.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  const m = await online(t, 0, agent(new Map()));
  const begin = async (title: string) => {
    const { taskId } = await starts(one.service).create(t.id, { ...order, title, kind: "write", prompt: title, notDuplicateOf: ["T1"] });
    await starts(one.service).start(t.id, taskId);
    const task = await until(async () => {
      const [row] = await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and 'T' || n = ${taskId}`;
      return row?.data.threadRef ? row.data : undefined;
    }, "its thread");
    const threadId = task.threadRef!.threadId;
    await until(() => executors(one.service).views.progress(t.id, { machineId: "devbox", threadId }), "the follow");
    return { taskId, threadId, branch: task.branch! };
  };
  const opener = await begin("Open the PR");
  const change = { projectRef: order.projectRef, workstreamId: order.workstreamId, prUrl: "https://github.com/acme/web/pull/7", taskId: opener.taskId, branch: opener.branch };
  const writer = (more: { workstreamId?: string; writerAfter?: number } = {}) => one.service.db.transaction(t.id, (tx) => currentWriter(tx, { ...change, ...more }));
  const rows = () => db.admin<{ head: string; state: string }[]>`select head, state from train_waits where team_id = ${t.id} and kind = 'pushed'`;
  const pushItem = (id: string, at: string): ThreadItem => ({ ...ran(`git push origin HEAD:${opener.branch}`, `To https://github.com/acme/web.git\n   ab12cd3..ef45ab6  HEAD -> ${opener.branch}\n`), id, updatedAt: at, completedAt: at });

  const tell = (threadId: string, item: ThreadItem) => m.tell(threadId, { type: "item", ...item });
  tell(opener.threadId, pushItem("p1", AT));
  // Its own branch's first push: nothing kept, nothing changed.
  await one.service.db.transaction(t.id, (tx) => pushed(tx, { machineId: "devbox", threadId: opener.threadId }, pushesOf(pushItem("p1", AT))));
  expect(await rows()).toEqual([]);
  expect(await writer()).toBe(opener.taskId);

  const taker = await begin("Take it over");
  tell(taker.threadId, pushItem("p2", LATER));
  await until(async () => (await writer()) === taker.taskId, "the taker as its writer");
  // The opener's earlier push, read again when its thread is followed afresh, takes nothing back.
  await one.service.db.transaction(t.id, (tx) => pushed(tx, { machineId: "devbox", threadId: opener.threadId }, pushesOf(pushItem("p1", AT))));
  expect(await writer()).toBe(taker.taskId);
  // Another order's PR is not its agents' to take; nor is one its lead named the writer of since.
  expect(await writer({ workstreamId: "W99" })).toBe(opener.taskId);
  expect(await writer({ writerAfter: Number(taker.taskId.slice(1)) })).toBe(opener.taskId);
  // The opener goes on with it: its push takes it back.
  await one.service.db.transaction(t.id, (tx) => pushed(tx, { machineId: "devbox", threadId: opener.threadId }, [{ branch: opener.branch, repo: "acme/web", atMs: Date.parse(LATER) + 1000 }]));
  expect(await writer()).toBe(opener.taskId);
  expect(await rows()).toHaveLength(1);
});

test("an agent started for a PR loses it to one that pushes to its branch later, whichever was started first; one started after that push takes it", async () => {
  const c = await crew("later-push");
  const opener = await c.start(0);
  const older = await c.start(1);
  const helper = await c.start(2, { pr: c.prUrl });
  expect(await c.writer(opener)).toBe(helper);
  await c.push(helper, 5);
  expect(await c.writer(opener)).toBe(helper);
  await c.push(older, 10);
  expect(await c.writer(opener)).toBe(older);
  // The one that opened it takes it back the same way.
  await c.push(opener, 20);
  expect(await c.writer(opener)).toBe(opener);
  const next = await c.start(30, { pr: c.prUrl });
  expect(await c.writer(opener)).toBe(next);
  await c.push(opener, 40);
  expect(await c.writer(opener)).toBe(opener);
  // Cancelled, it keeps nothing from one still at work on the PR.
  await c.cancel(opener);
  expect(await c.writer(opener)).toBe(next);
});

test("the opener's first push after an agent was started for its PR takes it back, from its own branch too", async () => {
  const c = await crew("own-branch");
  const opener = await c.start(0, { branch: c.branch });
  const helper = await c.start(5, { pr: c.prUrl });
  expect(await c.writer(opener)).toBe(helper);
  // Its push from before, read again now, takes nothing back.
  await c.push(opener, 3);
  expect(await c.writer(opener)).toBe(helper);
  await c.push(opener, 10);
  expect(await c.writer(opener)).toBe(opener);
});

test("the writer a lead named holds the PR against the agents there were then, and takes it back by a push from one started since", async () => {
  const c = await crew("named");
  const opener = await c.start(0);
  const named = await c.start(1);
  const other = await c.start(2, { pr: c.prUrl });
  const at = Number(other.slice(1));
  await c.push(other, 5);
  await c.push(opener, 6);
  expect(await c.writer(named, at)).toBe(named);
  const helper = await c.start(10, { pr: c.prUrl });
  expect(await c.writer(named, at)).toBe(helper);
  await c.push(named, 20);
  expect(await c.writer(named, at)).toBe(named);
});

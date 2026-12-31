// What an ended task leaves readable (src/tasks/kept.ts): its end's job reads its session's steps off the machine and
// keeps them, and a writer's changed files and own commits go on its result; agent_work then reads the kept steps,
// paged as live ones, with the machine gone; a task that runs again reads live; one that ended again since keeps
// nothing of an earlier end; the sweep's prune deletes rows 30 days after their end; another team reads none.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import type { ThreadItem, ThreadMessage } from "fleetd/shared/sessions";
import { addJob } from "../../src/area.ts";
import type { Instance } from "../../src/instance.ts";
import { KEEP } from "../../src/tasks/kept.ts";
import { type TestDb, stopTeamsCluster, startPair } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { AT, online, type Ran, session } from "./machine.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
});
afterAll(() => stopTeamsCluster(teams, db, one, two));

async function a(name: string): Promise<TestTeam> {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  return t;
}

const message = (id: string, text: string, createdAt: string): ThreadMessage => ({ id, runId: "r1", role: "assistant", text, createdAt });
const command = (id: string, cmd: string, at: string): ThreadItem => ({
  id,
  runId: "r1",
  status: "completed",
  title: "Bash",
  startedAt: at,
  completedAt: at,
  updatedAt: at,
  kind: { type: "command", command: cmd, exitCode: 0, output: "ok" },
});
const MESSAGES = [message("m1", "Starting.", "2031-05-06T07:08:10.000Z"), message("m2", "Done.", "2031-05-06T07:08:40.000Z")];
const ITEMS = [command("i1", "bun test", "2031-05-06T07:08:20.000Z"), command("i2", "git push", "2031-05-06T07:08:30.000Z")];

/** What its node says T7's session changed. */
const PATHS = ["src/app.ts", "src/new/page.tsx", "logo.png"];
const CHANGES = { kind: "changes", branch: "fleetd/T7-fix-it", worktreePath: "/home/devbox/wt/t7", paths: PATHS } as const;

const ENDED_AT = "2031-05-06T07:09:00.000Z";
const s1 = { machineId: "devbox", threadId: "s1" };

/** Ended writer T7 in session s1, with its worktree and base. */
const writer = (more: Partial<Task> = {}): Task =>
  ({
    taskId: "T7",
    kind: "write",
    title: "Fix it",
    prompt: "fix it",
    projectRef: { machineId: "devbox", projectId: "p1" },
    workstreamId: "W1",
    state: "done",
    attempt: 1,
    createdAt: AT,
    endedAt: ENDED_AT,
    threadRef: s1,
    branch: "fleetd/T7-fix-it",
    worktreePath: "/home/devbox/wt/t7",
    base: { ref: "origin/main", sha: "abc1234" },
    result: { status: "done", tail: "Fixed.", branch: "fleetd/T7-fix-it", at: ENDED_AT },
    ...more,
  }) as Task;

async function asTeam<T>(t: TestTeam, work: (tx: Parameters<Parameters<Instance["service"]["db"]["transaction"]>[1]>[0]) => Promise<T>): Promise<T> {
  return await one.service.db.transaction(t.id, work);
}

async function putTask(t: TestTeam, task: Task): Promise<void> {
  await asTeam(t, (tx) => tx`insert into tasks (n, machine_id, project_id, workstream_id, state, thread_id, ended_at, data)
    values (7, 'devbox', 'p1', 'W1', ${task.state}, ${task.threadRef?.threadId ?? null}, ${task.endedAt ?? null}, ${task}::jsonb)
    on conflict (team_id, n) do update set state = excluded.state, ended_at = excluded.ended_at, data = excluded.data`);
}

/** Runs the team's jobs until no `tasks.keep` is left. */
const keepsDone = (t: TestTeam) =>
  until(async () => {
    await one.jobs();
    return (await db.admin`select 1 from jobs where team_id = ${t.id} and kind = ${KEEP}`).length === 0;
  }, "the keep jobs done");

const kept = async (t: TestTeam) =>
  (await db.admin<{ task_id: string; steps: string }[]>`select task_id, steps from task_steps where team_id = ${t.id}`).map((r) => ({ task_id: r.task_id, steps: JSON.parse(r.steps) as { id: string }[] }))[0];

/** Git in T7's worktree: its files from the merge base, and its own commits. */
function git(ran: string[][]): (cwd: string, argv: string[]) => Ran | undefined {
  return (cwd, argv) => {
    ran.push([cwd, ...argv]);
    if (argv[1] === "diff") return { exitCode: 0, outputTail: "3\t1\tsrc/app.ts\n10\t0\tsrc/{old => new}/page.tsx\n-\t-\tlogo.png\n" };
    if (argv[1] === "log") return { exitCode: 0, outputTail: "1a2b3c4\tFix the page\n5d6e7f8\tAdd a test\n" };
    return { exitCode: 1, outputTail: "" };
  };
}

test("its computer stopped right after its end: the stop waits for the read, so its steps are still kept", async () => {
  const t = await a("kept-stopped");
  const ran: string[][] = [];
  // A computer that is gone once it is stopped: no session to follow, no worktree for git.
  let gone = false;
  const m = await online(
    t,
    0,
    (call, on) => {
      if (call.op === "subscribe") {
        on.say(1, { type: "snapshot", projects: [{ projectId: "p1", title: "Shop", workspaceRoot: "/home/devbox/shop", updatedAt: AT }], sessions: [session("s1", { status: "idle" })] });
        on.say(1, { type: "caught_up" });
        return { kind: "done" };
      }
      if (call.op === "stop") {
        gone = true;
        return { kind: "done" };
      }
      if (call.op === "follow" && !gone && call.sessionId === "s1") return { kind: "snapshot", summary: session("s1", { status: "idle" }), messages: MESSAGES, items: ITEMS, runs: [{ id: "r1", status: "completed", ordinal: 1, startedAt: AT }], truncated: false };
      if (call.op === "follow") return { err: { code: "not_found", message: `no session ${call.sessionId}` } };
      if (call.op === "release") return { kind: "done" };
      if (call.op === "changes" && !gone) return CHANGES;
      return undefined;
    },
    { run: (cwd, argv) => (gone ? { exitCode: 128, outputTail: "fatal: not a git repository" } : git(ran)(cwd, argv)) },
  );
  const { liveSince } = await import("../../src/tasks/executor/store.ts");
  await until(async () => (await one.service.db.transaction(t.id, (tx) => liveSince(tx, "devbox")))?.caughtUp, "devbox caught up");
  await putTask(t, writer());
  // Its end's stop queued first, as its end adds it beside the read.
  await asTeam(t, async (tx) => {
    await addJob(tx, "tasks.stop", { thread: s1, idle: true, keeps: "T7" });
    await addJob(tx, KEEP, { task: "T7", at: ENDED_AT });
  });
  await keepsDone(t);
  await one.jobs();
  const { stopsSettled } = await import("../../src/tasks/follow.ts");
  await stopsSettled(one.service);
  // Read first, stopped after: the steps and the commits are kept, and the computer was stopped once.
  const ops = m.calls.filter((call) => call.op === "follow" || call.op === "stop").map((call) => call.op);
  expect(ops).toEqual(["follow", "stop"]);
  expect((await kept(t))?.steps.map((step) => step.id)).toEqual(["m1", "i1", "i2", "m2"]);
  const [row] = await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = 7`;
  expect(row?.data.result?.commits?.length).toBe(2);
  expect(gone).toBe(true);
  m.node.close();
});

test("a task whose launch didn't say where its branch began: its files are kept from where the machine says it did", async () => {
  const t = await a("kept-base-later");
  const ran: string[][] = [];
  const m = await online(t, 0, (call) => (call.op === "changes" ? { ...CHANGES, base: { ref: "origin/main", sha: "def5678" } } : undefined), { run: git(ran) });
  await putTask(t, writer({ base: undefined }));
  await asTeam(t, (tx) => addJob(tx, KEEP, { task: "T7", at: ENDED_AT }));
  await keepsDone(t);
  const [row] = await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} and n = 7`;
  expect(row?.data.result?.files?.map((file) => file.path)).toEqual(["src/app.ts", "src/new/page.tsx", "logo.png"]);
  expect(ran.filter((argv) => argv[2] === "diff").map((argv) => argv.join(" "))).toEqual([expect.stringContaining("origin/main")]);
  m.node.close();
});

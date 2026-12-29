// A checkout's policy file (`.fleetd/policy.yaml`), with two instances: a lead's spawn through the instance that
// doesn't hold the machine's socket reads it there, and the task's launch takes its branch prefix and its session's
// tool rules from it; each instance remembers it a minute; a broken file refuses a spawn and fails a launch in the
// hub's words; a read the node refused is not remembered; an offline machine's refuses no spawn; another team's
// project of the same name on a machine of the same name has its own file. The node is fleetd's fake with
// sessions (../tasks/machine.ts). No `claude` runs, and the clock is the test's.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Task } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { POLICY_FILE_PATH, POLICY_TTL_MS } from "fleetd/hub/policy/file";
import { ToolError } from "fleetd/shared/errors";
import type { SessionCall, SessionLaunch } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import * as store from "../../src/tasks/executor/store.ts";
import { stopsSettled } from "../../src/tasks/follow.ts";
import { LEAD_CALLS } from "../../src/tasks/lead_calls.ts";
import { retriesSettled } from "../../src/tasks/retry.ts";
import { starts } from "../../src/tasks/launch.ts";
import { instance, project, type TestDb, stopTeamsCluster, beatAll, startPair } from "../harness.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, type Machine, online, running, snapshot } from "../tasks/machine.ts";

let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];

beforeAll(async () => {
  // The clock test/link/fixtures.ts shares: where the file before this one left it is not this file's.
  clock.at = NOW;
  ({ db, one, two } = await startPair({ clock }));
});
beforeEach(() => beatAll(one, two));
afterEach(() => {
  clock.at = NOW;
});
afterAll(() => stopTeamsCluster(teams, db, one, two));

/** A team of its own with an order of project p1 on its `devbox`, its address in front of each instance. */
async function a(name: string) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  const order = await project(db, t.id, "devbox", "p1");
  // The order has its brief, so the machine coming online starts no lead for it: only tasks launch here.
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  await db.admin`insert into slot_settings (team_id, key, value) values (${t.id}, 'cap', 8)`;
  const lead = { projectRef: order.projectRef, by: "lead:devbox/p1", agent: { kind: "lead" } } as LeadCaller;
  return {
    ...t,
    /** The lead's `task_spawn` of a writer through `via`: the task, or the refusal. */
    spawn: async (via: Instance, title: string): Promise<Task | { code: string; message: string; fix: string | undefined }> => {
      const op = LEAD_CALLS.task_spawn;
      if (!op) throw new Error("no task_spawn");
      return await op(via.service, t.id, lead, { op: "task_spawn", workstreamId: order.workstreamId, kind: "write", title, prompt: `Do this: ${title}` }).then(
        (answer) => (answer as { task: Task }).task,
        (error: unknown) => {
          if (!(error instanceof ToolError)) throw error;
          return { code: error.code, message: error.message, fix: error.fix };
        },
      );
    },
    /** A task made with no spawn, and started through `via`. */
    start: async (via: Instance, title: string) => (await starts(via.service).start(t.id, (await starts(two.service).create(t.id, { ...order, title, kind: "write", prompt: `Do this: ${title}` })).taskId)) as Task,
    tasks: async () => (await db.admin<{ data: Task }[]>`select data from tasks where team_id = ${t.id} order by n`).map((row) => row.data),
  };
}

/** The due jobs on `via`, the jobs those add, and every start and stop they set off. */
async function work(via: Instance): Promise<void> {
  await via.jobs();
  await via.jobs();
  await retriesSettled(via.service);
  await stopsSettled(via.service);
}

/**
 * A node with project p1 on `main` that starts each session it is asked for. Its checkout's policy file is `text`
 * (absent: it has none), and `refuses`: it fails the read; `refusesWith`: it refuses it, saying what to do.
 */
function agent(file: { text?: string; refuses?: boolean; bare?: boolean; refusesWith?: { message: string; fix: string } } = {}) {
  let seq = 1;
  const answer = (call: SessionCall, m: Machine): Answer => {
    if (call.op === "subscribe") return snapshot(1, [])(call, m);
    if (call.op === "default_branch") return { kind: "default_branch", branch: "main" };
    if (call.op === "changes") return { kind: "changes", paths: [] };
    if (call.op === "read_file" && call.path === POLICY_FILE_PATH) {
      if (file.refuses) return { err: { code: "internal", message: "the disk gave an error" } };
      if (file.refusesWith) return { err: { code: "invalid", ...file.refusesWith } };
      // `bare`: an answer with no `kind`, which the hub reads as the file.
      if (file.bare) return { contents: file.text } as unknown as Answer;
      return { kind: "file", ...(file.text !== undefined ? { contents: file.text } : {}) };
    }
    if (call.op !== "launch") return undefined;
    m.say(++seq, { type: "session_updated", ...running(call.sessionId, call.runId) });
    return { kind: "launched", summary: running(call.sessionId, call.runId) };
  };
  return { answer, file };
}

const launches = (m: Machine) => m.calls.filter((call) => call.op === "launch") as (SessionLaunch & { op: "launch" })[];
/** How often the machine was asked for its checkout's policy file. */
const reads = (m: Machine) => m.calls.filter((call) => call.op === "read_file" && call.path === POLICY_FILE_PATH).length;
const live = (t: TestTeam, via: Instance) => until(async () => (await via.service.db.transaction(t.id, (tx) => store.liveSince(tx, "devbox")))?.caughtUp, "the machine caught up");
/** A launch's branch and its session's rules. */
const ruled = (launch: (SessionLaunch & { op: "launch" }) | undefined) => [launch?.workspace, launch?.allowedTools, launch?.disallowedTools];

test("a task's launch takes its branch prefix and its session's tool rules from its checkout's policy file, read through the instance that doesn't hold the machine and remembered a minute by each; another team's is its own", async () => {
  const t = await a("policy");
  const other = await a("policy-other");
  const node = agent({ text: 'branchPrefix: team/\ntools:\n  allow: ["Bash(bun test:*)"]\n  deny: ["Bash(git push:*)"]\n' });
  const m = await online(t, 0, node.answer);
  const theirs = await online(other, 0, agent().answer);
  await live(t, two);
  await live(other, two);
  expect(await t.holder("devbox")).toBe("one");

  // One read serves the spawn's check and the launch's prefix and rules.
  expect(await t.spawn(two, "Add a cart")).toMatchObject({ taskId: "T1", state: "running", branch: "team/T1-add-a-cart" });
  expect(ruled(launches(m)[0])).toEqual([{ type: "worktree", baseRef: "main", branch: "team/T1-add-a-cart" }, ["Bash(bun test:*)"], ["Bash(git push:*)"]]);
  expect(reads(m)).toBe(1);

  // The same project of the same machine name in another team has no file: the defaults, whatever this one read.
  expect(await other.spawn(two, "Add a cart")).toMatchObject({ taskId: "T1", state: "running", branch: "fleetd/T1-add-a-cart" });
  expect(ruled(launches(theirs)[0])).toEqual([{ type: "worktree", baseRef: "main", branch: "fleetd/T1-add-a-cart" }, [], []]);

  // The file changes: the instance that read it goes by what it read for a minute, and the other reads its own.
  node.file.text = 'branchPrefix: crew/\ntools:\n  deny: ["WebFetch"]\n';
  expect(await t.spawn(two, "Add a till")).toMatchObject({ taskId: "T2", state: "running", branch: "team/T2-add-a-till" });
  expect(reads(m)).toBe(1);
  expect(await t.start(one, "Add a shelf")).toMatchObject({ taskId: "T3", state: "running", branch: "crew/T3-add-a-shelf" });
  expect(ruled(launches(m)[2])).toEqual([{ type: "worktree", baseRef: "main", branch: "crew/T3-add-a-shelf" }, [], ["WebFetch"]]);
  expect(reads(m)).toBe(2);
  clock.at += POLICY_TTL_MS;
  await Promise.all([one.beat(), two.beat()]);
  expect(await t.spawn(two, "Add a door")).toMatchObject({ taskId: "T4", state: "running", branch: "crew/T4-add-a-door" });
  expect(reads(m)).toBe(3);
  m.node.close();
  theirs.node.close();
});

test("a broken policy file refuses a spawn and fails a launch in the hub's words, and stores no task; a read the node refused is asked again; an offline machine's file refuses no spawn", async () => {
  const t = await a("broken");
  // Its machine is not linked: the file can't be read, and the task waits for the machine as any other.
  expect(await t.spawn(two, "Wait for it")).toMatchObject({ taskId: "T1", state: "queued", queuedReason: "machine devbox is offline" });

  const node = agent({ text: "tools:\n  deny: no-list\n" });
  const m = await online(t, 0, node.answer);
  await live(t, two);
  await work(two);
  const invalid = {
    code: "invalid",
    message: ".fleetd/policy.yaml is invalid: tools.deny: invalid type: expected a sequence",
    fix: 'Fix .fleetd/policy.yaml in the bot\'s checkout on its machine. For example:\ntools:\n  deny: ["Bash(git push:*)"]',
  };
  // The task that waited: its launch is refused rather than started with a deny rule dropped.
  expect((await t.tasks()).map((task) => [task.taskId, task.state, task.result?.tail])).toEqual([["T1", "failed", expect.stringContaining(invalid.message)]]);
  expect(await t.spawn(two, "Add a cart")).toEqual(invalid);
  expect(await t.spawn(one, "Add a cart")).toEqual(invalid);
  expect((await t.tasks()).length).toBe(1);
  expect(launches(m)).toEqual([]);

  // The file is mended, and a minute on the node fails the read: refused as a failure, which nobody remembers.
  node.file.text = "tools:\n  deny: [WebFetch]\n";
  node.file.refuses = true;
  clock.at += POLICY_TTL_MS;
  await Promise.all([one.beat(), two.beat()]);
  expect(await t.spawn(two, "Add a cart")).toMatchObject({ code: "failed", message: expect.stringContaining("the disk gave an error"), fix: "Retry; if it keeps failing, check the machine with fleetd_status." });
  node.file.refuses = false;
  expect(await t.spawn(two, "Add a cart")).toMatchObject({ taskId: "T2", state: "running", branch: "fleetd/T2-add-a-cart" });
  expect(ruled(launches(m)[0])).toEqual([{ type: "worktree", baseRef: "main", branch: "fleetd/T2-add-a-cart" }, [], ["WebFetch"]]);
  m.node.close();
});


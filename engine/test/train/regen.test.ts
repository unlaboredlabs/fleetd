// Regeneration on a team's machine, on two instances and two teams: a ready PR that conflicts with its base, in a repo
// whose base has `.fleetd/regenerate.json`, is rebased and regenerated on the machine of its checkout (whichever
// instance holds the machine's link), pushed, and its new head goes through review again; a refusal goes back to its
// author, as a conflict does without a config, and isn't tried again; a machine that is offline makes the run wait for
// its `machine.online`, not fail; a migration that sorts too early is renamed by the same run before the PR is taken.
// GitHub is a stand-in; the node is fleetd's fake (../tasks/machine.ts), answering the commands as the test says.
import { afterAll, beforeAll, beforeEach, expect } from "bun:test";
import type { Change } from "fleetd/contracts";
import type { CheckRun } from "fleetd/hub/train/checks";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { Instance } from "../../src/instance.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { HOST, type Pull, type RepoFile, REVIEW_TASKS, type TrainGithub } from "../../src/train/host.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { wake } from "../../src/train/regen.ts";
import { append } from "../../src/area.ts";
import { AREAS, database, instance, jobsUntil, project, type TestDb } from "../harness.ts";
import { CAP_DETACHED, CAP_EXACT_REVIEW } from "fleetd/shared/node_link";
import { fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";
import { type Answer, type Machine, online, type Ran, running, snapshot } from "../tasks/machine.ts";
import type { SessionCall } from "fleetd/shared/sessions";
import { simulated, planned, ownTests, waiting } from "./standin.ts";

const sha = (c: string, n: number) => `${c}${String(n).padStart(39, "0")}`;
const diffOf = (head: string) => `diff --git a/f.ts b/f.ts\nindex 1..2 100644\n--- a/f.ts\n+++ b/f.ts\n@@ -1 +1 @@\n-old\n+new ${head.slice(0, 1)}\n`;
const CONFIG = { generated: ["bun.lock", "gen/"], run: ["bun install", "bun run gen"], migrations: "migrations" };

/** GitHub as the stand-in holds it, per team. */
type Hub = { pulls: Map<number, Pull>; runs: Map<string, CheckRun[]>; config: RepoFile | undefined; failRead?: boolean; added: Map<number, string[]>; onBase: string[]; merges: string[] };
const hubs = new Map<string, Hub>();
const hubOf = (t: string) => hubs.get(t) ?? (hubs.set(t, { pulls: new Map(), runs: new Map(), config: undefined, added: new Map(), onBase: [], merges: [] }), hubs.get(t)!);
const github: TrainGithub = {
  ...waiting,
  // GitHub works a PR's mergeability out lazily: its read says `unknown` while the rebase or a merge into the batch
  // meets the conflict, so these PRs reach the train's own rebase rather than its look at the line.
  pull: async (_s, t, _repo, n) => {
    const p = structuredClone(hubOf(t).pulls.get(n)!);
    return p.mergeable_state === "dirty" ? { ...p, mergeable_state: "unknown" } : p;
  },
  diff: async (_s, _t, _repo, _base, head) => diffOf(head),
  checks: async (_s, t, _repo, head) => ({ runs: hubOf(t).runs.get(head) ?? [], statuses: [] }),
  rebase: async (_s, t, _repo, pull) => {
    const conflict = hubOf(t).pulls.get(pull.number)?.mergeable_state === "dirty";
    (steps[t] ??= []).push(`rebase #${pull.number}${conflict ? " conflict" : ""}`);
    return conflict ? { kind: "conflict" } : { kind: "current" };
  },
  // A batch: its branch, each member merged into it (a PR that conflicts with the base can't be), and its PR.
  createBranch: async () => {},
  mergeInto: async (_s, t, _repo, _branch, head) => {
    const p = [...hubOf(t).pulls.values()].find((x) => x.head.sha === head);
    const conflict = p?.mergeable_state === "dirty";
    (steps[t] ??= []).push(`mergeInto #${p?.number}${conflict ? " conflict" : ""}`);
    return conflict ? { kind: "conflict" } : { kind: "merged", sha: sha("e", p?.number ?? 0) };
  },
  file: async (_s, t, _repo, path) => {
    if (path !== ".fleetd/regenerate.json") return undefined;
    if (hubOf(t).failRead) {
      hubOf(t).failRead = false;
      throw new Error("temporarily unavailable");
    }
    return hubOf(t).config;
  },
  addedFiles: async (_s, t, _repo, n) => hubOf(t).added.get(n) ?? [],
  pullFiles: async () => [],
  fileNames: async (_s, t) => hubOf(t).onBase,
  status: async () => {},
  merge: async (_s, t, _repo, n, head) => {
    const h = hubOf(t);
    h.merges.push(`#${n} at ${head}`);
    h.pulls.set(n, { ...h.pulls.get(n)!, state: "closed", merged: true });
    return sha("c", n);
  },
};
const told: { taskId: string; text: string }[] = [];
/** What the stand-in was asked to rebase or merge into a batch, per team, in order. */
const steps: Record<string, string[]> = {};
// The checkout's policy file sets no branch prefix: the train's batch branches go under the default.
const deps: TrainDeps = { host: { ...simulated, branchPrefix: async () => undefined }, github, reviewers: { ...REVIEW_TASKS, message: async (_s, _t, _r, taskId, text) => void told.push({ taskId, text }) } };
const calls = leadCalls(deps);

let db: TestDb;
let one: Instance;
let two: Instance;
const at: Record<string, { projectRef: { machineId: string; projectId: string }; workstreamId: string; author: string }> = {};
/** The commands each team's machine was asked to run, `argv[0] argv[1]`, and what the script was given. */
const ran: Record<string, string[]> = {};
const scripts: Record<string, string[][]> = {};
/** What the machine's script ends with next, per team. */
const script: Record<string, Ran> = {};

/** Links the team's machine "devbox" to the n-th instance; its git pushes move the PR's head on the stand-in. */
async function link(t: TestTeam, n: number): Promise<Machine> {
  // Its reviewers launch as a node's sessions do.
  let seq = 1;
  const agent = (call: SessionCall, m: Machine): Answer => {
    if (call.op === "subscribe") return snapshot(1, [])(call, m);
    if (call.op === "default_branch") return { kind: "default_branch", branch: "main" };
    if (call.op === "launch") {
      const summary = { ...running(call.sessionId, call.runId), model: call.model!, effort: call.effort! };
      m.say(++seq, { type: "session_updated", ...summary });
      return { kind: "launched", summary };
    }
    // A reviewer of a head the regeneration moved past is stopped, as a node stops one.
    if (call.op === "stop" || call.op === "release") return { kind: "done" };
    return undefined;
  };
  return await online(t, n, agent, {
    capabilities: [CAP_DETACHED, CAP_EXACT_REVIEW],
    run: (_cwd, argv) => {
      (ran[t.id] ??= []).push(argv.slice(0, 2).join(" "));
      if (argv[0] === "sh") {
        (scripts[t.id] ??= []).push(argv.slice(4));
        return script[t.id];
      }
      if (argv[0] === "git" && argv[1] === "push") {
        const [to, branch] = argv[argv.length - 1]!.split(":refs/heads/") as [string, string];
        const h = hubOf(t.id);
        // What the pushed head adds, as GitHub would list it: the migrations the script renamed, under their new names.
        const renamed = [...(script[t.id]?.outputTail ?? "").matchAll(/renamed (\S+) to (\S+)/g)];
        const rename = (f: string) => renamed.reduce((x, [, from, into]) => (x.endsWith(`/${from}`) ? `${x.slice(0, -from!.length)}${into}` : x), f);
        for (const [n, p] of h.pulls) {
          if (p.head.ref !== branch) continue;
          h.pulls.set(n, { ...p, mergeable_state: "clean", head: { ...p.head, sha: to } });
          const added = h.added.get(n);
          if (added) h.added.set(n, added.map(rename));
        }
      }
      return { exitCode: 0, outputTail: "" };
    },
  });
}

beforeAll(async () => {
  db = await database();
  const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps) : area));
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
});
// No timers in a test's instance: each stays alive to the other by the test's own beat. Without it, 15 s into the
// file both rows look dead, and a run on the instance that doesn't hold the link finds the machine offline.
beforeEach(async () => {
  await Promise.all([one.beat(), two.beat()]);
});
afterAll(async () => {
  await Promise.all([one.stop(), two.stop()]);
  await db.drop();
});

// Each test has teams and a clock of its own (./standin.ts): `a`, its machine "devbox" linked to the first instance and
// its base's regenerate config set; `b`, its machine never linked until the test links it, and no config.
const { clock, ownTest } = ownTests<TestTeam>(NOW, () => db, newTeam);
let teams = 0;
async function newTeam(name: string): Promise<TestTeam> {
  const t = await fresh(db, `${name}${++teams}`, [one.httpPort, two.httpPort], one);
  const p = await project(db, t.id, "devbox", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is due.", pointers: [], constraints: [], doneWhen: ["It ships."] } }}::jsonb where team_id = ${t.id}`;
  const author = (await tasks(one.service.db, clock).create(t.id, { projectRef: p.projectRef, workstreamId: p.workstreamId, title: "Write it", kind: "write", prompt: "Write." })).taskId;
  await planned(one, t.id, author);
  at[t.id] = { ...p, author };
  if (name === "a") {
    await link(t, 0);
    await config(t.id, { text: JSON.stringify(CONFIG) });
  }
  return t;
}

function pr(t: string, n: number, more: Partial<Pull> = {}): void {
  hubOf(t).pulls.set(n, { number: n, state: "open", merged: false, draft: false, title: `PR ${n}`, node_id: `PR_${n}`, mergeable_state: "clean", head: { ref: `b${n}`, sha: sha("a", n), repo: { full_name: "acme/web" } }, base: { ref: "main", repo: { default_branch: "main" } }, ...more });
}
/** The team's base has `f` as its regenerate config from now: what the train kept of the old one goes, as ten minutes would take it. */
async function config(t: string, f: RepoFile | undefined): Promise<void> {
  hubOf(t).config = f;
  await db.admin`delete from train_files where team_id = ${t}`;
}
const run = (name: string, conclusion: string | null): CheckRun => ({ id: 1, name, status: conclusion === null ? "in_progress" : "completed", conclusion });
/** The teams' train jobs made due now and run on both instances until none is due, a few times over. */
const settle = async (...teamIds: string[]) => {
  for (let i = 0; i < 3; i++) {
    await db.admin`update jobs set due_at = now(), leased_until = null where kind like 'train.%' and team_id = any(${db.admin.array(teamIds, "uuid")})`;
    await jobsUntil(db, [one, two], ["train.%"]);
  }
};
const change = async (t: string, id: string) => (await db.admin<{ data: Change }[]>`select data from changes where team_id = ${t} and n = ${Number(id.slice(1))}`)[0]!.data;
const regen = async (t: string, id: string) => (await db.admin<{ head: string; state: string }[]>`select head, state from train_waits where team_id = ${t} and change_id = ${id} and kind = 'regen'`)[0];
/** The PR enqueued through one instance, its reviewer's clean verdict recorded through the other. */
async function reviewed(t: string, n: number): Promise<string> {
  const x = await enqueue(deps, one.service, t, at[t]!.projectRef, { prUrl: `https://github.com/acme/web/pull/${n}`, taskId: at[t]!.author });
  await settle(t);
  return await verdict(t, x.changeId);
}
async function verdict(t: string, id: string): Promise<string> {
  const [r] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${t} and change_id = ${id} order by task_id desc`;
  const task = await two.service.db.transaction(t, (tx) => HOST.task(tx, r!.task_id));
  const caller: LeadCaller = { projectRef: at[t]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: r!.task_id }, via: "devbox", threadId: task?.threadRef?.threadId };
  await calls.review_verdict!(two.service, t, caller, { findings: [], summary: "Checked the diff and relevant regression tests. No issues." });
  return id;
}

ownTest("a PR that conflicts is regenerated on its checkout's machine, pushed, and its new head reviewed and merged", async ({ a }) => {
  script[a.id] = { exitCode: 0, outputTail: `fleetd-regenerate: done ${sha("d", 1)}\n` };
  pr(a.id, 1, { mergeable_state: "dirty" });
  const id = await reviewed(a.id, 1);
  await settle(a.id);
  // Run by the instance the job fell to, on the machine whose link the first holds: fetch, the script, the push.
  expect(ran[a.id]).toEqual(["git fetch", "sh -c", "git push"]);
  expect(scripts[a.id]?.[0]).toEqual(["acme/web", "main", sha("a", 1), "PR 1", "migrations", "2", "bun.lock", "gen/", "bun install", "bun run gen"]);
  expect(await regen(a.id, id)).toEqual({ head: sha("a", 1), state: "pushed" });
  expect(told.some((m) => m.taskId === at[a.id]!.author && m.text.startsWith(`The merge train pushed ${sha("d", 1).slice(0, 12)} to your PR`))).toBe(true);
  // The new head is a new patch, approved at the one before: its re-review runs alongside its CI (the hub's
  // `rereviewing`), and it merges at it once the review is clean.
  const after = await change(a.id, id);
  expect(after).toMatchObject({ headSha: sha("d", 1), state: "ci" });
  hubOf(a.id).runs.set(sha("d", 1), [run("check", "success")]);
  await verdict(a.id, id);
  await settle(a.id);
  expect((await change(a.id, id)).state).toBe("merged");
  expect(hubOf(a.id).merges).toEqual([`#1 at ${sha("d", 1)}`]);
});

ownTest("a machine that is offline makes the run wait, not fail; it runs once the machine is back, and another team's machine coming back is no one else's", async ({ a, b }) => {
  for (const t of [a, b]) {
    await config(t.id, { text: JSON.stringify(CONFIG) });
    script[t.id] = { exitCode: 0, outputTail: `fleetd-regenerate: done ${sha("e", 3)}\n` };
    pr(t.id, 3, { mergeable_state: "dirty" });
  }
  // Team b's machine has never linked; team a's is linked.
  const id = await reviewed(b.id, 3);
  await settle(a.id, b.id);
  expect(await regen(b.id, id)).toEqual({ head: sha("a", 3), state: "running" });
  const [waits] = await db.admin<{ offline_after: string | null }[]>`select offline_after from train_regens where team_id = ${b.id} and change_id = ${id}`;
  expect(waits?.offline_after).not.toBeNull();
  // Nothing polls it: the one job left is the end of its wait, due once the hub's UNREACHABLE_MS have passed.
  const left = await db.admin<{ later: boolean }[]>`select due_at > now() + interval '29 minutes' as later from jobs where team_id = ${b.id} and kind = 'train.regen'`;
  expect(left).toEqual([{ later: true }]);
  expect(await change(b.id, id)).toMatchObject({ state: "ready", lastError: `it conflicts with main; the train is rebasing it and regenerating its generated files` });
  // Team a's devbox coming online again is team a's: team b's run still waits.
  await one.service.db.transaction(a.id, (tx) => append(tx, clock, { at: "2031-05-06T07:08:10.000Z", type: "machine.online", machineId: "devbox", summary: "devbox is online" }));
  await Promise.all([wake(one.service, a.id), wake(two.service, b.id)]);
  await settle(a.id, b.id);
  expect(await regen(b.id, id)).toEqual({ head: sha("a", 3), state: "running" });
  // Team b's machine links to the second instance: its run goes, through whichever instance takes the job.
  await link(b, 1);
  await until(async () => (await db.admin`select 1 from train_regens where team_id = ${b.id} and change_id = ${id} and offline_after is null`).length > 0, "the run queued again");
  await settle(a.id, b.id);
  expect(await regen(b.id, id)).toEqual({ head: sha("a", 3), state: "pushed" });
  expect(ran[b.id]).toEqual(["git fetch", "sh -c", "git push"]);
  expect(await db.admin`select 1 from train_regens where team_id = ${b.id}`).toHaveLength(0);
  // Its pushed head, a new patch, rides the train with its re-review (the hub's `rereviewing`): green and reviewed
  // clean, it merges, and the line is free for the next.
  hubOf(b.id).runs.set(sha("e", 3), [run("check", "success")]);
  await verdict(b.id, id);
  await settle(a.id, b.id);
  expect(await change(b.id, id)).toMatchObject({ state: "merged", headSha: sha("e", 3) });
});

ownTest("a PR that adds a migration sorting before the base's newest is regenerated before it is taken", async ({ a }) => {
  ran[a.id] = [];
  hubOf(a.id).onBase = ["0001_base.sql", "0007_users.sql"];
  hubOf(a.id).added.set(4, ["migrations/0005_orders.sql", "src/orders.ts"]);
  script[a.id] = { exitCode: 0, outputTail: `fleetd-regenerate: renamed 0005_orders.sql to 0008_orders.sql\nfleetd-regenerate: done ${sha("f", 4)}\n` };
  pr(a.id, 4);
  hubOf(a.id).runs.set(sha("a", 4), [run("check", "success")]);
  const id = await reviewed(a.id, 4);
  await settle(a.id);
  expect(ran[a.id]).toEqual(["git fetch", "sh -c", "git push"]);
  // Its new head is a new patch, approved at the one before: its re-review runs alongside its CI (the hub's `rereviewing`).
  expect(await change(a.id, id)).toMatchObject({ headSha: sha("f", 4), state: "ci" });
  expect(hubOf(a.id).merges.filter((m) => m.startsWith("#4"))).toEqual([]);
  // Green and reviewed clean at the renamed head: it merges at it, and nothing runs again.
  hubOf(a.id).runs.set(sha("f", 4), [run("check", "success")]);
  await verdict(a.id, id);
  await settle(a.id);
  expect(await change(a.id, id)).toMatchObject({ state: "merged", headSha: sha("f", 4) });
  expect(ran[a.id]).toEqual(["git fetch", "sh -c", "git push"]);
});

ownTest("a machine that takes no agent work runs no team's script: the regeneration fails in the hub's words", async ({ a }) => {
  ran[a.id] = [];
  await db.admin`insert into machine_roles (team_id, machine_id, agents, sessions) values (${a.id}, 'devbox', 0, 1)`;
  script[a.id] = { exitCode: 0, outputTail: `fleetd-regenerate: done ${sha("g", 7)}\n` };
  pr(a.id, 7, { mergeable_state: "dirty" });
  const id = await reviewed(a.id, 7);
  await settle(a.id);
  expect(ran[a.id]).toEqual([]);
  expect(await regen(a.id, id)).toEqual({ head: sha("a", 7), state: "failed" });
  expect(await change(a.id, id)).toMatchObject({
    state: "needs_rebase",
    lastError: "conflicts with main, and the train could not regenerate its generated files: devbox, where the repo's checkout is, takes no agent work",
  });
  await db.admin`delete from machine_roles where team_id = ${a.id}`;
});

ownTest("a failed config read at admission leaves the branch alone until the migration check", async ({ a }) => {
  hubOf(a.id).failRead = true;
  hubOf(a.id).onBase = ["0008_orders.sql"];
  hubOf(a.id).added.set(8, ["migrations/0005_orders.sql"]);
  script[a.id] = { exitCode: 3, outputTail: "fleetd-regenerate: it adds a duplicate migration\n" };
  pr(a.id, 8);
  const id = await reviewed(a.id, 8);
  expect(hubOf(a.id).failRead).toBe(false);
  expect(steps[a.id] ?? []).toEqual([]);
  await settle(a.id);
  expect((await change(a.id, id)).state).toBe("needs_rebase");
});

ownTest("a PR whose migration is named as one its base took, with other content, goes back to its writer, though it conflicts with nothing", async ({ a }) => {
  ran[a.id] = [];
  hubOf(a.id).onBase = ["0001_base.sql", "0008_orders.sql"];
  hubOf(a.id).added.set(8, ["migrations/0005_orders.sql"]);
  const refusal = "it adds 0005_orders.sql, named as 0008_orders.sql, which main took since the branch forked but with other content: drop the copy from the branch, or give a new migration a name of its own";
  script[a.id] = { exitCode: 3, outputTail: `fleetd-regenerate: ${refusal}\n` };
  pr(a.id, 8);
  hubOf(a.id).runs.set(sha("a", 8), [run("check", "success")]);
  const id = await reviewed(a.id, 8);
  await settle(a.id);
  // Nothing pushed, nothing merged: it waits for its writer, who hears what is wrong and what to do.
  expect(ran[a.id]).toEqual(["git fetch", "sh -c"]);
  expect(hubOf(a.id).merges.filter((m) => m.startsWith("#8"))).toEqual([]);
  expect(await change(a.id, id)).toMatchObject({ state: "needs_rebase" });
  expect((await change(a.id, id)).lastError).toEndWith(refusal);
  expect(told.filter((m) => m.taskId === at[a.id]!.author && m.text.includes(refusal))).toHaveLength(1);
});

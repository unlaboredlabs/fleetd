// What the train's tests share: a stand-in GitHub, running the jobs until none is due, and tests on teams of their own.
import { AsyncLocalStorage } from "node:async_hooks";
import { test } from "bun:test";
import type { Instance } from "../../src/instance.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { project, team, type TestDb } from "../harness.ts";

import { choice } from "../../src/train/how_lands.ts";
import { saveWriterPlan } from "../../src/train/plan.ts";

/** The train's GitHub stand-in allows a direct landing unless a test adds a rule. */
export function allowLanding(...instances: Instance[]) {
  for (const i of instances) choice(i.service).reads = { facts: async () => ({ base: "main", archived: false, rules: [], landRules: [], files: [], required: [] }) };
}

/** A lead assigned one reviewer to this writer. Integration fixtures with their own plan override it. */
export const planned = (one: Instance, teamId: string, author: string) =>
  one.service.db.transaction(teamId, (tx) => saveWriterPlan(tx, author, [{ model: "claude-opus-5-5", effort: "high" }]));

/** Seeds a team with project `m1`/`p1`, a briefed workstream, optional settings/lead, and a planned writer task. */
export async function seedTrainTeam(
  db: TestDb,
  one: Instance,
  clock: { now(): number },
  name: string,
  opts: { brief?: Record<string, unknown>; merges?: string; mergeMode?: string; lead?: boolean } = {},
) {
  const t = await team(db, name);
  const p = await project(db, t, "m1", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: opts.brief ?? { goal: "Ship it" } }}::jsonb where team_id = ${t}`;
  if (opts.merges && opts.mergeMode) {
    await db.admin`insert into project_settings (team_id, machine_id, project_id, merges, merge_mode) values (${t}, 'm1', 'p1', ${opts.merges}, ${opts.mergeMode})`;
  } else if (opts.merges) {
    await db.admin`insert into project_settings (team_id, machine_id, project_id, merges) values (${t}, 'm1', 'p1', ${opts.merges})`;
  }
  if (opts.lead) {
    await db.admin.begin(async (tx) => {
      await tx`select set_config('fleetd.team', ${t}, true)`;
      await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'p1', 'th-lead', '', 1)`;
    });
  }
  const author = (await tasks(one.service.db, clock).create(t, { projectRef: p.projectRef, workstreamId: p.workstreamId, title: "Write it", kind: "write", prompt: "Write." })).taskId;
  await planned(one, t, author);
  return { teamId: t, ...p, author };
}

/** The `ownTests` test a call is part of, and whether the next one has begun: its time limit passed, it runs no job more. */
const running = new AsyncLocalStorage<{ over: boolean }>();

/**
 * Runs what is due on every instance until a round runs nothing: what a run adds due at once runs too, and a job the
 * frame's caps on outside jobs left for a later round runs then. Jobs due later (a pass, a step's next look) wait.
 */
export async function drain(instances: Instance[]): Promise<void> {
  const own = running.getStore();
  for (let round = 0; round < 50; round++) {
    if (own?.over) throw new Error("this test is over: the next one began");
    const ran = (await Promise.all(instances.map((i) => i.jobs()))).reduce((x, y) => x + y, 0);
    if (ran === 0) return;
  }
}

/**
 * A train test's time limit, over bun's 5 s. Nothing in one waits on the wall clock: its clock is its own, and `settle`
 * makes each job due at once. Its time is rounds of jobs on two instances against Postgres, about 1 s on CI; on a slow
 * runner several times that, past bun's 5 s. Past this a test is stuck, not slow.
 */
export const TRAIN_TEST_MS = 30_000;

/** What a test of `ownTests` has of its own: its teams `a` and `b`, and its clock's time. */
export type Own<T = string> = { a: T; b: T; time: { ms: number } };
/** A team as `ownTests` makes it: its id, or a team with a front of its own (../link/fixtures.ts), stopped after. */
type Made = string | { id: string; stop(): Promise<unknown> };

/**
 * Tests on teams `a` and `b` of their own (`made` makes one, with what the file's tests need of it) and a clock of
 * their own at `start`, which `clock` reads for the test running. No train carries an earlier test's PRs or jobs: a
 * merged one stays watched under a stopped clock, and a step or pass comes due again in real time (every 15 s), so a
 * later test's settle would run them. Their jobs go once the test ends, and a team with a front stops. A body bun
 * stopped waiting for at its time limit still runs: the next test first ends it at its next `drain` and waits until its
 * jobs are gone, so it never runs them too, out of its own time.
 */
export function ownTests<T extends Made = string>(start: number, db: () => TestDb, made: (name: string) => Promise<T>) {
  let time = { ms: start };
  let last: { state: { over: boolean }; done: Promise<unknown> } | undefined;
  return {
    clock: { now: () => time.ms },
    ownTest(name: string, body: (own: Own<T>) => Promise<void>): void {
      test(name, async () => {
        if (last) {
          last.state.over = true;
          await last.done;
        }
        const state = { over: false };
        const ran = running.run(state, async () => {
          const own = { ms: start };
          time = own;
          const [a, b] = [await made("a"), await made("b")];
          try {
            await body({ a, b, time: own });
          } finally {
            const ids = [a, b].map((t) => (typeof t === "string" ? t : t.id));
            await db().admin`delete from jobs where team_id = any(${db().admin.array(ids, "uuid")})`;
            for (const t of [a, b]) if (typeof t !== "string") await t.stop();
          }
        });
        last = { state, done: ran.catch(() => {}) };
        await ran;
      }, TRAIN_TEST_MS);
    },
  };
}

import { HOST, type Pull, type TrainHost } from "../../src/train/host.ts";

/** Adds an open PR `n` to a stand-in hub's `pulls` and `heads` maps. */
export function putPull(
  h: { pulls: Map<number, Pull>; heads: Map<string, number> },
  n: number,
  opts: { repo?: string; base?: string; more?: Partial<Pull> } = {},
): void {
  const headSha = `a${String(n).padStart(39, "0")}`;
  const base = opts.base ?? "main";
  h.heads.set(headSha, n);
  h.pulls.set(n, {
    number: n,
    state: "open",
    merged: false,
    draft: false,
    title: `PR ${n}`,
    node_id: `PR_${n}`,
    mergeable_state: "clean",
    head: { ref: `b${n}`, sha: headSha, repo: { full_name: opts.repo ?? "acme/web" } },
    base: { ref: base, repo: { default_branch: base } },
    ...opts.more,
  });
}

/** Unit fixtures that supply verdicts instead of linking a node. A real linked session still has to match. */
export const simulated: TrainHost = {
  ...HOST,
  async verifySession(tx, task, caller, slot) {
    if (task.threadRef || caller.threadId) await HOST.verifySession(tx, task, caller, slot);
  },
};

import type { TrainGithub } from "../../src/train/host.ts";

/** A GitHub that keeps a ready Change waiting: its mergeability not worked out yet, so no step moves it. */
/** Every review comment the stand-ins posted or edited: its PR, id and body, in order. */
export const comments: { repo: string; number: number; id: number; body: string }[] = [];

export const waiting: Pick<TrainGithub, "checks" | "rebase" | "status" | "comment" | "people" | "required" | "rules" | "reviewDecision" | "branchSha" | "recentCommits" | "recentPulls" | "range" | "contains" | "commit" | "commitDiff" | "reach" | "file" | "addedFiles" | "pullFiles" | "fileNames" | "merge" | "createBranch" | "deleteBranch" | "mergeInto" | "openPull" | "reopen" | "close" | "rerunJob" | "rerunRun" | "cancelRun" | "workflowRun" | "jobLog" | "workflowFiles" | "ciRules" | "headRuns" | "pushes" | "headPush" | "pushedFiles" | "pullEvents" | "holdActor" | "issueComments" | "createLabel" | "addLabel" | "removeLabel" | "labelledPulls" | "openPulls" | "pullsFrom" | "retarget" | "editBody"> = {
  checks: async () => ({ runs: [], statuses: [] }),
  rebase: async () => ({ kind: "unknown" }),
  reach: async () => {},
  // No repo commits a `.fleetd/train.json`.
  file: async () => undefined,
  addedFiles: async () => [],
  pullFiles: async () => [],
  fileNames: async () => [],
  // A GitHub that can't list ranges: no approval is ever carried, every new patch is reviewed whole.
  required: async () => ({ names: [], complete: true }),
  rules: async () => ({ approval: false, dismissStale: false, method: "squash" }),
  reviewDecision: async () => undefined,
  branchSha: async () => "b".repeat(40),
  // A default branch with no commits listed: its history shows no CI of anyone's.
  recentCommits: async () => ["1".repeat(40)],
  recentPulls: async () => ({ pulls: [], more: false }),
  range: async () => undefined,
  // A base that never moves under a PR: each head has it.
  contains: async () => true,
  // Every commit one tree: a merge lands the tree its CI ran on.
  commit: async () => ({ tree: "d".repeat(40), parents: ["b".repeat(40)] }),
  commitDiff: async () => "",
  // No person reviewed any PR: each PR's node with nothing on it.
  people: async (_s, _t, _repo, numbers) => ({ repository: Object.fromEntries(numbers.map((n) => [`p${n}`, { reviews: { nodes: [] }, reviewThreads: { nodes: [] } }])) }),
  comment: async (_s, _t, repo, number, body, id) => {
    const made = id ?? comments.length + 1;
    comments.push({ repo, number, id: made, body });
    return made;
  },
  status: async () => {
    throw new Error("this stand-in posts no status");
  },
  merge: async () => {
    throw new Error("this stand-in merges nothing");
  },
  createBranch: async () => {
    throw new Error("this stand-in forms no batch");
  },
  deleteBranch: async () => {},
  mergeInto: async () => {
    throw new Error("this stand-in forms no batch");
  },
  openPull: async () => {
    throw new Error("this stand-in forms no batch");
  },
  reopen: async () => { throw new Error("unexpected reopen"); },
  close: async () => {
    throw new Error("this stand-in closes nothing");
  },
  rerunJob: async () => {
    throw new Error("this stand-in re-runs nothing");
  },
  rerunRun: async () => {
    throw new Error("this stand-in re-runs nothing");
  },
  cancelRun: async () => {
    throw new Error("this stand-in cancels nothing");
  },
  workflowRun: async () => ({ status: "in_progress", updated_at: null }),
  jobLog: async () => "",
  // A repo with CI (one workflow job on its pull requests) whose workflows name no label: nothing is labelled.
  workflowFiles: async () => [[".github/workflows/ci.yml", "on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"]],
  // No rule waits for a run, no workflow is switched off, and GitHub tells nothing of the pushes and events of a PR.
  ciRules: async () => ({ disabled: [], waits: false, runs: [], scans: [], quality: false }),
  headRuns: async () => [],
  pushes: async () => ({ pushes: [], more: false }),
  headPush: async () => undefined,
  pushedFiles: async () => undefined,
  pullEvents: async () => undefined,
  holdActor: async () => undefined,
  issueComments: async () => [],
  createLabel: async () => {},
  addLabel: async () => {},
  removeLabel: async () => {},
  labelledPulls: async () => [],
  // No PR open but those a test enqueues itself.
  openPulls: async () => [],
  // No PR is stacked on another's branch: each base is live.
  pullsFrom: async () => [],
  retarget: async () => {
    throw new Error("this stand-in points no PR elsewhere");
  },
  // A check on screens' line: kept nowhere.
  editBody: async () => {},
};

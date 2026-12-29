// The checks a head's own tree no longer defines, on two instances and two teams against a stand-in GitHub: a check the
// repo's file adds that the PR's own workflows dropped isn't waited for, and the PR merges; one the base requires gives
// the hub's `removed` stall as soon as every other check finished, not CI's timeout; a head whose workflows can't be
// read drops nothing; and each team's trees are its own.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Change } from "fleetd/contracts";
import type { CheckRun } from "fleetd/hub/train/checks";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { Instance } from "../../src/instance.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { HOST, type Pull, type RepoFile, REVIEW_TASKS, type TrainGithub } from "../../src/train/host.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { AREAS, database, instance, jobsUntil, project, type TestDb, team, stopCluster } from "../harness.ts";
import { simulated, planned, waiting, ownTests, seedTrainTeam, putPull } from "./standin.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const sha = (c: string, n: number) => `${c}${String(n).padStart(39, "0")}`;
const diffOf = (n: number) => `diff --git a/f${n}.ts b/f${n}.ts\nindex 1..2 100644\n--- a/f${n}.ts\n+++ b/f${n}.ts\n@@ -1 +1 @@\n-old\n+new ${n}\n`;

/** GitHub as the stand-in holds it, per team: its PRs, the checks on each head, the base's file and how often it was read. */
type Hub = { pulls: Map<number, Pull>; heads: Map<string, number>; runs: Map<string, CheckRun[]>; merges: string[]; required: string[]; file: RepoFile | Error | undefined; reads: number; trees: Map<string, string[] | Error> };
const hubs = new Map<string, Hub>();
const hubOf = (t: string) => hubs.get(t) ?? (hubs.set(t, { pulls: new Map(), heads: new Map(), runs: new Map(), merges: [], required: [], file: undefined, reads: 0, trees: new Map() }), hubs.get(t)!);
const github: TrainGithub = {
  ...waiting,
  pull: async (_s, t, _repo, n) => structuredClone(hubOf(t).pulls.get(n)!),
  diff: async (_s, t, _repo, _base, head) => diffOf(hubOf(t).heads.get(head) ?? 0),
  checks: async (_s, t, _repo, head) => ({ runs: hubOf(t).runs.get(head) ?? [], statuses: [] }),
  rebase: async () => ({ kind: "current" }),
  required: async (_s, t) => ({ names: hubOf(t).required, complete: true }),
  file: async (_s, t, _repo, path) => {
    // The repo has no other train file (`.fleetd/regenerate.json`).
    if (path !== ".fleetd/train.json") return undefined;
    const h = hubOf(t);
    h.reads++;
    if (h.file instanceof Error) throw h.file;
    return h.file;
  },
  // A tree's workflows: one file whose jobs are those the test gave the ref (the base's by its branch name).
  workflowFiles: async (_s, t, _repo, ref) => {
    const jobs = hubOf(t).trees.get(ref) ?? [];
    if (jobs instanceof Error) throw jobs;
    return [[".github/workflows/ci.yml", `on: push\njobs:\n${jobs.map((j) => `  ${j}:\n    runs-on: ubuntu-latest\n    steps: [{ run: "true" }]\n`).join("")}`]];
  },
  status: async () => {},
  merge: async (_s, t, _repo, n, head) => {
    const h = hubOf(t);
    h.merges.push(`#${n} at ${head}`);
    h.pulls.set(n, { ...h.pulls.get(n)!, state: "closed", merged: true });
    return sha("c", n);
  },
};
const deps: TrainDeps = { host: simulated, github, reviewers: { ...REVIEW_TASKS, message: async () => {} } };
const calls = leadCalls(deps);

let db: TestDb;
let one: Instance;
let two: Instance;
const at: Record<string, { projectRef: { machineId: string; projectId: string }; workstreamId: string; author: string }> = {};

beforeAll(async () => {
  db = await database();
  const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps) : area));
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
});
afterAll(() => stopCluster(db, one, two));

// Each test has teams and a clock of its own (./standin.ts).
const { clock, ownTest } = ownTests(NOW, () => db, newTeam);
let teams = 0;
/** A team of the test's own, as each test needs it. */
async function newTeam(name: string): Promise<string> {
  const { teamId, ...rest } = await seedTrainTeam(db, one, clock, `${name}${++teams}`);
  at[teamId] = rest;
  return teamId;
}

/** A PR on the stand-in into `base`: each test its own base, as the step keeps a base's workflows for ten minutes. */
const pr = (t: string, n: number, base = "main") => putPull(hubOf(t), n, { base });
const run = (name: string, conclusion: string | null): CheckRun => ({ id: 1, name, status: conclusion === null ? "in_progress" : "completed", conclusion });
/** The train's jobs made due now and run on both instances until none is due, a few times over. */
const settle = async (...teamIds: string[]) => {
  for (let i = 0; i < 3; i++) {
    await db.admin`update jobs set due_at = now(), leased_until = null where kind like 'train.%' and team_id = any(${db.admin.array(teamIds, "uuid")})`;
    await jobsUntil(db, [one, two], ["train.%"]);
  }
};
const change = async (t: string, id: string) => (await db.admin<{ data: Change }[]>`select data from changes where team_id = ${t} and n = ${Number(id.slice(1))}`)[0]!.data;
async function reviewed(t: string, n: number): Promise<string> {
  const x = await enqueue(deps, one.service, t, at[t]!.projectRef, { prUrl: `https://github.com/acme/web/pull/${n}`, taskId: at[t]!.author });
  await settle();
  const [r] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${t} and change_id = ${x.changeId}`;
  const caller: LeadCaller = { projectRef: at[t]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: r!.task_id } };
  await calls.review_verdict!(two.service, t, caller, { findings: [], summary: "Checked the diff and relevant regression tests. No issues." });
  return x.changeId;
}
/** The team's file is `text` from now: what the train kept of the old one goes, as ten minutes would take it. */
async function file(t: string, f: RepoFile | Error | undefined): Promise<void> {
  hubOf(t).file = f;
  await db.admin`delete from train_files where team_id = ${t}`;
}

ownTest("a head whose workflows can't be read drops nothing: the train waits for what it waited for", async ({ a }) => {
  await file(a, { text: JSON.stringify({ fastChecks: ["lint"] }) });
  hubOf(a).trees.set("dev", ["unit", "lint"]);
  pr(a, 3, "dev");
  hubOf(a).trees.set(sha("a", 3), new Error("GitHub refused (403): Resource not accessible by integration"));
  hubOf(a).runs.set(sha("a", 3), [run("unit", "success")]);
  const id = await reviewed(a, 3);
  await settle(a);
  await settle(a);
  expect((await change(a, id)).state).toBe("ci");
  hubOf(a).runs.set(sha("a", 3), [run("unit", "success"), run("lint", "success")]);
  await settle(a);
  expect((await change(a, id)).state).toBe("merged");
});

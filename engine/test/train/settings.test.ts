// A repo's `.fleetd/train.json`, on two instances and two teams against a stand-in GitHub: `fastChecks` holds a merge
// until those checks pass, `afterMerge` lets a failure outside the set through but never a required check's, a check
// the file names that never runs is named after five minutes, and a file that can't be used or read makes every check
// count; GitHub not answering fails the step for the jobs' backoff. The file is read once per base for every instance, again only after ten minutes, and each team's is its own.
// The adapter's read is held to GitHub's contents API on a local stand-in.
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
import { judge } from "../../src/train/settings.ts";
import { AREAS, database, instance, jobsUntil, project, type TestDb, team, stopCluster } from "../harness.ts";
import { simulated, planned, waiting, ownTests, seedTrainTeam, putPull } from "./standin.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const sha = (c: string, n: number) => `${c}${String(n).padStart(39, "0")}`;
const diffOf = (n: number) => `diff --git a/f${n}.ts b/f${n}.ts\nindex 1..2 100644\n--- a/f${n}.ts\n+++ b/f${n}.ts\n@@ -1 +1 @@\n-old\n+new ${n}\n`;

/** GitHub as the stand-in holds it, per team: its PRs, the checks on each head, the base's file and how often it was read. */
type Hub = { pulls: Map<number, Pull>; heads: Map<string, number>; runs: Map<string, CheckRun[]>; merges: string[]; required: string[]; file: RepoFile | Error | undefined; reads: number };
const hubs = new Map<string, Hub>();
const hubOf = (t: string) => hubs.get(t) ?? (hubs.set(t, { pulls: new Map(), heads: new Map(), runs: new Map(), merges: [], required: [], file: undefined, reads: 0 }), hubs.get(t)!);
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

const pr = (t: string, n: number) => putPull(hubOf(t), n);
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

ownTest("fastChecks hold the merge until they pass, the file read once for both instances; another team's file is its own", async ({ a, b }) => {
  await file(a, { text: JSON.stringify({ fastChecks: ["lint"] }) });
  pr(a, 1);
  pr(b, 1);
  for (const t of [a, b]) hubOf(t).runs.set(sha("a", 1), [run("check", "success")]);
  const [x, y] = [await reviewed(a, 1), await reviewed(b, 1)];
  await settle(a, b);
  await settle(a, b);
  // Team a's repo added lint, which hasn't reported: it waits. Team b has no file: its PR merges on its own checks.
  expect((await change(a, x)).state).toBe("ci");
  expect((await change(b, y)).state).toBe("merged");
  hubOf(a).runs.set(sha("a", 1), [run("check", "success"), run("lint", "success")]);
  await settle(a, b);
  expect((await change(a, x)).state).toBe("merged");
  expect(hubOf(a).reads).toBe(1);
  const kept = await db.admin<{ team_id: string; state: string; value: unknown }[]>`select team_id, state, value from train_files where path = '.fleetd/train.json' order by team_id = ${a} desc`;
  expect(kept).toEqual([
    { team_id: a, state: "used", value: { fastChecks: ["lint"], afterMerge: [] } },
    { team_id: b, state: "none", value: null },
  ]);
});

ownTest("afterMerge lets a failing check outside the set through, never a required one; without it the failure stops the merge", async ({ a }) => {
  await file(a, { text: JSON.stringify({ fastChecks: ["unit"], afterMerge: ["e2e", "lint"] }) });
  pr(a, 2);
  hubOf(a).runs.set(sha("a", 2), [run("unit", "success"), run("e2e", "failure")]);
  const late = await reviewed(a, 2);
  await settle(a);
  await settle(a);
  expect((await change(a, late)).state).toBe("merged");
  // The base requires lint: listed for after the merge or not, its failure stops the PR.
  hubOf(a).required = ["lint"];
  pr(a, 3);
  hubOf(a).runs.set(sha("a", 3), [run("unit", "success"), run("lint", "failure")]);
  const required = await reviewed(a, 3);
  await settle(a);
  expect(await change(a, required)).toMatchObject({ state: "ci_failed", lastError: `CI failed on ${sha("a", 3).slice(0, 12)}: lint` });
  hubOf(a).required = [];
  await file(a, { text: JSON.stringify({ fastChecks: ["unit"] }) });
  pr(a, 4);
  hubOf(a).runs.set(sha("a", 4), [run("unit", "success"), run("e2e", "failure")]);
  const red = await reviewed(a, 4);
  await settle(a);
  expect(await change(a, red)).toMatchObject({ state: "ci_failed", lastError: `CI failed on ${sha("a", 4).slice(0, 12)}: e2e` });
});

test("while the base's required checks can't be read, a check the repo's file names is still waited for", () => {
  const green = (name: string): CheckRun => ({ id: 1, name, status: "completed", conclusion: "success" });
  const settings = { fastChecks: ["smoke"], afterMerge: [] };
  const unread = { names: [], complete: false };
  expect(judge([green("lint")], [], undefined, unread, settings).read.kind).not.toBe("green");
  expect(judge([green("lint"), green("smoke")], [], undefined, unread, settings).read.kind).toBe("green");
  // Nor is one let go because the head's tree dropped it, or a commit status beside it left out: the base may require either.
  expect(judge([green("lint")], [], undefined, unread, settings, ["smoke"]).read.kind).toBe("pending");
  expect(judge([green("smoke")], [{ context: "ci/circleci", state: "pending" }], undefined, unread, settings).read.kind).toBe("pending");
});

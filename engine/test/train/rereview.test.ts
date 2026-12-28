// A re-review alongside CI, as the hub's train runs it, on two instances: a rebase that changes an approved patch goes
// to CI with its re-review at work, and green CI waits for it, `REVIEW_WAIT_MS` at most: clean, it merges; blocked, it
// goes back to review; overdue, it waits in review out of the line. A Change pushed to after its approval rides the
// train while its re-review runs, unless it is held (the `hold` label): then it waits in review. Another team's PR of
// the same number is its own. GitHub is a stand-in; the reviewers are real tasks of the tasks area, queued.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Change } from "fleetd/contracts";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { CheckRun } from "fleetd/hub/train/checks";
import type { Instance } from "../../src/instance.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { type Pull, REVIEW_TASKS, type TrainGithub } from "../../src/train/host.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { reviewWithoutCi } from "../../src/train/no_ci.ts";
import { AREAS, database, instance, project, type TestDb, team, stopCluster } from "../harness.ts";
import { simulated, planned, drain, waiting, ownTests, seedTrainTeam, putPull } from "./standin.ts";

const NOW = Date.UTC(2032, 1, 2, 3, 4, 5);
const sha = (c: string, n: number) => `${c}${String(n).padStart(39, "0")}`;
const diffOf = (n: number) => `diff --git a/f${n}.ts b/f${n}.ts\nindex 1..2 100644\n--- a/f${n}.ts\n+++ b/f${n}.ts\n@@ -1 +1 @@\n-old\n+new ${n}\n`;

/** GitHub as the stand-in holds it, per team: each PR, the patch each head carries (a diff number), checks, merges. */
type Hub = { pulls: Map<number, Pull>; heads: Map<string, number>; runs: Map<string, CheckRun[]>; merges: string[] };
const hubs = new Map<string, Hub>();
const hubOf = (t: string) => hubs.get(t) ?? (hubs.set(t, { pulls: new Map(), heads: new Map(), runs: new Map(), merges: [] }), hubs.get(t)!);
const green = (t: string, head: string) => hubOf(t).runs.set(head, [{ id: 1, name: "check", status: "completed", conclusion: "success" }]);
const workflows = new Map<string, TrainGithub["workflowFiles"]>();
const github: TrainGithub = {
  ...waiting,
  workflowFiles: (s, t, repo, sha) => (workflows.get(t) ?? waiting.workflowFiles)(s, t, repo, sha),
  pull: async (_s, t, _repo, n) => structuredClone(hubOf(t).pulls.get(n)!),
  diff: async (_s, t, _repo, _base, head) => diffOf(hubOf(t).heads.get(head) ?? 0),
  file: async (_service, team, _repo, path, head) => path === `f${hubOf(team).heads.get(head)}.ts` ? { text: "new\n" } : undefined,
  checks: async (_s, t, _repo, head) => ({ runs: hubOf(t).runs.get(head) ?? [], statuses: [] }),
  // Behind its base: rebased to b…n, whose patch is 100 + n (the base's change touched its lines).
  rebase: async (_s, t, _repo, pull) => {
    if (pull.mergeable_state !== "behind") return { kind: "current" };
    const h = hubOf(t);
    const moved = sha("b", pull.number);
    h.heads.set(moved, 100 + pull.number);
    h.pulls.set(pull.number, { ...pull, mergeable_state: "clean", head: { ...pull.head, sha: moved } });
    return { kind: "rebased", sha: moved };
  },
  status: async () => {},
  merge: async (_s, t, _repo, n, head) => {
    const h = hubOf(t);
    h.merges.push(`#${n} at ${head}`);
    h.pulls.set(n, { ...h.pulls.get(n)!, state: "closed", merged: true });
    return sha("c", n);
  },
};
const messages: { taskId: string; text: string }[] = [];
const deps: TrainDeps = { host: simulated, github, reviewers: { ...REVIEW_TASKS, message: async (_s, _t, _r, taskId, text) => void messages.push({ taskId, text }) } };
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

/** A PR on the stand-in, open at head a…n with patch n. */
const pr = (t: string, n: number, more: Partial<Pull> = {}) => putPull(hubOf(t), n, { more });
/** Both instances run every train job made due now, three times over. */
const settle = async (...teamIds: string[]) => {
  for (let i = 0; i < 3; i++) {
    await db.admin`update jobs set due_at = now(), leased_until = null where kind like 'train.%' and team_id = any(${db.admin.array(teamIds, "uuid")})`;
    await drain([one, two]);
  }
};
const change = async (t: string, id: string) => (await db.admin<{ data: Change }[]>`select data from changes where team_id = ${t} and n = ${Number(id.slice(1))}`)[0]!.data;
const reviewers = async (t: string, id: string) =>
  (await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${t} and change_id = ${id} and role = 'reviewer'`).map((r) => r.task_id).sort((x, y) => Number(x.slice(1)) - Number(y.slice(1)));
/** A verdict; a blocker comes with its failing test, which proves a lone reviewer's finding, at `path`'s first line. */
const verdict = (t: string, taskId: string, blocking: number, path = "f.ts") =>
  calls.review_verdict!(two.service, t, { projectRef: at[t]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId } } satisfies LeadCaller, {
    findings: blocking > 0 ? [{ severity: "blocking", path, line: 1, claim: `${path}:1 blocking.`, repro: { command: "bun test", output: "1 fail" } }] : [],
    summary: blocking > 0 ? `${path}:1 blocking. The new regression test fails as shown.` : "Checked the rebase and the regression tests. No issues.",
  });
/** The PR enqueued, its first reviewer's clean verdict recorded: ready at a…n. */
async function approved(t: string, n: number): Promise<string> {
  const x = await enqueue(deps, one.service, t, at[t]!.projectRef, { prUrl: `https://github.com/acme/web/pull/${n}`, taskId: at[t]!.author });
  await settle();
  await verdict(t, (await reviewers(t, x.changeId))[0]!, 0);
  return x.changeId;
}
/** The PR behind its base, so the train's rebase changes its patch: in CI at b…n with a re-reviewer at work. */
async function rebasedInCi(t: string, n: number): Promise<{ id: string; rereviewer: string }> {
  pr(t, n);
  const id = await approved(t, n);
  hubOf(t).pulls.get(n)!.mergeable_state = "behind";
  await settle();
  const c = await change(t, id);
  expect(c).toMatchObject({ state: "ci", headSha: sha("b", n), lastError: "the rebase onto main changed the patch id; its re-review runs alongside CI" });
  const all = await reviewers(t, id);
  expect(all).toHaveLength(2);
  return { id, rereviewer: all[1]! };
}

ownTest("blocking findings on the re-review send it back to review once CI passes, and reach the author", async ({ a }) => {
  const { id, rereviewer } = await rebasedInCi(a, 2);
  // On the lines the rebase changed: a blocker on code round 1 passed unchanged would only be a note.
  await verdict(a, rereviewer, 1, "f102.ts");
  expect(messages.at(-1)?.taskId).toBe(at[a]!.author);
  green(a, sha("b", 2));
  await settle(a);
  expect((await change(a, id)).state).toBe("reviewing");
  expect(hubOf(a).merges).toEqual([]);
});

for (const ci of ["absent", "present", "unreadable"]) {
  ownTest(`the first and next reviewer get the repo's test rules when CI is ${ci}`, async ({ a }) => {
    // First PR on a new train. Only the pull has the repo's default branch yet.
    if (ci === "absent") workflows.set(a, async (_s, _t, _repo, ref) => {
      // The first head takes longer to read than a writer waits. A reviewer still needs the answer.
      if (ref === sha("a", 1)) await new Promise((resolve) => setTimeout(resolve, 3_100));
      return [];
    });
    if (ci === "unreadable") workflows.set(a, async () => { throw new Error("offline"); });
    pr(a, 1);
    const x = await enqueue(deps, one.service, a, at[a]!.projectRef, { prUrl: "https://github.com/acme/web/pull/1", taskId: at[a]!.author });
    const round = async (index: number) => {
      await settle(a);
      const [row] = await db.admin<{ task_id: string; prompt: string }[]>`
        select r.task_id, t.data ->> 'prompt' as prompt from review_tasks r
        join tasks t on t.team_id = r.team_id and 'T' || t.n = r.task_id
        where r.team_id = ${a} and r.change_id = ${x.changeId} and r.head_sha = ${sha(index ? "b" : "a", 1)}`;
      const { task_id, prompt } = row!;
      expect(prompt.includes("nothing else runs this repo's tests")).toBe(ci === "absent");
      expect(prompt.includes("find and run the existing tests that depend on the changed code")).toBe(ci === "absent");
      expect(prompt.includes("passes on the base, fails on this head) is a blocking finding")).toBe(ci === "absent");
      expect(prompt.includes("a test that already failed on the base never blocks")).toBe(ci === "absent");
      expect(prompt.includes("the existing tests are its job and never a finding of yours")).toBe(ci !== "absent");
      expect(prompt.includes("Where none runs, nothing else runs the tests")).toBe(ci !== "absent");
      expect(prompt.includes(`reviewed before, at ${sha("a", 1)}. Review only what changed since`)).toBe(index > 0);
      expect(prompt.includes("search for and run existing tests that depend on what changed since")).toBe(index > 0 && ci === "absent");
      return task_id;
    };
    await verdict(a, await round(0), 1, "f1.ts");
    const hub = hubOf(a);
    hub.heads.set(sha("b", 1), 2);
    hub.pulls.get(1)!.head.sha = sha("b", 1);
    await round(1);
  });
}

ownTest("a review skips host reads when the train has no default branch or already knows CI is required", async ({ a }) => {
  pr(a, 1);
  const x = await enqueue(deps, one.service, a, at[a]!.projectRef, { prUrl: "https://github.com/acme/web/pull/1", taskId: at[a]!.author });
  const pull = hubOf(a).pulls.get(1)!;
  pull.base = { ref: "main" };
  let reads = 0;
  const host = { ...github, required: async () => { reads++; return { names: [], complete: true }; } };
  const lookup = () => reviewWithoutCi(host, one.service, a, { ...x, headSha: pull.head.sha }, pull);
  expect(await lookup()).toBe(false);
  await db.admin`insert into train_main_ci (team_id, repo, base) values (${a}, 'acme/web', 'main')`;
  await db.admin`insert into train_base_configs (team_id, repo, base, settings) values (${a}, 'acme/web', 'main', '{"fastChecks":["build"]}')`;
  expect(await lookup()).toBe(false);
  expect(reads).toBe(0);
});

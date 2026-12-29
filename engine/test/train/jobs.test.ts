// The train's jobs hold no transaction while they wait on the outside: a reviewer's launch on a slow machine, GitHub
// answering slowly. Meanwhile the Change's gate lock and its row are free for anyone else, and what the job decided
// is recorded once the wait ends.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Instance } from "../../src/instance.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { trainArea } from "../../src/train/area.ts";
import { renewing } from "../../src/train/lease.ts";
import { passJob, spawnJob } from "../../src/train/reviews.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { HOST, type Pull, REVIEW_TASKS, type TrainGithub } from "../../src/train/host.ts";
import { AREAS, database, instance, project, type TestDb, team, stopCluster } from "../harness.ts";
import type { Job } from "../../src/area.ts";
import { simulated, planned, waiting } from "./standin.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
let nowMs = NOW;
const clock = { now: () => nowMs };
const SHA = "a".repeat(40);
const DIFF = "diff --git a/f.ts b/f.ts\nindex 1..2 100644\n--- a/f.ts\n+++ b/f.ts\n@@ -1 +1 @@\n-old\n+new\n";

/** A promise to wait on, and the hand that settles it. */
function held<T>() {
  let release!: (value: T) => void;
  const done = new Promise<T>((resolve) => (release = resolve));
  let reached!: () => void;
  const asked = new Promise<void>((resolve) => (reached = resolve));
  return { done, release, asked, reached };
}

let launch = held<void>();
/** The PRs a reviewer was launched for, in order: a test counts its own PR's, whatever an earlier test left running. */
const launched: string[] = [];
/** How many launches reached the stand-in machine. */
let reached = 0;
const spawnsOf = (n: number) => launched.filter((pr) => pr === `https://github.com/acme/web/pull/${n}`).length;
let real = false;
const github: TrainGithub = {
  ...waiting,
  pull: async (_s, _t, repo, n): Promise<Pull> => ({ number: n, state: "open", merged: false, draft: false, title: "Slow", head: { ref: "b", sha: SHA, repo: { full_name: repo } }, base: { ref: "main" } }),
  diff: async () => DIFF,
};
const deps: TrainDeps = {
  host: simulated,
  github,
  reviewers: {
    ...REVIEW_TASKS,
    start: async (service, team, id) => {
      const task = await service.db.transaction(team, (tx) => HOST.task(tx, id));
      launched.push(task!.pr!);
      reached++;
      if (real) return await REVIEW_TASKS.start(service, team, id);
      launch.reached();
      return await launch.done;
    },
  },
};

let db: TestDb;
let one: Instance;
let a: string;
let p: Awaited<ReturnType<typeof project>>;

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  one = await instance(db, "one", { clock, areas: AREAS.map((area) => (area.name === "train" ? trainArea(deps) : area)) });
  p = await project(db, a, "m1", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it" } }}::jsonb where team_id = ${a}`;
});
afterAll(() => stopCluster(db, one));
const jobs = async () => {
  await db.admin`update jobs set due_at = now() where team_id = ${a}`;
  await one.jobs();
};
/** Rounds of the due jobs until `done`: the frame runs only so many outside jobs of a team a round, the rest after. */
const until = async (done: () => boolean | Promise<boolean>) => {
  for (let round = 0; round < 30 && !(await done()); round++) await jobs();
};

test("a reviewer's launch that outlives five minutes lets no second reviewer start", async () => {
  const author = (await tasks(one.service.db, clock).create(a, { projectRef: p.projectRef, workstreamId: p.workstreamId, title: "Write", kind: "write", prompt: "Write." })).taskId;
  await planned(one, a, author);
  const x = await enqueue(deps, one.service, a, p.projectRef, { prUrl: "https://github.com/acme/web/pull/2", taskId: author });
  await until(async () => (await db.admin`select 1 from jobs where team_id = ${a} and kind = 'train.spawn'`).length > 0);
  launch = held<void>();
  const before = reached;
  const running = until(() => reached > before);
  await launch.asked;
  // The machine still hasn't answered ten minutes on; the Change's review pass looks at it meanwhile.
  nowMs = NOW + 10 * 60_000;
  await db.admin`update train_waits set head = 'P1' where team_id = ${a} and change_id = ${x.changeId} and kind = 'review_pass'`;
  const pass: Job = { jobId: "P1", kind: "train.reviews", data: { changeId: x.changeId }, attempts: 1 };
  await passJob(deps).outside({ team: a, clock, service: one.service }, pass);
  // Whatever the pass asked for runs now, beside the launch that still hangs.
  const asked = await db.admin<{ job_id: string; data: Job["data"] }[]>`select job_id, data from jobs where team_id = ${a} and kind = 'train.spawn'`;
  const again = asked.map((j) => spawnJob(deps).outside({ team: a, clock, service: one.service }, { jobId: j.job_id, kind: "train.spawn", data: j.data, attempts: 1 }));
  launch.release();
  await Promise.all([running, ...again]);
  await jobs();
  expect(spawnsOf(2)).toBe(1);
  const rows = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${a} and change_id = ${x.changeId}`;
  expect(rows).toHaveLength(1);
  nowMs = NOW;
});

test("when recording a reviewer fails, no task escapes before commit and the job starts it once on retry", async () => {
  real = true;
  const author = (await tasks(one.service.db, clock).create(a, { projectRef: p.projectRef, workstreamId: p.workstreamId, title: "Write", kind: "write", prompt: "Write." })).taskId;
  await planned(one, a, author);
  const x = await enqueue(deps, one.service, a, p.projectRef, { prUrl: "https://github.com/acme/web/pull/3", taskId: author });
  await until(async () => (await db.admin`select 1 from jobs where team_id = ${a} and kind = 'train.spawn'`).length > 0);
  // The assignment and the task must roll back together.
  await db.admin.unsafe(`alter table review_tasks add constraint train_test_fail check (change_id <> '${x.changeId}')`);
  await until(async () => (await db.admin`select 1 from jobs where team_id = ${a} and kind = 'train.spawn' and attempts > 0`).length > 0);
  await db.admin.unsafe("alter table review_tasks drop constraint train_test_fail");
  expect(spawnsOf(3)).toBe(0);
  expect(await db.admin`select 1 from tasks where team_id = ${a} and data ->> 'pr' = 'https://github.com/acme/web/pull/3'`).toHaveLength(0);
  await db.admin`update jobs set due_at = now(), leased_until = null where team_id = ${a}`;
  await until(async () => (await db.admin`select 1 from review_tasks where team_id = ${a} and change_id = ${x.changeId}`).length > 0);
  expect(spawnsOf(3)).toBe(1);
  const rows = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${a} and change_id = ${x.changeId}`;
  const started = await db.admin<{ task_id: string }[]>`select data ->> 'taskId' as task_id from tasks where team_id = ${a} and data ->> 'pr' = 'https://github.com/acme/web/pull/3'`;
  expect(started).toHaveLength(1);
  expect(rows.map((r) => r.task_id)).toEqual([started[0]!.task_id]);
  real = false;
});

test("a lease whose taking fails to commit is never renewed, and holds nothing", async () => {
  real = true;
  const author = (await tasks(one.service.db, clock).create(a, { projectRef: p.projectRef, workstreamId: p.workstreamId, title: "Write", kind: "write", prompt: "Write." })).taskId;
  await planned(one, a, author);
  const x = await enqueue(deps, one.service, a, p.projectRef, { prUrl: "https://github.com/acme/web/pull/5", taskId: author });
  await until(async () => (await db.admin`select 1 from jobs where team_id = ${a} and kind = 'train.spawn'`).length > 0);
  // The spawn's transaction takes the launch's lease, then its commit is refused (a deferred check fires at COMMIT).
  await db.admin.unsafe(`create function train_test_refuse() returns trigger language plpgsql as $$ begin raise exception 'commit refused'; end $$`);
  await db.admin.unsafe(`create constraint trigger train_test_refuse after insert on leases deferrable initially deferred for each row when (new.name like 'review.spawn:%') execute function train_test_refuse()`);
  await until(async () => (await db.admin`select 1 from jobs where team_id = ${a} and kind = 'train.spawn' and attempts > 0`).length > 0);
  await db.admin.unsafe("drop trigger train_test_refuse on leases");
  await db.admin.unsafe("drop function train_test_refuse()");
  expect(spawnsOf(5)).toBe(0);
  expect([...renewing(one.service)]).toEqual([]);
  expect((await db.admin`select 1 from leases where team_id = ${a} and name = ${`review.spawn:${x.changeId}`}`).length).toBe(0);
  // Nothing holds the request: its next try starts the reviewer.
  await db.admin`update jobs set due_at = now(), leased_until = null where team_id = ${a}`;
  await until(async () => (await db.admin`select 1 from review_tasks where team_id = ${a} and change_id = ${x.changeId}`).length > 0);
  expect(spawnsOf(5)).toBe(1);
  expect((await db.admin`select 1 from review_tasks where team_id = ${a} and change_id = ${x.changeId}`).length).toBe(1);
  expect([...renewing(one.service)]).toEqual([]);
  real = false;
});

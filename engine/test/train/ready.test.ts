// Every PR a writer opens goes on the train as its task's, exactly once (the hub's train_ready.test.ts): the
// one its end finds for its own branch, and any further one, from a branch such as `fleetd/T7-pricing-2` in any of the
// bot's repos, with no lead having to enqueue it. GitHub is a stand-in that answers PRs from a table.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Service } from "../../src/area.ts";
import { type TrainDeps } from "../../src/train/changes.ts";
import { HOST, type Pull, REVIEW_TASKS, type TrainGithub } from "../../src/train/host.ts";
import { READY_EVERY_MS, readyPass } from "../../src/train/ready.ts";
import type { Instance } from "../../src/instance.ts";
import { waiting } from "./standin.ts";
import { database, instance, project, type TestDb, team, stopCluster } from "../harness.ts";

const time = { ms: Date.UTC(2031, 4, 6, 7, 8, 9) };
const clock = { now: () => time.ms };
const SHA = "0123456789abcdef0123456789abcdef01234567";

/** GitHub's open PRs as the stand-in answers them, by `owner/name#n`. */
const pulls = new Map<string, Pull>();
const github: TrainGithub = {
  ...waiting,
  async pull(_service, _team, repo, number) {
    const pull = pulls.get(`${repo}#${number}`);
    if (!pull) throw new Error("Not Found (404)");
    return pull;
  },
  diff: async () => "",
  async openPulls(_service, _team, repo) {
    return [...pulls.entries()].filter(([k, p]) => k.startsWith(`${repo}#`) && p.state === "open").map(([, p]) => p);
  },
};
const deps: TrainDeps = { host: HOST, github, reviewers: REVIEW_TASKS };

/** PR `n` of `repo` from `branch`, open. */
function pr(repo: string, n: number, branch: string, more: Partial<Pull> = {}): void {
  pulls.set(`${repo}#${n}`, { number: n, state: "open", merged: false, draft: false, head: { ref: branch, sha: SHA, repo: { full_name: repo } }, base: { ref: "main" }, ...more });
}

let db: TestDb;
let one: Instance;
let a: string;
let p1: Awaited<ReturnType<typeof project>>;
let writer: string;

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  one = await instance(db, "one", { clock });
  p1 = await project(db, a, "m1", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it" } }}::jsonb where team_id = ${a} and n = ${Number(p1.workstreamId.slice(1))}`;
  writer = await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    // The bot has two repos: its own, and one more.
    for (const [name, key] of [
      ["web", "github.com/acme/web"],
      ["cloud", "github.com/acme/cloud"],
    ]) {
      await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('m1', 'p1', ${name!}, 'm1', ${`p1-${name}`}, ${key!})`;
    }
    const [row] = await tx<{ n: string }[]>`insert into tasks (machine_id, project_id, workstream_id, state, data) values ('m1', 'p1', ${p1.workstreamId}, 'running', '{}'::jsonb) returning n`;
    const taskId = `T${row!.n}`;
    const task = { taskId, projectRef: p1.projectRef, workstreamId: p1.workstreamId, kind: "write", state: "running", title: "Pricing", branch: `fleetd/${taskId}-pricing` };
    await tx`update tasks set data = ${task}::jsonb where n = ${row!.n}`;
    return taskId;
  });
});
afterAll(() => stopCluster(db, one));

const changes = (repo: string) =>
  db.admin<{ pr: string; task: string | null; ws: string }[]>`
    select pr_number::text as pr, data ->> 'taskId' as task, data ->> 'workstreamId' as ws from changes where team_id = ${a} and repo = ${repo} order by n`;
/** A read of the repo once its minute has passed. */
const pass = (service: Service, repo: string) => {
  time.ms += READY_EVERY_MS;
  return readyPass(deps, service, a, repo);
};

test("a person's branch, another task's lookalike branch, a fork and a draft stay off the train", async () => {
  pr("acme/web", 1, `fleetd/${writer}-pricing`);
  pr("acme/web", 10, "sam/pricing-fix");
  pr("acme/web", 11, `fleetd/${writer}0-pricing`);
  pr("acme/web", 12, `fleetd/${writer}-from-a-fork`, { head: { ref: `fleetd/${writer}-from-a-fork`, sha: SHA, repo: { full_name: "someone/web" } } });
  pr("acme/web", 13, `fleetd/${writer}-draft`, { draft: true });
  await pass(one.service, "acme/web");
  expect(await changes("acme/web")).toEqual([{ pr: "1", task: writer, ws: p1.workstreamId }]);
});

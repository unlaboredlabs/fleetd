// A ready PR no task opened, labelled `fleetd-train`, goes on its repo's train under an order of its own (the hub's
// train_label.test.ts). Without that, a PR a workflow opens with the label (no writer's branch, no task) would sit open
// with no `fleetd/train` status, no review and no queue entry until its lead enqueued it by hand.
// GitHub is a stand-in that answers PRs from a table.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Service } from "../../src/area.ts";
import { type TrainDeps } from "../../src/train/changes.ts";
import { HOST, type Pull, REVIEW_TASKS, type TrainGithub } from "../../src/train/host.ts";
import { LABEL_DONE_WHEN, TRAIN_LABEL } from "fleetd/hub/train/label";
import { READY_EVERY_MS, readyPass } from "../../src/train/ready.ts";
import type { Instance } from "../../src/instance.ts";
import { waiting } from "./standin.ts";
import { database, instance, project, type TestDb, team } from "../harness.ts";

const time = { ms: Date.UTC(2031, 4, 6, 7, 8, 9) };
const clock = { now: () => time.ms };
const SHA = "0123456789abcdef0123456789abcdef01234567";
const REPO = "acme/cloud";

/** GitHub's PRs as the stand-in answers them, by `owner/name#n`, and what the train did to them there. */
const pulls = new Map<string, Pull>();
const removed: string[] = [];
const comments: string[] = [];
let removeFails = false;
const github: TrainGithub = {
  ...waiting,
  async pull(_service, _team, repo, number) {
    const pull = pulls.get(`${repo}#${number}`);
    if (!pull) throw new Error("Not Found (404)");
    return pull;
  },
  diff: async () => "",
  openPulls: async (_service, _team, repo) => [...pulls.entries()].filter(([k, p]) => k.startsWith(`${repo}#`) && p.state === "open").map(([, p]) => p),
  async removeLabel(_service, _team, repo, n, name) {
    if (removeFails) throw new Error("GitHub didn't answer");
    removed.push(`${repo}#${n} ${name}`);
    const pull = pulls.get(`${repo}#${n}`);
    if (pull) pull.labels = (pull.labels ?? []).filter((l) => l.name !== name);
  },
  async comment(_service, _team, repo, n, body) {
    comments.push(`${repo}#${n} ${body}`);
    return comments.length;
  },
};
const deps: TrainDeps = { host: HOST, github, reviewers: REVIEW_TASKS };

/** PR `n` of the repo, open and ready, from a workflow's branch, labelled as given. */
function pr(n: number, more: Partial<Pull> = {}, labels = [TRAIN_LABEL]): void {
  pulls.set(`${REPO}#${n}`, {
    number: n,
    state: "open",
    merged: false,
    draft: false,
    title: "The icons package moves to 2.4.0",
    body: "The newest release.",
    head: { ref: "fleetd/icons-bump", sha: SHA, repo: { full_name: REPO } },
    base: { ref: "main" },
    labels: labels.map((name) => ({ name })),
    ...more,
  });
}

let db: TestDb;
let one: Instance;
let a: string;
let p1: Awaited<ReturnType<typeof project>>;

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  one = await instance(db, "one", { clock });
  p1 = await project(db, a, "m1", "p1");
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${a}, true)`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) values ('m1', 'p1', 'cloud', 'm1', 'p1-cloud', ${`github.com/${REPO}`})`;
    // The repo has a train in the bot, and the bot has no writer at all: one between orders.
    await tx`insert into trains (repo, machine_id, project_id, watch_since_ms) values (${REPO}, 'm1', 'p1', ${time.ms})`;
  });
});
beforeEach(() => {
  pulls.clear();
  removed.length = 0;
  comments.length = 0;
  removeFails = false;
});
afterAll(async () => {
  await one.stop();
  await db.drop();
});

const changes = (n: number) =>
  db.admin<{ id: string; state: string; ws: string; task: string | null }[]>`
    select data ->> 'changeId' as id, state, data ->> 'workstreamId' as ws, data ->> 'taskId' as task from changes where team_id = ${a} and repo = ${REPO} and pr_number = ${n} order by n`;
const order = async (ws: string) => {
  const [row] = await db.admin<{ state: string; data: { brief?: { goal: string; why: string; pointers: string[]; doneWhen: string[] }; source: { channel: string } } }[]>`
    select state, data from workstreams where team_id = ${a} and n = ${Number(ws.slice(1))}`;
  return row!;
};
const orders = async () => (await db.admin<{ n: string }[]>`select n from workstreams where team_id = ${a}`).length;
/** A read of the repo once its minute has passed. */
const pass = (service: Service) => {
  time.ms += READY_EVERY_MS;
  return readyPass(deps, service, a, REPO);
};

test("a labelled PR no task opened goes on its repo's train under an order of its own, briefed from the PR, once", async () => {
  pr(12);
  await pass(one.service);
  const [change, ...more] = await changes(12);
  expect(more).toEqual([]);
  expect(change).toMatchObject({ state: expect.not.stringMatching(/refused|abandoned/), task: null });
  expect(change!.ws).not.toBe(p1.workstreamId);
  const w = await order(change!.ws);
  expect(w.state).toBe("open");
  expect(w.data.source.channel).toBe("train");
  expect(w.data.brief).toMatchObject({ goal: "The icons package moves to 2.4.0", why: "The newest release.", pointers: [`https://github.com/${REPO}/pull/12`], doneWhen: [LABEL_DONE_WHEN] });
  // Read again, a minute later: the same Change, the same order.
  const before = await orders();
  await pass(one.service);
  expect(await changes(12)).toHaveLength(1);
  expect(await orders()).toBe(before);
});

test("without the label, from a fork, or as a draft, a PR no task opened stays off the train and opens no order", async () => {
  const before = await orders();
  pr(2001, {}, []);
  pr(2002, {}, ["dependencies"]);
  pr(2003, { head: { ref: "fleetd/icons-bump", sha: SHA, repo: { full_name: "someone/cloud" } } });
  pr(2004, { draft: true });
  await pass(one.service);
  for (const n of [2001, 2002, 2003, 2004]) expect(await changes(n)).toEqual([]);
  expect(await orders()).toBe(before);
});

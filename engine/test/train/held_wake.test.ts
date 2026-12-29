// The 2-hour lead wake for `ready` Changes held by the `hold` label on real Postgres with two instances:
// asks once at 2 hours (not at 1:59), never twice when two hosts race or after a restart, clears and stays silent
// if the label comes off (even while another PR is in CI), repeats 2 hours after a renewing PR comment or lead chat
// note (ignoring automated comments), excludes `peopleNote` holds, and asks once for the lowest held PR in a stack
// naming how many open Changes wait on it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Change } from "fleetd/contracts";
import { REVIEW_MARK } from "fleetd/hub/reviews/people_rules";
import { DEFAULT_RISK_RULES } from "fleetd/hub/train/merge_rules";
import { HELD, peopleNote } from "fleetd/hub/train/notes";
import { TRAIN_MARK } from "fleetd/hub/train/text";
import type { Instance } from "../../src/instance.ts";
import { trainArea } from "../../src/train/area.ts";
import { type TrainDeps } from "../../src/train/changes.ts";
import { checkHeldWaits } from "../../src/train/held.ts";
import { type Pull, REVIEW_TASKS, type TrainGithub } from "../../src/train/host.ts";
import { putPatch } from "../../src/train/reviews.ts";
import { AREAS, database, instance, project, type TestDb, team, stopCluster } from "../harness.ts";
import { simulated, TRAIN_TEST_MS, waiting } from "./standin.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const START = Date.UTC(2031, 4, 9, 10, 0, 0);
let nowMs = START;
const clock = { now: () => nowMs };
const advance = (ms: number) => { nowMs += ms; };
const sha = (n: number) => n.toString(16).padStart(40, "c");

type PullState = { held: boolean; state?: "open" | "closed"; merged?: boolean; base?: string; actor?: string; comments: { atMs: number; body: string }[] };
const pullStates = new Map<string, PullState>();
const keyOf = (t: string, n: number) => `${t}:${n}`;
const getPull = (t: string, n: number): PullState => pullStates.get(keyOf(t, n)) ?? { held: true, comments: [] };

const github: TrainGithub = {
  ...waiting,
  diff: async () => "",
  pull: async (_s, t, repo, n): Promise<Pull> => {
    const st = getPull(t, n);
    return {
      number: n,
      state: st.state ?? "open",
      merged: st.merged ?? false,
      draft: false,
      title: `PR ${n}`,
      head: { ref: `branch-${n}`, sha: sha(n), repo: { full_name: repo } },
      base: { ref: st.base ?? "main" },
      labels: st.held ? [{ name: "hold" }] : [],
    };
  },
  holdActor: async (_s, t, _repo, n) => getPull(t, n).actor,
  issueComments: async (_s, t, _repo, n, sinceMs) => getPull(t, n).comments.filter((c) => c.atMs > sinceMs),
};
const deps: TrainDeps = { host: simulated, github, reviewers: { ...REVIEW_TASKS, message: async () => {} } };

let db: TestDb;
let one: Instance;
let two: Instance;

beforeAll(async () => {
  db = await database();
  const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps) : area));
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
});
afterAll(() => stopCluster(db, one, two));

async function seedChange(
  t: string,
  prNumber: number,
  opts: { state?: Change["state"]; lastError?: string; after?: string[]; base?: string; held?: boolean; actor?: string; comments?: { atMs: number; body: string }[] } = {},
) {
  const r = { machineId: "m1", projectId: "p1" };
  pullStates.set(keyOf(t, prNumber), {
    held: opts.held ?? opts.lastError === HELD,
    base: opts.base,
    actor: opts.actor,
    comments: opts.comments ?? [],
  });
  const headSha = sha(prNumber);
  const patchId = `p${prNumber}`;
  const changeId = await one.service.db.transaction(t, async (tx) => {
    const [row] = await tx<{ n: string }[]>`
      insert into changes (repo, pr_number, state, machine_id, project_id, train_order, data)
      values ('acme/web', ${prNumber}, ${opts.state ?? "ready"}, ${r.machineId}, ${r.projectId}, ${prNumber}, '{}'::jsonb)
      returning n`;
    const id = `X${row!.n}`;
    const change: Change = {
      changeId: id,
      projectRef: r,
      workstreamId: "W1",
      taskId: `T${prNumber}`,
      repo: "acme/web",
      prNumber,
      prUrl: `https://github.com/acme/web/pull/${prNumber}`,
      branch: `branch-${prNumber}`,
      headSha,
      patchId,
      state: opts.state ?? "ready",
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      reviews: [],
      ...(opts.lastError !== undefined ? { lastError: opts.lastError } : {}),
      ...(opts.after !== undefined ? { after: opts.after } : {}),
    };
    await tx`update changes set data = ${change}::jsonb where n = ${row!.n}`;
    if (opts.base !== undefined) await putPatch(tx, id, headSha, patchId, opts.base);
    return id;
  });
  return changeId;
}

const runCheck = (inst: Instance, t: string) =>
  checkHeldWaits(deps, inst.service, t, (work) => inst.service.db.transaction(t, (tx) => work({ tx })), "acme/web");

const wakes = async (t: string): Promise<string[]> =>
  (await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${t} order by n`).map((r) => r.text);

test("asks once at 2 hours (not at 1:59) with who held it, and never repeats without a renewal or across restarts", async () => {
  const t = await team(db, "wake-basic");
  await project(db, t, "m1", "p1");
  await seedChange(t, 1, { lastError: HELD, actor: "alex" });

  // t=0: records wait start, does not wake.
  await runCheck(one, t);
  expect(await wakes(t)).toEqual([]);

  // t=1h59m: still silent.
  advance(HOUR + 59 * MIN);
  await runCheck(one, t);
  expect(await wakes(t)).toEqual([]);

  // t=2h00m: wakes once with actor and guidance.
  advance(MIN);
  await runCheck(one, t);
  const lines = await wakes(t);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("PR #1");
  expect(lines[0]).toContain("held for 2h (by alex)");
  expect(lines[0]).toContain("Merge it");

  // t=3h and t=5h across both instances (simulating restart/another host): still only the one wake.
  advance(HOUR);
  await runCheck(two, t);
  advance(2 * HOUR);
  await runCheck(one, t);
  await runCheck(two, t);
  expect(await wakes(t)).toHaveLength(1);
}, TRAIN_TEST_MS);

test("two hosts racing at 2 hours wake the lead exactly once", async () => {
  const t = await team(db, "wake-race");
  await project(db, t, "m1", "p1");
  await seedChange(t, 1, { lastError: HELD, actor: "alice" });
  await runCheck(one, t);

  advance(2 * HOUR);
  await Promise.all([runCheck(one, t), runCheck(two, t)]);
  expect(await wakes(t)).toHaveLength(1);
}, TRAIN_TEST_MS);

test("removing the hold label before 2 hours clears the wait and never wakes (even while another PR is in CI)", async () => {
  const t = await team(db, "wake-unheld");
  await project(db, t, "m1", "p1");
  await seedChange(t, 1, { state: "ci", held: false });
  const heldId = await seedChange(t, 2, { state: "ready", lastError: HELD, held: true });
  await runCheck(one, t);

  // Label removed on GitHub at 1h30m while PR #1 is still in CI.
  advance(90 * MIN);
  pullStates.get(keyOf(t, 2))!.held = false;

  // At 2h00m, checkHeldWaits re-checks GitHub, clears HELD and train_waits, and sends no wake.
  advance(30 * MIN);
  await runCheck(one, t);
  expect(await wakes(t)).toEqual([]);
  const [row] = await db.admin<{ data: Change }[]>`select data from changes where team_id = ${t} and n = ${Number(heldId.slice(1))}`;
  expect(row!.data.lastError).toBeUndefined();
  expect(await db.admin`select 1 from train_waits where team_id = ${t} and change_id = ${heldId}`).toEqual([]);
}, TRAIN_TEST_MS);

test("repeats 2 hours after a renewing PR comment while ignoring automated fleetd comments", async () => {
  const t = await team(db, "wake-comment");
  await project(db, t, "m1", "p1");
  await seedChange(t, 1, { lastError: HELD });
  await runCheck(one, t);

  advance(2 * HOUR);
  await runCheck(one, t);
  expect(await wakes(t)).toHaveLength(1);

  // Automated comments at 2h10m and 2h15m must NOT renew the hold.
  pullStates.get(keyOf(t, 1))!.comments.push(
    { atMs: nowMs + 10 * MIN, body: `Train update ${TRAIN_MARK}` },
    { atMs: nowMs + 15 * MIN, body: `Review summary ${REVIEW_MARK}` },
  );
  // Real renewing comment at 2h30m.
  const renewedAt = nowMs + 30 * MIN;
  pullStates.get(keyOf(t, 1))!.comments.push({ atMs: renewedAt, body: "Keeping hold until migration finishes." });

  // At 4h00m: renewal is detected (`renew`), next ask scheduled for 4h30m (not now).
  advance(2 * HOUR);
  await runCheck(one, t);
  expect(await wakes(t)).toHaveLength(1);

  // At 4h29m: still silent.
  advance(29 * MIN);
  await runCheck(one, t);
  expect(await wakes(t)).toHaveLength(1);

  // At 4h30m: wakes a second time with cumulative duration (4h 30m).
  advance(MIN);
  await runCheck(one, t);
  const lines = await wakes(t);
  expect(lines).toHaveLength(2);
  expect(lines[1]).toContain("held for 4h 30m");
}, TRAIN_TEST_MS);

test("repeats 2 hours after a renewing lead chat note mentioning #prNumber", async () => {
  const t = await team(db, "wake-chat");
  await project(db, t, "m1", "p1");
  await seedChange(t, 7, { lastError: HELD });
  await runCheck(one, t);

  advance(2 * HOUR);
  await runCheck(one, t);
  expect(await wakes(t)).toHaveLength(1);

  // Insert an unrelated lead note, a human note, a history note, and finally a real lead note mentioning #7 at 2h20m.
  const noteAt = nowMs + 20 * MIN;
  await one.service.db.transaction(t, (tx) => tx`insert into chat_messages (machine_id, project_id, seq, created_ms, data) values
    ('m1', 'p1', 1, ${noteAt - 5 * MIN}, ${{ author: "human", text: "keep #7 held" }}::jsonb),
    ('m1', 'p1', 2, ${noteAt - 4 * MIN}, ${{ author: "lead", text: "unrelated status" }}::jsonb),
    ('m1', 'p1', 3, ${noteAt - 3 * MIN}, ${{ author: "lead", history: true, text: "old #7" }}::jsonb),
    ('m1', 'p1', 4, ${noteAt}, ${{ author: "lead", text: "Keeping #7 on hold until deploy finishes." }}::jsonb)`);

  // At 4h00m: detects chat renewal (`state = waiting, since_ms = noteAt`).
  advance(2 * HOUR);
  await runCheck(one, t);
  expect(await wakes(t)).toHaveLength(1);

  // At 4h20m: wakes again with cumulative duration (4h 20m).
  advance(20 * MIN);
  await runCheck(one, t);
  const lines = await wakes(t);
  expect(lines).toHaveLength(2);
  expect(lines[1]).toContain("held for 4h 20m");
}, TRAIN_TEST_MS);

test("people-merge holds never trigger the 2-hour held wake", async () => {
  const t = await team(db, "wake-people");
  await project(db, t, "m1", "p1");
  await seedChange(t, 1, { lastError: peopleNote("acme/web"), held: false });
  await runCheck(one, t);
  advance(3 * HOUR);
  await runCheck(one, t);
  expect(await wakes(t)).toEqual([]);
}, TRAIN_TEST_MS);

test("where people merge, the lead isn't asked about a `hold`: it can't merge the PR", async () => {
  const t = await team(db, "wake-people-hold");
  await project(db, t, "m1", "p1");
  await seedChange(t, 1, { lastError: HELD });
  const people: TrainDeps = { ...deps, host: { ...simulated, whoMerges: async () => ({ merges: "people", rules: DEFAULT_RISK_RULES }) } };
  const check = () => checkHeldWaits(people, one.service, t, (work) => one.service.db.transaction(t, (tx) => work({ tx })), "acme/web");
  await check();
  advance(3 * HOUR);
  await check();
  expect(await wakes(t)).toEqual([]);
}, TRAIN_TEST_MS);

test("inside a stack (via after and base branch), asks only for the lowest held PR naming how many wait on it", async () => {
  const t = await team(db, "wake-stack");
  await project(db, t, "m1", "p1");
  // PR #1 (held, base=main) <- PR #2 (held, stacked by base=branch-1) <- PR #3 (ready, stacked by after PR #2).
  await seedChange(t, 1, { lastError: HELD, base: "main", held: true });
  await seedChange(t, 2, { lastError: HELD, base: "branch-1", held: true });
  await seedChange(t, 3, { state: "ready", after: ["https://github.com/acme/web/pull/2"], held: false });
  await runCheck(one, t);

  advance(2 * HOUR);
  await runCheck(one, t);
  const lines = await wakes(t);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("PR #1");
  expect(lines[0]).toContain("2 changes wait on it");
}, TRAIN_TEST_MS);

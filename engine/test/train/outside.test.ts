// Merges outside the train on two instances against a stand-in GitHub: a PR a person merged into the base after the
// train came to the repo is reported once as `pr.merged_outside`, with who merged it, and its lead hears of it unless
// the work area's landing scanner watches that base (its own line tells the lead then). A PR merged before the train
// existed, into a base the train doesn't guard, from a scratch branch of the train, or as the train's own merge is
// not. Another team's train is its own. The adapter's calls are held to GitHub's API on a local stand-in.
import { afterAll, beforeAll, expect } from "bun:test";
import type { MergedPull } from "fleetd/hub/work/landing_rules";
import { add, state } from "../../src/chat/messages.ts";
import type { Instance } from "../../src/instance.ts";
import { trainArea } from "../../src/train/area.ts";
import type { TrainDeps } from "../../src/train/changes.ts";
import { GithubUnavailable, HOST, REVIEW_TASKS } from "../../src/train/host.ts";
import * as records from "../../src/train/records.ts";
import { type AfterDeps, type AfterGithub, ensureWatch, type MergedBy } from "../../src/train/watched.ts";
import { AREAS, database, instance, project, type TestDb, team, stopCluster } from "../harness.ts";
import { drain, waiting, ownTests } from "./standin.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const MINUTE = 60_000;
const REPO = "acme/web";
const iso = (ms: number) => new Date(ms).toISOString();

/** GitHub as the stand-in holds it, per team: the merged PRs, who merged each, whether it answers. */
/** GitHub as the stand-in holds it, per team: also each PR's base (else `main`), and whether a PR's read answers. */
type Hub = { merged: MergedPull[]; by: Map<number, MergedBy>; down: boolean; bases: Map<number, string>; pullsDown: boolean };
const hubs = new Map<string, Hub>();
const hubOf = (t: string) => hubs.get(t) ?? (hubs.set(t, { merged: [], by: new Map(), down: false, bases: new Map(), pullsDown: false }), hubs.get(t)!);
const afterGithub: AfterGithub = {
  defaultBranch: async () => "main",
  checkRuns: async () => [],
  shaRunEvents: async () => [],
  rerunJob: async () => {},
  rerunFailedJobs: async () => {},
  jobLog: async () => "",
  scheduledRuns: async () => [],
  runJobs: async () => [],
  commitsSince: async () => ({ commits: [], total: 0 }),
  mergedPulls: async (_s, t) => {
    if (hubOf(t).down) throw new GithubUnavailable("GitHub can't be reached");
    return structuredClone(hubOf(t).merged);
  },
  mergedBy: async (_s, t, _repo, n) => hubOf(t).by.get(n),
};
const after: AfterDeps = { github: afterGithub, settings: async () => ({ fastChecks: [], afterMerge: [] }) };
const deps: TrainDeps = {
  host: HOST,
  github: {
    ...waiting,
    pull: async (_s, t, _repo, n) => {
      if (hubOf(t).pullsDown) throw new GithubUnavailable("GitHub can't be reached");
      return { number: n, state: "open", merged: false, draft: false, head: { ref: `b${n}`, sha: "a".repeat(40), repo: { full_name: REPO } }, base: { ref: hubOf(t).bases.get(n) ?? "main" } };
    },
    diff: async () => "",
  },
  reviewers: { ...REVIEW_TASKS, message: async () => {} },
};

let db: TestDb;
let one: Instance;
let two: Instance;
const at: Record<string, { machineId: string; projectId: string }> = {};

beforeAll(async () => {
  db = await database();
  const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps, after) : area));
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
});
afterAll(() => stopCluster(db, one, two));

// Each test has teams and a clock of its own (./standin.ts).
const { clock, ownTest } = ownTests(NOW, () => db, newTeam);
let teams = 0;
/** A team of the test's own, as each test needs it. */
async function newTeam(name: string): Promise<string> {
  const t = await team(db, `${name}${++teams}`);
  at[t] = (await project(db, t, "m1", "p1")).projectRef;
  // The team's train came to the repo now: what merged before is history.
  await one.service.db.transaction(t, (tx) => records.ensureTrain(tx, REPO, at[t]!, NOW));
  await watching(t);
  return t;
}

/** The teams' watch passes, a minute and a bit on the test's clock, on both instances until none of their train jobs is due (at most 20 rounds). */
async function pass(time: { ms: number }, teamIds: string[]): Promise<void> {
  time.ms += 1.1 * MINUTE;
  const teams = db.admin.array(teamIds, "uuid");
  for (let i = 0; i < 20; i++) {
    await db.admin`update jobs set due_at = now(), leased_until = null where kind like 'train.%' and team_id = any(${teams}) and due_at > now()`;
    await drain([one, two]);
    const [left] = await db.admin<{ n: string }[]>`select count(*) as n from jobs where kind like 'train.%' and team_id = any(${teams}) and due_at <= now() and (leased_until is null or leased_until < now())`;
    if (Number(left?.n) === 0) return;
  }
  throw new Error("train jobs were still due after 20 rounds");
}
/** Starts the team's watch, as the step does for every train repo. */
async function watching(t: string): Promise<void> {
  await one.service.db.transaction(t, (tx) => ensureWatch(tx, REPO, clock.now()));
}
const merge = (n: number, atMs: number, more: Partial<MergedPull> = {}): MergedPull => ({ number: n, mergedAt: iso(atMs), mergeSha: `M${n}`.padEnd(40, "0"), base: "main", head: `feature-${n}`, authorBot: false, createdAt: iso(atMs - MINUTE), ...more });
const reported = async (t: string) =>
  await db.admin<{ summary: string; data: Record<string, unknown>; machine_id: string; project_id: string }[]>`
    select data ->> 'summary' as summary, data -> 'data' as data, data ->> 'machineId' as machine_id, data ->> 'projectId' as project_id
    from events where team_id = ${t} and type = 'pr.merged_outside' order by seq`;
/** The train lines its project's lead has pending: each pass starts with none, so a wake isn't flushed before it is read. */
const told = async (t: string) => (await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${t} and trigger ->> 'kind' = 'line' and trigger ->> 'line' = 'train'`).map((r) => r.text);
const quiet = async () => {
  await db.admin`delete from lead_triggers`;
  await db.admin`delete from jobs where kind = 'leads.wake_flush'`;
};

ownTest("a PR a person merged into the base is reported once, with who merged it, and its lead hears of it", async ({ a, b, time }) => {
  const h = hubOf(a);
  h.merged = [
    merge(5, NOW + MINUTE),
    // History: merged before the team's train came to the repo.
    merge(4, NOW - MINUTE),
    // Into a base the train doesn't guard.
    merge(6, NOW + MINUTE, { base: "experiments" }),
    // A scratch branch of the train's.
    merge(7, NOW + MINUTE, { head: "fleetd/train/batch-1" }),
  ];
  h.by.set(5, { login: "octo", type: "User" });
  // What its chat asks about merging it, after its hello: over once it is merged.
  await one.service.db.transaction(a, (tx) => add(tx, clock, at[a]!, { author: "lead", text: "Hello." }));
  await one.service.db.transaction(a, (tx) => add(tx, clock, at[a]!, { author: "lead", text: "Do you want to merge #5 now?" }));
  const waits = async () => (await one.service.db.transaction(a, (tx) => state(tx, clock, at[a]!, false))).needsYou;
  expect(await waits()).toBe(true);
  time.ms = NOW + 2 * MINUTE;
  await quiet();
  await pass(time, [a, b]);
  expect(await waits()).toBe(false);
  const events = await reported(a);
  expect(events.map((e) => e.summary)).toEqual(["acme/web#5 was merged into main without the merge train."]);
  expect(events[0]!.data).toEqual({
    repo: REPO,
    prNumber: 5,
    mergedAt: iso(NOW + MINUTE),
    head: "feature-5",
    base: "main",
    mergedSha: "m5".padEnd(40, "0"),
    prCreatedAt: iso(NOW),
    authorKind: "human",
    mergedByKind: "human",
    mergedBy: "octo",
  });
  expect(events[0]).toMatchObject({ machine_id: "m1", project_id: "p1" });
  expect(await told(a)).toEqual([expect.stringContaining("acme/web#5 was merged into main without the merge train.")]);
  // Read again on either instance: nothing twice.
  await quiet();
  await pass(time, [a, b]);
  await pass(time, [a, b]);
  expect(await reported(a)).toHaveLength(1);
  expect(await told(a)).toEqual([]);
  // The other team's train saw none of it.
  expect(await reported(b)).toEqual([]);
});

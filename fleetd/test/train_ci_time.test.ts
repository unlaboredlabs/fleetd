// When a pull request or a batch runs out of time in CI: a job that runs too long, or a queue in which nothing starts
// or finishes any more. Jobs waiting for a free machine while others go on don't count (src/hub/train/stall.ts).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { CheckRun } from "../src/hub/train/checks.ts";
import { CI_QUEUE_CEILING_MS, CI_RUNNING_TIMEOUT_MS, HELD } from "../src/hub/train/notes.ts";
import { stalled, stallWhy } from "../src/hub/train/stall.ts";
import { Kit, REPO } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
setDefaultTimeout(30_000);

const MIN = 60_000;
const LIMITS = { ciTimeoutMs: CI_RUNNING_TIMEOUT_MS, ciQueueCeilingMs: CI_QUEUE_CEILING_MS };

/** A job a machine takes `starts` minutes after its head went into CI and finishes `ends` minutes after (Infinity: never), passing unless `skipped`. */
type Job = [name: string, starts: number, ends: number, ended?: "skipped"];
/** The jobs as GitHub shows them at `now`, a queued one stamped with when it was made. */
const shown = (jobs: Job[], since: number, now: number): CheckRun[] =>
  jobs.map(([name, starts, ends, ended = "success"], i) => {
    const at = (min: number) => new Date(since + min * MIN).toISOString();
    const done = now >= since + ends * MIN;
    const running = now >= since + starts * MIN;
    return { id: i + 1, name, status: done ? "completed" : running ? "in_progress" : "queued", conclusion: done ? ended : null, started_at: at(running ? starts : 0), completed_at: done ? at(ends) : null, html_url: `https://github.com/${REPO}/actions/runs/1/job/${i + 1}` };
  });

const LINUX: Job[] = [["changes", 0, 1], ["linux unit", 1, 7], ["linux server", 1, 9], ["linux e2e", 1, 10]];
/** A batch the train closed after 45 minutes: Linux green, one Mac job done, two still waiting for one of a few Macs. */
const MACS_BUSY: Job[] = [...LINUX, ["mac 1/3", 58, 72], ["mac 2/3", 63, 77], ["mac 3/3", 26, 38]];

const BATCH = "fleetd/train/batch";
const BEHIND = "fleetd/train/1/train/batch";

/** A kit where PRs are green on their own heads, and the jobs of a head on `branch` are `jobs[branch]`. */
function kit(jobs: Record<string, Job[]>): Kit {
  const k = new Kit({ pollIntervalMs: 30_000 });
  kits.push(k);
  const since = new Map<string, [number, string]>();
  k.gh.runs = (sha) => {
    if (!since.has(sha)) {
      const branch = [...k.gh.pulls.values()].find((p) => p.state === "open" && k.gh.headOf(p.branch) === sha)?.branch;
      if (branch !== undefined) since.set(sha, [k.clock.ms, branch]);
    }
    const [from, branch] = since.get(sha) ?? [0, ""];
    return shown(jobs[branch] ?? [["ci", 0, 0]], from, k.clock.ms);
  };
  return k;
}

const ONE = "fleetd/T11-one";
async function add(k: Kit, n: number, branch: string): Promise<void> {
  k.pr(n, branch, { [`${n}.md`]: `${n}\n` });
  await k.enqueue(n);
}
async function two(k: Kit): Promise<void> {
  await add(k, 11, ONE);
  await add(k, 12, "fleetd/T12-two");
  k.clock.ms += 61_000;
}
/** PR 13, ready and green on its own head, for a batch to form with it behind what is in CI. */
function third(k: Kit): void {
  k.pr(13, "fleetd/T13-three", { "13.md": "13\n" });
  k.train.records.create({ ...k.change(11), prNumber: 13, prUrl: `https://github.com/${REPO}/pull/13`, headSha: k.gh.headOf("fleetd/T13-three")!, state: "ready" });
}
/** Every note the train put on PR `n`, in order, while `run` ran. */
async function notes(k: Kit, n: number, run: () => Promise<unknown>): Promise<string[]> {
  const out: string[] = [];
  const update = k.train.update.bind(k.train);
  k.train.update = (id, from, f) => {
    const c = update(id, from, f);
    if (c?.prNumber === n && c.lastError !== undefined && c.lastError !== out.at(-1)) out.push(c.lastError);
    return c;
  };
  await run();
  return out;
}
const pullOn = (k: Kit, branch: string) => [...k.gh.pulls].find(([, p]) => p.branch === branch)!;
const states = (k: Kit, ...prs: number[]) => prs.map((n) => k.change(n).state);

test("a batch whose Mac jobs wait past 45 minutes for a machine stays in CI and merges once they are green", async () => {
  const k = kit({ [BATCH]: MACS_BUSY });
  await two(k);
  const began = k.clock.ms;
  await k.train.step(REPO);
  const [batch, pull] = pullOn(k, BATCH);
  expect(pull.merged).toBe(true);
  expect(k.gh.log.filter((l) => l.startsWith("merge"))).toEqual([`merge #${batch}`]);
  expect(k.clock.ms - began).toBeGreaterThan(76 * MIN);
  expect(states(k, 11, 12)).toEqual(["merged", "merged"]);
});

test("a pull request alone whose Mac jobs wait past 45 minutes for a machine stays in CI and merges", async () => {
  const k = kit({ [ONE]: MACS_BUSY });
  await add(k, 11, ONE);
  await k.settle();
  expect(states(k, 11)).toEqual(["merged"]);
});

const HUNG: Job[] = [...LINUX, ["mac 1/3", 20, Infinity]];
const STILL: Job[] = [...LINUX, ["mac 1/3", Infinity, Infinity], ["mac 2/3", Infinity, Infinity]];
for (const [what, jobs, minutes, why] of [
  ["a job that hangs", HUNG, 65, "mac 1/3 ran for 45 min without finishing"],
  ["a queue that stands still", STILL, 130, "mac 1/3, mac 2/3 waited for a runner, and no check started or finished for 120 min"],
] as const) {
  test(`${what} still ends a batch's wait, and says so`, async () => {
    const k = kit({ [BATCH]: [...jobs] });
    await two(k);
    const began = k.clock.ms;
    let gaveUp = 0;
    const said = await notes(k, 11, async () => {
      const release = k.train.update;
      k.train.update = (id, from, f) => {
        const c = release(id, from, f);
        if (c?.lastError?.includes("timed out")) gaveUp ||= k.clock.ms - began;
        return c;
      };
      await k.train.step(REPO);
    });
    expect(said).toContain(`batch #${pullOn(k, BATCH)[0]}'s CI timed out: ${why}; each of its PRs goes alone`);
    expect(Math.abs(gaveUp / MIN - minutes)).toBeLessThan(2);
    expect(pullOn(k, BATCH)[1].merged).toBe(false);
  });

  test(`${what} still ends a pull request's wait, and says so`, async () => {
    const k = kit({ [ONE]: [...jobs] });
    await add(k, 11, ONE);
    await k.train.step(REPO);
    expect(k.change(11).state).toBe("ci_failed");
    expect(k.change(11).lastError).toMatch(/^CI timed out on \w+: /);
    expect(k.change(11).lastError).toContain(why);
  });
}

for (const alone of [false, true]) {
  const ahead = alone ? "a pull request" : "a batch";
  const chain = async (behind: Job[]): Promise<[Kit, number[]]> => {
    const k = kit({ [alone ? ONE : BATCH]: HUNG, [BEHIND]: behind });
    if (alone) await add(k, 11, ONE);
    else await two(k);
    third(k);
    return [k, alone ? [11] : [11, 12]];
  };

  test(`${ahead} out of time lands with the batch built on it once that one passes`, async () => {
    const [k, prs] = await chain([...LINUX, ["mac 1/3", 70, 84]]);
    const said = await notes(k, 11, () => k.train.step(REPO));
    const [behind, pull] = pullOn(k, BEHIND);
    expect(said.some((s) => s.startsWith("out of time in CI: mac 1/3 ran for 45 min") && s.includes(`batch #${behind}`))).toBe(true);
    expect(pull.merged).toBe(true);
    expect(k.gh.log.filter((l) => l.startsWith("merge"))).toEqual([`merge #${behind}`]);
    expect(states(k, ...prs, 13)).toEqual([...prs.map(() => "merged" as const), "merged"]);
  });

  test(`${ahead} out of time is given up once the batch built on it can't pass either`, async () => {
    const [k, prs] = await chain([...LINUX, ["mac 1/3", 50, Infinity]]);
    const ours = await notes(k, 11, () => k.train.step(REPO));
    expect(ours.some((s) => s.includes("timed out") && s.includes("mac 1/3 ran for 45 min without finishing"))).toBe(true);
    await k.settle();
    expect(pullOn(k, BEHIND)[1].merged).toBe(false);
    // Each goes alone; the one that hangs on its own head stays out.
    expect(states(k, ...prs, 13)).toEqual(alone ? ["ci_failed", "merged"] : ["merged", "merged", "merged"]);
  });
}

for (const [what, workflow, behindRuns] of [
  ["a batch pull request skips by its workflow", "    if: ${{ !endsWith(github.head_ref, 'train/batch') }}\n", undefined],
  ["the batch behind it skipped", "", 60],
] as const) {
  test(`a pull request out of time never lands with the batch behind it on a check ${what}`, async () => {
    const k = kit({ [ONE]: [["unit", 0, 1], ["e2e", 1, Infinity]], [BEHIND]: [["unit", behindRuns ? 20 : 0, behindRuns ?? 1], ["e2e", 0, 1, "skipped"]] });
    k.commitMain({ ".github/workflows/ci.yml": `on: pull_request\njobs:\n  unit:\n    runs-on: ubuntu-latest\n  e2e:\n${workflow}    runs-on: ubuntu-latest\n` });
    // PRs in line are green on their own heads, that check included.
    const runs = k.gh.runs!;
    k.gh.runs = (sha) => (sha === k.gh.headOf("fleetd/T13-three") ? shown([["unit", 0, 0], ["e2e", 0, 0]], 0, k.clock.ms) : runs(sha));
    await add(k, 11, ONE);
    third(k);
    const said = await notes(k, 13, () => k.train.step(REPO));
    expect(pullOn(k, BEHIND)[1].merged).toBe(false);
    expect(k.change(11)).toMatchObject({ state: "ci_failed", lastError: expect.stringContaining("e2e ran for 45 min without finishing") });
    const why = behindRuns ? "doesn't run e2e, which #11 ahead still needs" : "e2e ran for 45 min";
    expect(said.some((s) => s.includes(why))).toBe(true);
  });
}

/** PR 11 alone in CI with PR 13 to form a batch behind it: what the train said on PR 13. */
async function rideOn(k: Kit): Promise<string[]> {
  await add(k, 11, ONE);
  third(k);
  return await notes(k, 13, () => k.train.step(REPO));
}

test("a pull request out of time on a required check that never came doesn't land with a batch that skipped it", async () => {
  const k = kit({ [ONE]: [["unit", 0, 1]], [BEHIND]: [["unit", 20, 60], ["e2e", 0, 1, "skipped"]] });
  k.gh.required = ["unit", "e2e"];
  const runs = k.gh.runs!;
  k.gh.runs = (sha) => (sha === k.gh.headOf("fleetd/T13-three") ? shown([["unit", 0, 0], ["e2e", 0, 0]], 0, k.clock.ms) : runs(sha));
  const said = await rideOn(k);
  expect(k.change(11)).toMatchObject({ state: "ci_failed", lastError: expect.stringContaining("the required check e2e never reported") });
  expect(pullOn(k, BEHIND)[1].merged).toBe(false);
  expect(said.some((s) => s.includes("doesn't run e2e, which #11 ahead still needs"))).toBe(true);
});

test("a pull request out of time on another CI provider's status lands with the batch behind it that has it green", async () => {
  const k = kit({ [ONE]: [["unit", 0, 1]], [BEHIND]: [["unit", 20, 60]] });
  // Rules the train can't read in full: every status counts, beside the check runs.
  k.gh.unreadable = ["contexts"];
  k.gh.provider = (sha) => [["circle/e2e", sha === k.gh.headOf(ONE) ? "pending" : "success"]];
  await rideOn(k);
  expect(pullOn(k, BEHIND)[1].merged).toBe(true);
  expect(states(k, 11, 13)).toEqual(["merged", "merged"]);
});

test("a batch out of time gives its CI machines to the batch built on it, whose runs go on", async () => {
  const k = kit({ [BATCH]: HUNG, [BEHIND]: [...LINUX, ["mac 1/3", 70, 84]] });
  await two(k);
  third(k);
  const began = k.clock.ms;
  const heads = new Map<string, [number, string]>();
  k.gh.shaRuns = (sha) => {
    const branch = [BATCH, BEHIND].find((b) => k.gh.headOf(b) === sha);
    if (branch && !heads.has(sha)) heads.set(sha, [heads.size + 1, branch]);
    const [id, head_branch] = heads.get(sha) ?? [];
    return id ? [{ id, event: "pull_request", head_sha: sha, head_branch, status: "in_progress" }] : [];
  };
  const cancelled: [string, number][] = [];
  k.gh.cancelReply = (id) => {
    cancelled.push([[...heads.values()].find(([n]) => n === id)![1], Math.round((k.clock.ms - began) / MIN)]);
    return undefined;
  };
  await k.train.step(REPO);
  expect(pullOn(k, BEHIND)[1].merged).toBe(true);
  expect(cancelled[0]).toEqual([BATCH, 65]);
  expect(cancelled.filter(([branch]) => branch === BEHIND)).toEqual([]);
});

test("a hold put on a batch out of time, while the one built on it could still land both, keeps that pull request out", async () => {
  const k = kit({ [BATCH]: HUNG, [BEHIND]: [...LINUX, ["mac 1/3", 80, 94]] });
  await two(k);
  third(k);
  const began = k.clock.ms;
  const runs = k.gh.runs!;
  k.gh.runs = (sha) => {
    const { labels } = k.gh.pulls.get(12)!;
    if (k.clock.ms - began > 75 * MIN && !labels.includes("hold")) labels.push("hold");
    return runs(sha);
  };
  await k.train.step(REPO);
  expect(k.clock.ms - began).toBeLessThan(80 * MIN);
  expect(states(k, 11, 12)).toEqual(["merged", "ready"]);
  expect(k.change(12).lastError).toBe(HELD);
  expect(pullOn(k, BEHIND)[1].merged).toBe(false);
});

const at = (jobs: Job[], min: number, unreported: string[] = []) => {
  const own = shown(jobs, 0, min * MIN);
  return stalled(own, own.filter((r) => r.status !== "completed"), unreported, 0, min * MIN, LIMITS);
};

test("a job's time counts from its own start, and a queue's from the last job to start or finish", () => {
  for (const min of [10, 44, 46, 57, 71, 76]) expect(at(MACS_BUSY, min)).toBeUndefined();
  expect(at(HUNG, 64)).toBeUndefined();
  expect(at(HUNG, 65)).toEqual({ kind: "running", names: ["mac 1/3"] });
  expect(at(STILL, 129)).toBeUndefined();
  expect(at(STILL, 130)).toEqual({ kind: "queued", names: ["mac 1/3", "mac 2/3"] });
});

test("a required check that never came has its time from the last one to finish, and other jobs still to run hold it", () => {
  expect(at(LINUX, 54, ["e2e"])).toBeUndefined();
  expect(at(LINUX, 55, ["e2e"])).toEqual({ kind: "unreported", names: ["e2e"], all: true });
  expect(at(LINUX, 55)).toEqual({ kind: "unsettled" });
  // Not waited for, but the missing one may need it.
  const own = shown([...LINUX, ["mac 1/3", 80, 90]], 0, 70 * MIN);
  expect(stalled(own, [], ["e2e"], 0, 70 * MIN, LIMITS)).toBeUndefined();
});

test("no check at all has 45 minutes, and the reason names what ran out", () => {
  expect(stalled([], [], [], 0, 44 * MIN, LIMITS)).toBeUndefined();
  expect(stalled([], [], [], 0, 45 * MIN, LIMITS)).toEqual({ kind: "no_checks" });
  expect(stallWhy({ kind: "unreported", names: ["e2e"], all: true }, LIMITS)).toBe("the required check e2e never reported within 45 min of the last one to finish; every other check passed");
});

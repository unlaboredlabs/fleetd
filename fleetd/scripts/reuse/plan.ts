// CI's plan: which test files have to run, and in how many jobs.
//
//   bun fleetd/scripts/reuse/plan.ts <store.gz> <out> [jobs]
//
// A test file runs unless a kept result holds for everything it read (record.ts): one main keeps, one of this pull
// request's earlier runs, one of the pull requests a batch or a push to main names, or one of main's that still go (adopt.ts). `<store.gz>`: main's, where
// there is one. Writes what it took over from pull requests to `<out>`, and the jobs to $GITHUB_OUTPUT as `tests`:
// `[{"part":1,"engine":true,"names":"a b"}]`, empty when nothing has to run. Of the whole jobs $JOBS names (jobs.ts), those
// no kept result holds for go there as `jobs`, `["desktop"]`, and as `computer` the word for the one they were planned for. With `jobs` only those are planned. TEST_REUSE=off runs everything, but
// a pull request's Android build, which is started by what it changes and never by a kept result.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { adopt, type Api, github, numbers, underway } from "./adopt.ts";
import { outside } from "./closure.ts";
import { inputs, JOBS, key, type Outside } from "./jobs.ts";
import { Tree } from "./record.ts";
import { setting as word, Store } from "./store.ts";
import { computer, type Test, testsOf, where } from "./suites.ts";
import { JOB } from "./tests.ts";

/** Test files a job runs at once (tests.ts). */
const LANES = 4;
/** Jobs at most: GitHub starts about 60 at once for all of this repository's runs. */
export const MOST = 9;
/** One more job is worth its set-up while the tests take longer than this. */
const LONG_MS = 45_000;
/** What a test file nobody has timed is taken to need. */
const UNKNOWN_MS = 5_000;

export type Part = { part: number; engine: boolean; names: string };

/** `tests` over as few jobs as keep them under LONG_MS, or as end no later than more would; each job's slowest first. */
export function parts(tests: { name: string; ms: number; engine: boolean }[]): Part[] {
  if (tests.length === 0) return [];
  const sorted = tests.toSorted((a, b) => b.ms - a.ms || (a.name < b.name ? -1 : 1));
  const over = (jobs: number) => {
    const lanes = Array.from({ length: jobs * LANES }, (_, i) => ({ job: i % jobs, ms: 0 }));
    const lists: (typeof tests)[] = Array.from({ length: jobs }, () => []);
    for (const test of sorted) {
      const lane = lanes.reduce((least, l) => (l.ms < least.ms ? l : least));
      lane.ms += test.ms;
      lists[lane.job]!.push(test);
    }
    return { lists: lists.filter((list) => list.length > 0), ms: Math.max(...lanes.map((lane) => lane.ms)) };
  };
  const all = Array.from({ length: MOST }, (_, i) => over(i + 1));
  const best = Math.min(...all.map((split) => split.ms));
  const split = all.find((each) => each.ms <= Math.max(LONG_MS, best * 1.1))!;
  return split.lists.map((list, i) => ({ part: i + 1, engine: list.some((test) => test.engine), names: list.map((test) => test.name).join(" ") }));
}

/**
 * `tests` as main has them: a test file always in the job of the same number. The merge train finds the merge that turned
 * a check on main red by that check's name on the commits before (engine/src/train/verify.ts), so a test that went
 * red in one job and then, a merge later, in another would have the later merge reverted.
 */
export function fixed(tests: { name: string; ms: number; engine: boolean }[]): Part[] {
  const place = ({ name }: { name: string }) => Number(BigInt(Bun.hash(name)) % BigInt(MOST)) + 1;
  const ordered = tests.toSorted((a, b) => b.ms - a.ms || (a.name < b.name ? -1 : 1));
  return Array.from({ length: MOST }, (_, i) => ordered.filter((test) => place(test) === i + 1))
    .map((list, i) => ({ part: i + 1, engine: list.some((test) => test.engine), names: list.map((test) => test.name).join(" ") }))
    .filter((part) => part.names !== "");
}

/** The tests of `tree` no result of `store` holds for. */
export const toRun = (tests: Test[], store: Store, setting: string, tree: Tree): Test[] => tests.filter((test) => !store.holds(test.name, setting, tree));

/** Of the jobs `wanted`, those that run: no result of `store` holds for them, each with its key. A pull request starts one of
 * main's `own` by its changes alone. `base`: the tree it changes, and what the sources name in that one. */
export function toStart(wanted: string[], store: Store, setting: string, tree: Tree, main: boolean, outside: Outside, base?: { tree: Tree; outside: Outside }): Record<string, string> {
  const start: Record<string, string> = {};
  for (const id of wanted) {
    const job = JOBS[id];
    if (!job) throw new Error(`no such job: ${id}`);
    const at = key(id, job, setting, tree, main, outside);
    // Each tree by its own list: what only the base has, or only its sources name, is on none of this one's.
    const same = () => {
      try {
        return base?.tree.hash(inputs(job, base.outside)) === tree.hash(inputs(job, outside));
      } catch {
        // A source of the base's that this checkout doesn't have.
        return false;
      }
    };
    if (!(job.own && !main ? same() : store.passed(at))) start[id] = at;
  }
  return start;
}

type Repo = { id: number } | null;
type Event = { pull_request?: { number: number; title: string; head: { ref: string; repo: Repo }; base: { repo: Repo } }; commits?: { message: string }[] };

/** The pull requests whose runs may have tested what this event brings. */
export function from(event: Event): number[] {
  const pull = event.pull_request;
  // The subject alone: a commit's text may name any pull request.
  if (!pull) return numbers((event.commits ?? []).map((commit) => commit.message.split("\n")[0]).join("\n"));
  return [...new Set([pull.number, ...(pull.head.ref.endsWith("train/batch") ? numbers(pull.title) : [])])];
}

/** Whether a fork's code asks. The cache a pull request reads is one its own earlier code could write, so there every test runs. */
export const forks = ({ pull_request: pull }: Event): boolean => pull !== undefined && pull.head.repo?.id !== pull.base.repo?.id;

/** How many requests of GitHub's hour must be left to read main's runs too: they never take those a run's own results need. */
const SPARE = 300;

/** Everything the runs of `pulls` left (`jobs`: how their whole jobs ended alone); one that can't be read is as one that left nothing. Then what
 * main's runs that still go have, but run `run`'s. */
export async function adopted(api: Api, pulls: number[], run: number, jobs: boolean): Promise<Store> {
  const store = Store.empty();
  const none = (of: string) => (error: unknown) => void console.log(`${of}: ${error instanceof Error ? error.message : error}`);
  const last = { spare: null as string | null };
  const asked: Api = async (path) => {
    const answer = await api(path);
    last.spare = answer.headers.get("x-ratelimit-remaining");
    return answer;
  };
  const found = await Promise.all(pulls.slice(0, 20).map((number) => adopt(asked, number, jobs).catch(none(`#${number}`))));
  for (const one of found) if (one) store.merge(one.store);
  try {
    if (last.spare !== null && Number(last.spare) < SPARE) throw new Error(`not read with ${last.spare} requests left this hour`);
    store.merge(await underway(api, run, jobs));
  } catch (error) {
    none("main's runs that still go")(error);
  }
  return store;
}

if (import.meta.main) {
  const [kept, out, only] = process.argv.slice(2);
  if (!kept || !out) throw new Error("bun fleetd/scripts/reuse/plan.ts <store.gz> <out> [jobs]");
  const env = process.env;
  const repo = join(import.meta.dir, "../../..");
  const main = env.GITHUB_REF === "refs/heads/main";
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8")) as Event;
  const off = env.TEST_REUSE === "off" ? "TEST_REUSE=off" : forks(event) ? "a fork's" : undefined;
  const [tree, theirs] = await Promise.all([Tree.read(repo), off ? Store.empty() : adopted(github(env), from(event), Number(env.GITHUB_RUN_ID), only === "jobs")]);
  const store = Store.from(existsSync(kept) ? readFileSync(kept) : undefined).merge(theirs).settle();
  theirs.settle();
  const tests = only === "jobs" ? [] : testsOf(tree);
  const run = off ? tests : toRun(tests, store, where(repo, JOB), tree);
  const wanted = (env.JOBS ?? "").split(/\s+/).filter(Boolean);
  const here = word(computer());
  const before = event.pull_request && (await Tree.read(repo, "HEAD^1").catch(() => undefined));
  const named = (tree: Tree) => ({ tree, outside: (...of: Parameters<Outside>) => outside(repo, tree, ...of) });
  const start = toStart(wanted, off ? Store.empty() : store, here, tree, main, named(tree).outside, before && named(before));
  theirs.ask(start);
  writeFileSync(out, theirs.bytes());
  const jobs = (main ? fixed : parts)(run.map((test) => ({ name: test.name, ms: store.ms(test.name) ?? UNKNOWN_MS, engine: test.suite.dir === "engine" })));
  appendFileSync(env.GITHUB_OUTPUT!, `tests=${JSON.stringify(jobs)}\njobs=${JSON.stringify(Object.keys(start))}\ncomputer=${here}\n`);
  console.log(`${run.length} of ${tests.length} test files run, in ${jobs.length} jobs${off ? ` (${off})` : ""}; ${theirs.size} results of other runs taken over`);
  if (wanted.length > 0) console.log(`Jobs to run: ${Object.keys(start).join(" ") || "none"}; passed on the same files: ${wanted.filter((id) => !(id in start)).join(" ") || "none"}`);
}

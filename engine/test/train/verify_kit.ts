// "Merge, then verify" on two instances against a stand-in GitHub (src/train/lanes.ts, src/train/verify.ts): reviewed
// PRs go into CI side by side and each merges on its own green CI, with no batch, at most `ciAtOnce` at once; a merge
// refused as behind its base goes again, never a failed try; a check red on the base after a merge and again after its
// re-run is bisected, its culprit's PR reverted through GitHub and the revert put first in line, the writer told and
// the lead told once; a flake that passes its re-run reverts nothing. Timing is asserted as a ratio on the test's clock.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Change } from "fleetd/contracts";
import type { CheckRun } from "fleetd/hub/train/checks";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { GithubError } from "../../src/github/index.ts";
import type { Instance } from "../../src/instance.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { MERGE_MODE, type Pull, type RepoFile, REVIEW_TASKS, type TrainGithub, WHO_MERGES } from "../../src/train/host.ts";
import { afterMergeGithub } from "../../src/train/github.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { settingsOf } from "../../src/train/settings.ts";
import type { AfterDeps, AfterGithub } from "../../src/train/watched.ts";
import type { VerifyGithub } from "../../src/train/verify.ts";
import { AREAS, database, instance, type TestDb, stopCluster } from "../harness.ts";
import { simulated, drain, ownTests, waiting, seedTrainTeam, putPull } from "./standin.ts";
import { logs } from "./log_standin.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
export const MINUTE = 60_000;
export const REPO = "acme/web";
export const sha = (c: string, n: number) => `${c}${String(n).padStart(39, "0")}`;
const diffOf = (n: number) => `diff --git a/f${n}.ts b/f${n}.ts\nindex 1..2 100644\n--- a/f${n}.ts\n+++ b/f${n}.ts\n@@ -1 +1 @@\n-old\n+new ${n}\n`;
export const BASE = sha("0", 0);

/** GitHub as the stand-in holds it, per team. */
type Hub = {
  pulls: Map<number, Pull>;
  /** The PR each head belongs to, and each PR's checks (on whichever head it has). */
  heads: Map<string, number>;
  ci: Map<number, CheckRun[]>;
  /** The checks on each commit of the base, and the base's commits, newest first. */
  base: Map<string, CheckRun[]>;
  history: string[];
  merges: number[];
  /** GitHub's words refusing the merge of each PR, as many times as listed. */
  refuse: Map<number, string[]>;
  /** The jobs and workflow runs re-run, and each job's log by its id. */
  reruns: number[];
  logs: Map<number, string>;
  /** The event of each workflow run no push started. */
  events?: [number, string][];
  /** The jobs whose log can't be read. */
  unread?: (job: number) => boolean;
  /** The jobs GitHub cut off at their time limit: each reads cancelled, as one somebody stopped does. */
  timedOut: Set<number>;
  /** Every run `cutOff` and the like showed, each attempt of its job too, by its id. */
  attempts: Map<number, CheckRun>;
  /** How often GitHub still fails to re-run a job or say why it was cancelled. */
  down: { rerun: number; why: number };
  /** The workflow file every workflow run ran (`.github/workflows/ci.yml`); absent, none to read. */
  workflow?: string;
  reverts: string[];
  /** The comment each PR the train closed got as it closed. */
  closed: Map<number, string[]>;
  /** Optional hook invoked right after `close` marks a PR closed on the stand-in GitHub, before `close` returns. */
  onClose?: (n: number) => Promise<void>;
  file?: RepoFile;
  batches: number;
  /** The base moved under each PR's head (a person's merge): GitHub, with no up-to-date rule, still merges it. */
  moved: boolean;
};
const hubs = new Map<string, Hub>();
export const hubOf = (t: string) =>
  hubs.get(t) ?? (hubs.set(t, { pulls: new Map(), heads: new Map(), ci: new Map(), base: new Map(), history: [BASE], merges: [], refuse: new Map(), reruns: [], logs: new Map(), timedOut: new Set(), attempts: new Map(), down: { rerun: 0, why: 0 }, reverts: [], closed: new Map(), batches: 0, moved: false }), hubs.get(t)!);

const github: TrainGithub = {
  ...waiting,
  pull: async (_s, t, _repo, n) => structuredClone(hubOf(t).pulls.get(n)!),
  diff: async (_s, t, _repo, _base, head) => diffOf(hubOf(t).heads.get(head) ?? 0),
  checks: async (_s, t, _repo, head) => ({ runs: hubOf(t).ci.get(hubOf(t).heads.get(head) ?? -1) ?? hubOf(t).base.get(head) ?? [], statuses: [] }),
  // A PR behind its base is rebased onto it: a new head, the same patch.
  rebase: async (_s, t, _repo, pull) => {
    if (pull.mergeable_state !== "behind") return { kind: "current" };
    const h = hubOf(t);
    const moved = sha(pull.head.sha.startsWith("a") ? "f" : "a", pull.number);
    h.heads.set(moved, pull.number);
    h.pulls.set(pull.number, { ...pull, mergeable_state: "clean", head: { ...pull.head, sha: moved } });
    return { kind: "rebased", sha: moved };
  },
  contains: async (_s, t) => !hubOf(t).moved,
  // The base's head is its newest commit.
  branchSha: async (_s, t) => hubOf(t).history[0]!,
  close: async (_s, t, _repo, n, comment) => {
    const h = hubOf(t);
    h.closed.set(n, [...(h.closed.get(n) ?? []), comment]);
    h.pulls.set(n, { ...h.pulls.get(n)!, state: "closed" });
    await h.onClose?.(n);
  },
  required: async () => ({ names: ["unit"], complete: true }),
  file: async (_s, t, _repo, path) => {
    const workflow = hubOf(t).workflow;
    if (path === CI_FILE) return workflow === undefined ? undefined : { text: workflow };
    return path === ".fleetd/train.json" ? hubOf(t).file : undefined;
  },
  recentCommits: async (_s, t, _repo, ref, count) => {
    const h = hubOf(t).history;
    const at = h.indexOf(ref);
    return at < 0 ? [] : h.slice(at, at + count);
  },
  status: async () => {},
  merge: async (_s, t, _repo, n) => {
    const h = hubOf(t);
    const said = h.refuse.get(n)?.shift();
    if (said !== undefined) {
      // Behind its base: GitHub says so, and the PR shows behind until it is rebased.
      h.pulls.set(n, { ...h.pulls.get(n)!, mergeable_state: "behind" });
      throw new GithubError(said, 405);
    }
    h.merges.push(n);
    h.history.unshift(sha("c", n));
    h.pulls.set(n, { ...h.pulls.get(n)!, state: "closed", merged: true, merge_commit_sha: sha("c", n) });
    return sha("c", n);
  },
  rerunJob: async (_s, t, _repo, id) => void hubOf(t).reruns.push(id),
  createBranch: async (_s, t) => {
    hubOf(t).batches++;
    throw new Error("merging, then verifying forms no batch");
  },
};
/** The jobs' logs, read as from GitHub: through its redirect to another host. That host refuses those of `unread`. */
const startLogs = () => logs({ now: () => clock.now() }, (t, job) => (hubOf(t).unread?.(job) ? { host: () => new Response("no", { status: 403 }) } : (hubOf(t).logs.get(job) ?? "")));
let logsAt: ReturnType<typeof logs>;
const afterGithub: AfterGithub = {
  defaultBranch: async () => "main",
  checkRuns: async (_s, t, _repo, ref) => hubOf(t).base.get(ref) ?? [],
  shaRunEvents: async (_s, t) => hubOf(t).events ?? [],
  rerunJob: async (_s, t, _repo, job) => {
    if (hubOf(t).down.rerun-- > 0) throw new GithubError("This workflow run is in progress", 403);
    hubOf(t).reruns.push(job);
  },
  hitTimeLimit: async (_s, t, _repo, job) => {
    if (hubOf(t).down.why-- > 0) throw new GithubError("Bad Gateway", 502);
    return hubOf(t).timedOut.has(job);
  },
  checkAttempts: async (_s, t, _repo, _sha, name) => [...hubOf(t).attempts.values()].filter((r) => r.name === name),
  rerunFailedJobs: async (_s, t, _repo, run) => void hubOf(t).reruns.push(run),
  jobLog: afterMergeGithub((...args) => logsAt.open(...args)).jobLog,
  scheduledRuns: async () => [],
  runJobs: async () => [],
  commitsSince: async () => ({ commits: [], total: 0 }),
  mergedPulls: async () => [],
  mergedBy: async () => undefined,
};
const verifyGithub: VerifyGithub = {
  workflowRun: async (_s, t, _repo, run) => {
    if (hubOf(t).workflow === undefined) throw new GithubError(`GitHub refused (404): run ${run} not found`, 404);
    return { path: CI_FILE, head_sha: hubOf(t).history[0]! };
  },
  mergedPullsOf: async (_s, t, _repo, at) => [...hubOf(t).pulls.values()].filter((p) => p.merge_commit_sha === at).map((p) => p.number),
  // GitHub's revert of #n: a PR of its own, 500 + n.
  revertPull: async (_s, t, _repo, n, body) => {
    const h = hubOf(t);
    h.reverts.push(`#${n}: ${body}`);
    const number = 500 + n;
    h.heads.set(sha("r", n), number);
    h.pulls.set(number, { number, state: "open", merged: false, draft: false, title: `Revert "PR ${n}"`, node_id: `PR_${number}`, mergeable_state: "clean", head: { ref: `revert-${n}`, sha: sha("r", n), repo: { full_name: REPO } }, base: { ref: "main", repo: { default_branch: "main" } } });
    return { number, url: `https://github.com/${REPO}/pull/${number}` };
  },
};
const after: AfterDeps = { github: afterGithub, verify: verifyGithub, settings: (service, team, repo, base) => settingsOf(github, service, team, repo, base) };
export const messages: { taskId: string; text: string }[] = [];
const deps: TrainDeps = {
  host: { ...simulated, whoMerges: WHO_MERGES, mergeMode: MERGE_MODE },
  github,
  reviewers: { ...REVIEW_TASKS, message: async (_s, _t, _r, taskId, text) => void messages.push({ taskId, text }) },
};
const calls = leadCalls(deps);

export let db: TestDb;
export let one: Instance;
export let two: Instance;
export const at: Record<string, { projectRef: { machineId: string; projectId: string }; workstreamId: string; author: string }> = {};

export function setup() {
  beforeAll(async () => {
    hubs.clear();
    messages.length = 0;
    logsAt = startLogs();
    db = await database();
    const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps, after) : area));
    one = await instance(db, "one", { clock, areas });
    two = await instance(db, "two", { clock, areas });
    for (const i of [one, two]) logsAt.reach(i.service);
  });
  afterAll(async () => {
    logsAt.stop();
    await stopCluster(db, one, two);
  });
}

export const { clock, ownTest } = ownTests(NOW, () => db, newTeam);
let teams = 0;
/** A team whose bot fleetd merges, merging, then verifying; its order, its writer and its lead. */
async function newTeam(name: string): Promise<string> {
  const { teamId, ...rest } = await seedTrainTeam(db, one, clock, `${name}${++teams}`, { brief: { goal: "Ship it", why: "It is done.", pointers: [], constraints: [], doneWhen: ["It ships"] }, merges: "fleetd", mergeMode: "verify_after", lead: true });
  at[teamId] = rest;
  hubOf(teamId).base.set(BASE, [job(1, 1, "unit", "success")]);
  return teamId;
}

/** A check run of Actions job `id` in workflow run `run`; `conclusion` null while it runs. */
export const job = (id: number, run: number, name: string, conclusion: string | null): CheckRun => ({
  id,
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  html_url: `https://github.com/${REPO}/actions/runs/${run}/job/${id}`,
});
const iso = (ms: number) => new Date(ms).toISOString();
export const pr = (t: string, n: number) => putPull(hubOf(t), n, { repo: REPO });
/** Every train job of the team made due now and run on both instances, a few rounds over. */
export const settle = async (t: string, rounds = 3) => {
  for (let i = 0; i < rounds; i++) {
    await db.admin`update jobs set due_at = now(), leased_until = null where kind like 'train.%' and team_id = ${t}`;
    await drain([one, two]);
  }
};
export const change = async (t: string, id: string) => (await db.admin<{ data: Change }[]>`select data from changes where team_id = ${t} and n = ${Number(id.slice(1))}`)[0]!.data;
/** The PR enqueued through one instance, its reviewer's clean verdict recorded through the other. */
export async function reviewed(t: string, n: number, workstreamId?: string): Promise<string> {
  const x = await enqueue(deps, one.service, t, at[t]!.projectRef, workstreamId ? { prUrl: `https://github.com/${REPO}/pull/${n}`, workstreamId } : { prUrl: `https://github.com/${REPO}/pull/${n}`, taskId: at[t]!.author });
  await settle(t, 2);
  const [r] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${t} and change_id = ${x.changeId} order by task_id desc`;
  const caller: LeadCaller = { projectRef: at[t]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: r!.task_id } };
  await calls.review_verdict!(two.service, t, caller, { findings: [], summary: "Checked the diff and relevant regression tests. No issues." });
  return x.changeId;
}
/** What the project's lead was woken with: its triggers still pending, and the wakes queued for its machine. */
export const leadLines = async (t: string) => [
  ...(await db.admin<{ text: string }[]>`select trigger ->> 'text' as text from lead_triggers where team_id = ${t}`).map((r) => r.text ?? ""),
  ...(await db.admin<{ text: string }[]>`select message::text as text from queued_writes where team_id = ${t} and thread_id = 'th-lead'`).map((r) => r.text),
];
export const fixOrders = async (t: string) => db.admin`select n, data from workstreams where team_id = ${t} and data -> 'source' ->> 'channel' = 'train'`;

/** PRs `ns` merged one after the other on green CI, each its own commit `c…n` on the base. */
export async function mergedInTurn(t: string, ns: number[]): Promise<string[]> {
  const ids: string[] = [];
  for (const n of ns) {
    pr(t, n);
    ids.push(await reviewed(t, n));
    hubOf(t).ci.set(n, [job(n * 10, n, "unit", "success")]);
    await settle(t);
    await settle(t);
  }
  expect(hubOf(t).merges.slice(-ns.length)).toEqual(ns);
  return ids;
}

/** PRs 1 and 2 merged. `show`, the checks since on the second: `packaged`, of CI (run 12), and `edge`, another workflow's (run 13) that only repeats what CI ended as. */
export async function packagedAndEdge(t: string, time: { ms: number }) {
  await mergedInTurn(t, [1, 2]);
  const h = hubOf(t);
  h.base.set(sha("c", 1), [job(101, 11, "unit", "success"), job(102, 11, "packaged", "success"), job(103, 10, "edge", "success")]);
  const last = iso(time.ms);
  const show = async (packaged: CheckRun, edge: CheckRun) => {
    for (const r of [packaged, edge]) h.attempts.set(r.id, r);
    h.base.set(sha("c", 2), [{ ...job(110, 12, "unit", "success"), completed_at: last }, packaged, edge]);
    time.ms += 2 * MINUTE;
    await settle(t);
    await settle(t);
  };
  return { h, show };
}
/** `run`, taking the minute up to `ms`. */
export const ranTo = (ms: number, run: CheckRun): CheckRun => ({ ...run, started_at: iso(ms - MINUTE), completed_at: iso(ms) });

type End = "cut" | "stopped" | "failure" | "success";
type Case = { ends: End[]; newer?: true; own?: number; down?: Partial<Hub["down"]>; did: [number, string[], string[]] };

/**
 * What the train does on the second merge when `packaged` ends as `ends` says, one run after another, the first 17
 * minutes before its CI's last job; `edge` repeats what that run was, or fails on its own, again `own` minutes after
 * the first cut-off. `newer`: a third PR merges green meanwhile. `down`: GitHub fails that often at first. Answers how
 * often the job ran again, the PRs reverted and the checks given a fix order.
 */
async function decided(t: string, time: { ms: number }, { ends, newer, own, down }: Case): Promise<Case["did"]> {
  const { h, show } = await packagedAndEdge(t, time);
  Object.assign(h.down, down);
  const packaged: CheckRun[] = [];
  const edge: CheckRun[] = [];
  const cutAt = time.ms - 17 * MINUTE;
  const ran = (name: "packaged" | "edge") => {
    if (name === "packaged") {
      const end = ends[packaged.length]!;
      const id = 111 + packaged.length;
      if (end === "cut") h.timedOut.add(id);
      packaged.push(ranTo(packaged.length === 0 ? cutAt : time.ms, job(id, 12, "packaged", end === "cut" || end === "stopped" ? "cancelled" : end)));
      return;
    }
    const again = edge.length > 0;
    const red = own !== undefined || packaged.at(-1)!.conclusion !== "success";
    const at = own === undefined ? time.ms + (again ? MINUTE : 0) : again ? cutAt + own * MINUTE : cutAt - 13 * MINUTE;
    edge.push(ranTo(at, job(120 + edge.length, 13, "edge", red ? "failure" : "success")));
  };
  ran("packaged");
  ran("edge");
  let seen = 0;
  for (let i = 0; i < 12; i++) {
    await show(packaged.at(-1)!, edge.at(-1)!);
    if (newer && i === 0) {
      h.base.set(sha("c", 3), [job(131, 14, "unit", "success"), job(132, 14, "packaged", "success"), job(133, 15, "edge", "success")]);
      await mergedInTurn(t, [3]);
    }
    time.ms += 5 * MINUTE;
    const asked = h.reruns.slice(seen);
    seen = h.reruns.length;
    if (asked.some((id) => id < 120)) ran("packaged");
    if (asked.some((id) => id >= 120)) ran("edge");
  }
  const orders = (await fixOrders(t)).map((o: unknown) => /`(packaged|edge)`/.exec(JSON.stringify(o))![1]!);
  return [packaged.length - 1, h.reverts.map((r) => r.split(":")[0]!), orders.sort()];
}

export const BOTH = ["edge", "packaged"];

// The whole decision, as the hub's table has it: the merge is blamed only for a failure of the job's own that repeats,
// or for a check's own; whatever else stays red gets a fix order. A job somebody stopped is never run again.
export function decisions(cases: Case[]) {
  for (const c of cases) {
    const beside = [c.newer && "a newer merge green", c.own !== undefined && `the other check red on its own, again ${c.own} minutes after`, c.down && `GitHub failing ${Object.entries(c.down).map(([what, times]) => `${what} ${times} times`)}`].filter(Boolean);
    ownTest(`a job on main and a check beside it: ${[c.ends.join(", "), ...beside].join("; ")}`, async ({ a, time }) => {
      expect(await decided(a, time, c)).toEqual(c.did);
    });
  }
}

type Ends = string[];
export const TEST = "(fail) guard > counts the commits [5028.00ms]";
export const OTHER = "(fail) breaker > follows [12.00ms]";
/** What `edge` prints as it reports CI's red run: with its link in the error, in plain output before it, or nowhere. */
export const EXIT = "##[error]Process completed with exit code 1.";
export const PLAIN = `CI ended failure on 0123456789ab (https://github.com/${REPO}/actions/runs/12)\n${EXIT}`;
export const LINKED = `##[error]${PLAIN}`;

// A re-run of `edge / ci` once read the failure of a job that had not run again, and a sound merge got a revert
// (the hub's rows, in its train_verify_flow.test.ts): a check whose error links another workflow run is run again only
// once that one passed, and never blames a merge itself. On the second merge, CI (run 12) has `tests`, red at minute 6;
// `edge` (run 13), first in GitHub's list, reports CI's result, red at 16, beside `cli`; `engine`, cut off, is CI's: running
// it again alone carries `tests` over into the new attempt: a new id, its old times, not run. `compile` has a workflow of its
// own; `nightly`, a scheduled run whose other job goes on. How each job's runs end: `ok`, `cut` or red with this in its log.
export function linkedChecks(cases: { what: string; tests?: Ends; edge?: Ends; says?: string; unread?: number; of?: number; held?: true; cli?: Ends; compile?: Ends; engine?: Ends; nightly?: true; before?: string; refused?: true; did: [string[], string[]]; asked: string[] }[]) {
  for (const { what, tests = [TEST, "ok"], edge = [], says = LINKED, unread, of = 500, held, cli, compile, engine, nightly, before, refused, did, asked } of cases) {
    ownTest(`a check that reports another workflow's run, whose red job ${what}`, async ({ a, time }) => {
      await mergedInTurn(a, [1, 2]);
      const h = hubOf(a);
      const names = ["tests", "engine", "edge", "cli", "compile"];
      const green = names.map((name, i) => job(20 + i, 10, name, "success"));
      if (before) h.base.set(BASE, green);
      h.base.set(sha("c", 1), before ? [job(90, 11, "tests", "cancelled")] : green);
      if (refused) h.down.rerun = Infinity;
      if (nightly) h.events = [[15, "schedule"]];
      let asks = 0;
      if (unread) h.unread = (id) => String(id).startsWith(String(of)) && ++asks <= unread;
      const start = time.ms - 16 * MINUTE;
      const jobs: { name: string; run: number; ends: Ends; shown: CheckRun[]; n: number }[] = [];
      const show = (j: (typeof jobs)[number], id: number, endMs: number) => {
        const reads = j.name === "edge" && j.n >= j.ends.length;
        const red = jobs.some((x) => x.run === 12 && x.shown.at(-1)?.conclusion !== "success");
        const end = reads ? (red ? says : "ok") : j.ends[Math.min(j.n++, j.ends.length - 1)]!;
        if (end === "cut") h.timedOut.add(id);
        const conclusion = end === "ok" ? "success" : end === "cut" ? "cancelled" : "failure";
        if (conclusion === "failure") h.logs.set(id, end);
        j.shown.push(ranTo(endMs, job(id, j.run, j.name, conclusion)));
        h.attempts.set(id, j.shown.at(-1)!);
      };
      const again = (j: (typeof jobs)[number]) => show(j, j.shown.at(-1)!.id + 1, time.ms);
      for (const [name, run, id, minute, ends] of [["engine", 12, 1000, 15, engine], ["tests", 12, 2000, 6, tests], ["compile", 14, 3000, 9, compile], ["cli", 13, 4000, 3, cli], ["edge", 13, 5000, 16, edge]] as [string, number, number, number, Ends?][]) {
        if (!ends) continue;
        jobs.push({ name, run, ends, shown: [], n: 0 });
        show(jobs.at(-1)!, id, start + minute * MINUTE);
      }
      const order: string[] = [];
      let read = 0;
      for (let i = 0; i < 14; i++) {
        const extra = nightly ? [ranTo(start + MINUTE, job(6000, 15, "fast", "failure")), job(6001, 15, "slow", null)] : [];
        h.base.set(sha("c", 2), [...extra, ...[...jobs].reverse().map((j) => j.shown.at(-1)!)]);
        time.ms += 5 * MINUTE;
        await settle(a);
        for (const id of h.reruns.slice(read)) {
          const of = jobs.find((j) => j.shown.some((r) => r.id === id));
          order.push(of?.name ?? String(id));
          if (id === 90) h.base.set(sha("c", 1), [job(91, 11, "tests", before!)]);
          else if (of) {
            again(of);
            for (const j of jobs.filter((x) => x !== of && x.run === of.run)) {
              const was = j.shown.at(-1)!;
              j.shown.push({ ...was, id: was.id + 1 });
              h.logs.set(was.id + 1, h.logs.get(was.id) ?? "");
              h.attempts.set(was.id + 1, j.shown.at(-1)!);
            }
          } else for (const j of jobs.filter((x) => x.run === id && x.shown.at(-1)!.conclusion !== "success")) again(j);
        }
        read = h.reruns.length;
      }
      const orders = (await fixOrders(a)).map((o: unknown) => /`(tests|engine|edge|cli|compile)`/.exec(JSON.stringify(o))![1]!);
      expect([h.reverts.map((r) => r.split(":")[0]!), orders]).toEqual(did);
      expect(order).toEqual(asked);
      if (!held) return;
      // The watch's six hours end the wait.
      const watched = () => db.admin`select 1 from train_watches where team_id = ${a} and sha = ${sha("c", 2)}`;
      expect(await watched()).toHaveLength(1);
      time.ms += 6 * 60 * MINUTE;
      await settle(a);
      expect([(await watched()).length, h.reverts.length, (await fixOrders(a)).length]).toEqual([0, 0, 0]);
    });
  }
}

const CI_FILE = ".github/workflows/ci.yml";

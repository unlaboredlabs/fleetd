// The watch after a merge on two instances against a stand-in GitHub: a PR the train merges has its commit's checks
// watched on the base; a check that fails there is re-run once, and failing again opens the hub's fix order once,
// which wakes the project's lead; the status note says so until the base is green again. A manual or scheduled run is
// left alone, a re-run that passes opens nothing, a later failure of the same check is the open order's, and a
// scheduled run that failed before the train first read the repo is history. Another team's base is its own. The
// adapter's calls are held to GitHub's API on a local stand-in.
import { afterAll, beforeAll, expect } from "bun:test";
import type { Change } from "fleetd/contracts";
import type { CheckRun } from "fleetd/hub/train/checks";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { WorkflowRun } from "fleetd/hub/train/host_types";
import type { Instance } from "../../src/instance.ts";
import { FLUSH_JOB } from "../../src/leads/lead_wakes.ts";
import { ports, QUEUE_TURNS } from "../../src/leads/ports.ts";
import { sender, WriteError } from "../../src/tasks/queue/queue.ts";
import { tasks } from "../../src/tasks/tasks.ts";
import { trainArea } from "../../src/train/area.ts";
import { enqueue, type TrainDeps } from "../../src/train/changes.ts";
import { GithubUnavailable, HOST, type Pull, REVIEW_TASKS, type TrainGithub } from "../../src/train/host.ts";
import { leadCalls } from "../../src/train/lead_calls.ts";
import { fixOrder, fixOrderAt, type MainCi, mainCi, mainCiNote, mainCiNotes, putFixOrder, record, rerunning } from "../../src/train/main_ci.ts";
import { settledRed } from "../../src/train/main_red.ts";
import * as records from "../../src/train/records.ts";
import { fixesRed, ON_ITS_WAY, RED_FIX_WAIT, redKey } from "../../src/train/red_fix.ts";
import type { AfterDeps, AfterGithub } from "../../src/train/watched.ts";
import { settingsOf } from "../../src/train/settings.ts";
import { ensureWatch, watchMerged } from "../../src/train/watched.ts";
import { AREAS, database, instance, project, type TestDb, team, whole } from "../harness.ts";
import { simulated, planned, drain, waiting, ownTests } from "./standin.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const MINUTE = 60_000;
const REPO = "acme/web";
const sha = (c: string, n: number) => `${c}${String(n).padStart(39, "0")}`;
const diffOf = (n: number) => `diff --git a/f${n}.ts b/f${n}.ts\nindex 1..2 100644\n--- a/f${n}.ts\n+++ b/f${n}.ts\n@@ -1 +1 @@\n-old\n+new ${n}\n`;

/** GitHub as the stand-in holds it, per team: the PRs, the checks on each ref, the runs' events, what was re-run. */
type Hub = {
  pulls: Map<number, Pull>;
  runs: Map<string, CheckRun[]>;
  events: [number, string][];
  reruns: number[];
  messages: [string, string][];
  refuseRerun: boolean;
  scheduled: WorkflowRun[];
  jobs: Map<number, { name: string; conclusion: string }[]>;
  down: boolean;
  protectionUnread?: boolean;
  refuseWake?: boolean;
  queue?: boolean;
  messagesToLead?: string[];
  onCheckRuns?: (ref: string) => Promise<void> | void;
};
const hubs = new Map<string, Hub>();
const hubOf = (t: string) => hubs.get(t) ?? (hubs.set(t, { pulls: new Map(), runs: new Map(), events: [], reruns: [], messages: [], refuseRerun: false, scheduled: [], jobs: new Map(), down: false }), hubs.get(t)!);
const github: TrainGithub = {
  // The batch, re-run and label calls this file asks nothing of.
  ...waiting,
  pull: async (_s, t, _repo, n) => structuredClone(hubOf(t).pulls.get(n)!),
  openPulls: async (_s, team) => [...hubOf(team).pulls.values()].filter((pull) => pull.state === "open"),
  pullsFrom: async (_s, t, _repo, branch) => (unavailable(t), [...hubOf(t).pulls.values()].filter((p) => p.head.ref === branch).sort((x, y) => y.number - x.number).map((p) => structuredClone(p))),
  diff: async (_s, _t, _repo, _base, head) => diffOf(Number(head.slice(1))),
  checks: async (_s, t, _repo, head) => ({ runs: hubOf(t).runs.get(head) ?? [], statuses: [] }),
  rebase: async () => ({ kind: "current" }),
  comment: async () => 1,
  required: async (_s, t) => ({ names: ["unit"], complete: !hubOf(t).protectionUnread }),
  rules: async () => ({ approval: false, dismissStale: false, method: "squash" }),
  reviewDecision: async () => undefined,
  branchSha: async () => "b".repeat(40),
  range: async () => undefined,
  commitDiff: async () => "",
  people: async (_s, _t, _repo, numbers) => ({ repository: Object.fromEntries(numbers.map((n) => [`p${n}`, { reviews: { nodes: [] }, reviewThreads: { nodes: [] } }])) }),
  reach: async () => {},
  // The repo's `.fleetd/train.json` adds `ios` to the checks the train waits for.
  file: async (_s, _t, _repo, path) => (path === ".fleetd/train.json" ? { text: JSON.stringify({ fastChecks: ["ios"] }) } : undefined),
  addedFiles: async () => [],
  pullFiles: async () => [],
  fileNames: async () => [],
  status: async () => {},
  merge: async (_s, t, _repo, n) => {
    const h = hubOf(t);
    h.pulls.set(n, { ...h.pulls.get(n)!, state: "closed", merged: true });
    return sha("c", n);
  },
};
const unavailable = (t: string) => {
  if (hubOf(t).down) throw new GithubUnavailable("GitHub can't be reached");
};
const afterGithub: AfterGithub = {
  defaultBranch: async (_s, t) => (unavailable(t), "main"),
  checkRuns: async (_s, t, _repo, ref) => {
    unavailable(t);
    const h = hubOf(t);
    const out = h.runs.get(ref) ?? [];
    await h.onCheckRuns?.(ref);
    return out;
  },
  shaRunEvents: async (_s, team, _repo, _sha, branch) => branch && branch !== "main" ? [] : hubOf(team).events,
  rerunJob: async (_s, t, _repo, job) => {
    if (hubOf(t).refuseRerun) throw new Error("GitHub refused (403): Resource not accessible by integration");
    hubOf(t).reruns.push(job);
  },
  rerunFailedJobs: async (_s, t, _repo, run) => {
    if (hubOf(t).refuseRerun) throw new Error("GitHub refused (403): Resource not accessible by integration");
    hubOf(t).reruns.push(run);
  },
  jobLog: async () => "",
  scheduledRuns: async (_s, t) => (unavailable(t), hubOf(t).scheduled),
  runJobs: async (_s, t, _repo, run) => hubOf(t).jobs.get(run) ?? [],
  commitsSince: async () => ({ commits: [[sha("d", 1).slice(0, 12), "Change the parser"]], total: 1 }),
  // No PR merged outside the train here: test/train/outside.test.ts has those.
  mergedPulls: async () => [],
  mergedBy: async () => undefined,
};
const after: AfterDeps = { github: afterGithub, settings: (service, team, repo, base) => settingsOf(github, service, team, repo, base) };
const deps: TrainDeps = {
  host: simulated,
  github,
  reviewers: {
    ...REVIEW_TASKS,
    message: async (_s, t, _r, taskId, text) => {
      hubOf(t).messages.push([taskId, text]);
    },
  },
};
const calls = leadCalls(deps);

let db: TestDb;
let one: Instance;
let two: Instance;
const at: Record<string, { projectRef: { machineId: string; projectId: string }; workstreamId: string; author: string }> = {};

beforeAll(async () => {
  db = await database();
  const areas = AREAS.map((area) => (area.name === "train" ? trainArea(deps, after) : area));
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
  for (const host of [one, two]) {
    sender(host.service).send = async (_service, team, _thread, message) => {
      const hub = hubOf(team);
      if (hub.refuseWake) throw new WriteError("NodeRequestFailed", "not accepted");
      (hub.messagesToLead ??= []).push(message);
      return { runId: "accepted" };
    };
    ports(host.service).machines = { ...ports(host.service).machines, linked: async () => true };
    ports(host.service).turns = {
      usageHold: async () => undefined,
      send: async (run, thread, message, request) => {
        const hub = hubOf(run.team);
        if (hub.queue) return QUEUE_TURNS.send(run, thread, message, request);
        if (hub.refuseWake) throw new Error("lead unavailable");
        expect(thread).toEqual({ machineId: "m1", threadId: "th-lead" });
        (hub.messagesToLead ??= []).push(message);
        return { queued: true };
      },
    };
  }
});
afterAll(async () => {
  await Promise.all([one.stop(), two.stop()]);
  await db.drop();
});

// Each test has teams and a clock of its own (./standin.ts).
const { clock, ownTest } = ownTests(NOW, () => db, newTeam);
let teams = 0;
/** A team of the test's own, as each test needs it. */
async function newTeam(name: string): Promise<string> {
  const t = await team(db, `${name}${++teams}`);
  const p = await project(db, t, "m1", "p1");
  await db.admin`update workstreams set data = data || ${{ brief: { goal: "Ship it", why: "It is done.", pointers: [], constraints: [], doneWhen: ["It ships"] } }}::jsonb where team_id = ${t}`;
  // The project has a lead, so a wake reaches it.
  await db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${t}, true)`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('m1', 'p1', 'th-lead', '', 1)`;
  });
  const author = (await tasks(one.service.db, clock).create(t, { projectRef: p.projectRef, workstreamId: p.workstreamId, title: "Write it", kind: "write", prompt: "Write." })).taskId;
  await planned(one, t, author);
  at[t] = { ...p, author };
  return t;
}

/** A check run of Actions job `job` in workflow run `run`; `conclusion` null while it runs. */
const job = (job: number, run: number, name: string, conclusion: string | null, head = ""): CheckRun => ({
  id: job,
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  html_url: `https://github.com/acme/web/actions/runs/${run}/job/${job}`,
  head_sha: head,
});

/** The teams' train jobs made due now, run on both instances until none is due: a few rounds, as many as it takes (at most 20). */
async function settle(...teamIds: string[]): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await db.admin`update jobs set due_at = now(), leased_until = null where kind like 'train.%' and due_at > now() and team_id = any(${db.admin.array(teamIds, "uuid")})`;
    await drain([one, two]);
    const [left] = await db.admin<{ n: string }[]>`select count(*) as n from jobs where kind like 'train.%' and team_id = any(${db.admin.array(teamIds, "uuid")}) and due_at <= now() and (leased_until is null or leased_until < now())`;
    if (Number(left?.n) === 0) return;
  }
  throw new Error("train jobs were still due after 20 rounds");
}
/** The teams' next watch pass, a minute and a bit on the test's clock: main CI is read again. */
async function pass(time: { ms: number }, teamIds: string[], minutes = 1.1): Promise<void> {
  time.ms += minutes * MINUTE;
  await settle(...teamIds);
}
const asTeam = <T>(t: string, work: (tx: Parameters<Parameters<Instance["service"]["db"]["transaction"]>[1]>[0]) => Promise<T>) => whole(one.service.db, t, work);
const orders = async (t: string) =>
  await db.admin<{ id: string; text: string; by: string; channel: string }[]>`
    select 'W' || n as id, data -> 'source' ->> 'text' as text, data -> 'source' ->> 'by' as by, data -> 'source' ->> 'channel' as channel
    from workstreams where team_id = ${t} and data -> 'source' ->> 'channel' = 'train' order by n`;
/** The orders the project's lead was woken with, or has a wake pending for (the orders area's `intake` wakes it). */
const intents = async (t: string) => [
  ...(await db.admin<{ id: string }[]>`select trigger ->> 'workstreamId' as id from lead_triggers where team_id = ${t} and trigger ->> 'kind' = 'intent'`).map((r) => r.id),
  ...(await db.admin<{ ids: string[] }[]>`select coalesce(data -> 'data' -> 'workstreamIds', '[]'::jsonb) as ids from events where team_id = ${t} and type = 'lead.woken'`).flatMap((r) => r.ids),
];
const note = (t: string) => asTeam(t, (tx) => mainCiNote(tx, HOST, REPO));
const watched = async (t: string) => (await db.admin<{ sha: string }[]>`select sha from train_watches where team_id = ${t} order by since_ms`).map((r) => r.sha);

async function watchBase(team: string) {
  await asTeam(team, async (tx) => {
    await records.ensureTrain(tx, REPO, at[team]!.projectRef, clock.now());
    await ensureWatch(tx, REPO, clock.now());
  });
}

async function flush(team: string, hosts = [one, two]) {
  await db.admin`update jobs set due_at = now() where team_id = ${team} and kind = ${FLUSH_JOB}`;
  await drain(hosts);
}

const digest = async (team: string) => (await asTeam(team, (tx) => ports(two.service).sources.train(tx, at[team]!.projectRef, undefined))) ?? [];

ownTest("unchanged red push outside a merge watch wakes only its lead once, across refusal and a change of host", async ({ a, b, time }) => {
  const hub = hubOf(a);
  const head = sha("c", 42);
  const mobile = job(41, 12345678, "test (mobile)", "failure", head);
  hub.runs.set("main", [mobile]);
  hub.events = [[12345678, "push"]];
  await asTeam(a, (tx) => record(tx, clock, REPO, at[a]!.projectRef, [mobile]));
  time.ms += 23 * 60 * MINUTE;
  await watchBase(a);
  await drain([one]);
  expect(await note(a)).toBe("`test (mobile)` is red on main, no fix under way");
  await pass(time, [a], 14);
  expect(await digest(a)).not.toContainEqual(expect.stringContaining("test (mobile)"));
  hub.refuseWake = true;
  await pass(time, [a], 2);
  await flush(a, [one]);
  expect(await db.admin`select 1 from lead_triggers where team_id = ${a} and trigger ->> 'line' = 'train'`).toHaveLength(1);
  expect(await db.admin`select 1 from events where team_id = ${a} and type = 'lead.woken'`).toHaveLength(0);
  hub.refuseWake = false;
  await pass(time, [a]);
  await flush(a, [two]);
  await pass(time, [a], 24 * 60);
  await flush(a);
  expect(hub.messagesToLead).toHaveLength(1);
  for (const part of [REPO, "main", "test (mobile)", head.slice(0, 12), "actions/runs/12345678"]) expect(hub.messagesToLead![0]).toContain(part);
  expect(await digest(a)).toContainEqual(expect.stringContaining("test (mobile)"));
  expect(await digest(b)).not.toContainEqual(expect.stringContaining("test (mobile)"));
  expect(hubOf(b).messagesToLead).toBeUndefined();
  expect(await db.admin`select 1 from events where team_id = ${a} and type = 'ci.main'`).toHaveLength(1);
  expect(hub.reruns).toEqual([]);
  expect(await orders(a)).toEqual([]);
  hub.runs.set("main", [{ ...mobile, conclusion: "success" }]);
  await pass(time, [a]);
  expect(await digest(a)).not.toContainEqual(expect.stringContaining("test (mobile)"));
  hub.runs.set("main", [{ ...mobile, id: 42 }]);
  await pass(time, [a]);
  await pass(time, [a], 15);
  await flush(a);
  expect(hub.messagesToLead).toHaveLength(2);
});

ownTest("a busy lead gets no stale wake after green, or after a writer accepts a held failure", async ({ a, b, time }) => {
  const head = sha("a", 11);
  for (const team of [a, b]) {
    const hub = hubOf(team);
    hub.runs.set("main", [job(40, 11112222, "ios", "failure", head)]);
    hub.events = [[11112222, "push"]];
    await watchBase(team);
    await asTeam(team, (tx) => tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data) values ('m1', 'th-lead', 'p1', '', '{"status":"running"}')`);
  }
  await pass(time, [a, b]);
  await pass(time, [a, b], 15);
  for (const team of [a, b]) {
    await flush(team);
    expect(await db.admin`select 1 from lead_triggers where team_id = ${team} and trigger ->> 'line' = 'train'`).toHaveLength(1);
  }
  hubOf(a).runs.set("main", [job(41, 11112222, "ios", "success", head)]);
  await pass(time, [a, b]);
  await db.admin`update tasks set data = data || '{"prompt":"Fix run 11112222"}'::jsonb where team_id = ${b}`;
  for (const team of [a, b]) {
    await db.admin`update threads set data = '{"status":"idle"}' where team_id = ${team}`;
    await flush(team);
    expect(hubOf(team).messagesToLead).toBeUndefined();
    expect(await db.admin`select 1 from lead_triggers where team_id = ${team}`).toHaveLength(0);
  }
  await db.admin`update tasks set state = 'failed' where team_id = ${b}`;
  await pass(time, [a, b]);
  await flush(b);
  expect(hubOf(b).messagesToLead).toHaveLength(1);
});

ownTest("only reconfirmed push failures without a matching owner or explicit stop are advisory", async ({ a, time }) => {
  const hub = hubOf(a);
  const head = sha("b", 42);
  const jobs = ["manual", "scheduled", "cancelled", "other", "flaky", "stopped", "owned", "PR", "unknown", "lost"]
    .map((name, index) => job(100 + index, 12345000 + index, name, name === "cancelled" ? "cancelled" : "failure", head));
  hub.events = [[12345000, "workflow_dispatch"], [12345001, "schedule"], [12345003, "pull_request"], ...[2, 4, 5, 6, 7, 9].map((index): [number, string] => [12345000 + index, "push"])];
  hub.runs.set("main", jobs);
  hub.pulls.set(7, { number: 7, state: "open", draft: false, merged: false, title: "Fix run 12345007", base: { ref: "main" }, head: { ref: "pr", sha: sha("d", 7), repo: null } });
  await watchBase(a);
  await pass(time, [a]);
  const stopped = await project(db, a, "m1", "p1");
  await asTeam(a, async (tx) => {
    await settledRed(tx, REPO, head, jobs[4]!, time.ms);
    await tx`update workstreams set state = 'stopped' where 'W' || n = ${stopped.workstreamId}`;
    await putFixOrder(tx, REPO, "stopped", head, stopped.workstreamId, time.ms);
    await putFixOrder(tx, REPO, "owned", head, at[a]!.workstreamId, time.ms);
    await putFixOrder(tx, REPO, "lost", head, "W999", time.ms);
  });
  await pass(time, [a], 15);
  await flush(a);
  expect(hub.messagesToLead).toHaveLength(1);
  expect(hub.messagesToLead![0]).toContain("`lost`");
  for (const other of jobs.slice(0, -1)) expect(hub.messagesToLead![0]).not.toContain(`\`${other.name}\``);
  expect(hub.reruns).toEqual([]);
  expect(await orders(a)).toEqual([]);
});

/** A merge the train recorded on the base as `merged`: the watch starts on that commit, as the step's `finishMerged` starts it. */
async function mergedOutsideTheStep(t: string, n: number, merged: string, untested = false): Promise<void> {
  hubOf(t).pulls.set(n, { number: n, state: "closed", merged: true, draft: false, head: { ref: `b${n}`, sha: sha("a", n), repo: { full_name: REPO } }, base: { ref: "main" } });
  await asTeam(t, async (tx) => {
    await records.ensureTrain(tx, REPO, at[t]!.projectRef, clock.now());
    await watchMerged(tx, clock, { repo: REPO, prUrl: `https://github.com/${REPO}/pull/${n}` }, merged, untested);
  });
}

ownTest("a check that fails on main after the train's merge is re-run once, then opens one fix order that wakes the lead", async ({ a, b, time }) => {
  // The PR goes through the train: enqueued on one instance, reviewed through the other, merged once green.
  const h = hubOf(a);
  h.pulls.set(1, { number: 1, state: "open", merged: false, draft: false, title: "PR 1", node_id: "PR_1", mergeable_state: "clean", head: { ref: "b1", sha: sha("a", 1), repo: { full_name: REPO } }, base: { ref: "main", repo: { default_branch: "main" } } });
  // `ios`, a check the repo's file adds, runs on the PR too, and passes there.
  h.runs.set(sha("a", 1), [job(1, 1, "unit", "success"), job(2, 1, "ios", "success")]);
  const x = await enqueue(deps, one.service, a, at[a]!.projectRef, { prUrl: `https://github.com/${REPO}/pull/1`, taskId: at[a]!.author });
  await settle(a, b);
  const [r] = await db.admin<{ task_id: string }[]>`select task_id from review_tasks where team_id = ${a} and change_id = ${x.changeId}`;
  const caller: LeadCaller = { projectRef: at[a]!.projectRef, by: "lead:m1/p1", agent: { kind: "task", taskId: r!.task_id } };
  await calls.review_verdict!(two.service, a, caller, { findings: [], summary: "Checked the diff and relevant regression tests. No issues." });
  await settle(a, b);
  await settle(a, b);
  const merged = sha("c", 1);
  expect((await db.admin<{ data: Change }[]>`select data from changes where team_id = ${a}`)[0]!.data.state).toBe("merged");
  expect(await watched(a)).toEqual([merged]);

  // On main, the merged commit's own run: `unit` passes, `ios` is still going. The base reads pending.
  h.runs.set(merged, [job(10, 40, "unit", "success", merged), job(50, 40, "ios", null, merged)]);
  h.runs.set("main", h.runs.get(merged)!);
  await pass(time, [a, b]);
  const ciMain = await db.admin<{ summary: string }[]>`select data ->> 'summary' as summary from events where team_id = ${a} and type = 'ci.main'`;
  expect(ciMain.map((e) => e.summary)).toEqual(["main CI pending on acme/web"]);
  expect(h.reruns).toEqual([]);

  // `ios` fails: its job is re-run once, and the note says so while main waits for it.
  h.runs.set(merged, [job(10, 40, "unit", "success", merged), job(50, 40, "ios", "failure", merged)]);
  h.runs.set("main", h.runs.get(merged)!);
  await pass(time, [a, b]);
  expect(h.reruns).toEqual([50]);
  expect(await orders(a)).toEqual([]);
  expect(await note(a)).toBe("`ios` is red on main, re-running once");

  // Its re-run fails too (a newer run of the same check): one fix order, in the hub's words, and the lead hears it.
  h.runs.set(merged, [job(10, 40, "unit", "success", merged), job(51, 40, "ios", "failure", merged)]);
  h.runs.set("main", h.runs.get(merged)!);
  await pass(time, [a, b]);
  await pass(time, [a, b]);
  await pass(time, [a, b]);
  const opened = await orders(a);
  expect(opened).toHaveLength(1);
  expect(opened[0]!.text).toBe(
    "Fix the check `ios` on main: it failed after the merge train merged https://github.com/acme/web/pull/1 as " +
      `${merged.slice(0, 12)}, and again when the train re-ran it once. Its run: https://github.com/acme/web/actions/runs/40/job/51 ` +
      "It passed on the merge train's batch, but failed on main's own run: look at what that run does differently (a check scoped to " +
      "some paths runs there on changes the batch's run skipped it for). Find why it fails on main and make it pass again there.",
  );
  expect(opened[0]).toMatchObject({ by: "hub:train", channel: "train" });
  expect(await intents(a)).toContain(opened[0]!.id);
  expect(h.reruns).toEqual([50]);
  expect(await note(a)).toBe("`ios` is red on main, fix in progress");

  // Main green again: the note is gone, and the watch ends once its checks are done and it has settled.
  h.runs.set("main", [job(10, 40, "unit", "success", merged), job(52, 41, "ios", "success", merged)]);
  await pass(time, [a, b], 6);
  expect(await note(a)).toBeUndefined();
  expect(await watched(a)).toEqual([]);
  const states = await db.admin<{ summary: string }[]>`select data ->> 'summary' as summary from events where team_id = ${a} and type = 'ci.main' order by seq`;
  expect(states.map((e) => e.summary)).toEqual(["main CI pending on acme/web", "main CI red on acme/web: ios", "main CI green on acme/web"]);
  // The other team's base was never read for this, and it has no order.
  expect(await orders(b)).toEqual([]);
});

/** A held PR counts as work still under way on the order. */
async function holdFix(team: string, order: string, pr: number) {
  const change = { changeId: `X${pr}`, workstreamId: order, projectRef: at[team]!.projectRef, state: "ready", prNumber: pr, repo: "acme/other" };
  await asTeam(team, tx => tx`insert into changes (n, repo, pr_number, state, machine_id, project_id, train_order, data)
    values (${pr}, 'acme/other', ${pr}, 'ready', 'm1', 'p1', ${pr}, ${change}::jsonb)`);
}

ownTest("Isolation, deep: green separates two failures even with a fix held, then each red night wakes the new order once", async ({ a, time }) => {
  const h = hubOf(a);
  time.ms = Date.parse("2026-12-29T09:00:00Z");
  await watchBase(a);
  await settle(a);
  const shard = (n: number) => `isolation (one more limited bot, tests ${n}/6)`;
  const night = async (id: number, head_sha: string, updated_at: string, red: number[]) => {
    const html_url = `https://github.com/${REPO}/actions/runs/${id}`;
    h.scheduled.unshift({ id, workflow_id: 442009037, name: "Isolation, deep", path: ".github/workflows/isolation.yml",
      head_sha, updated_at, html_url, status: "completed", conclusion: red.length ? "failure" : "success" });
    h.jobs.set(id, [1, 2, 3, 4, 5, 6].map(n => ({ name: shard(n), conclusion: red.includes(n) ? "failure" : "success" })));
    time.ms = Date.parse(updated_at);
    await pass(time, [a]);
    await flush(a);
    await pass(time, [a], 11);
    await flush(a);
    return html_url;
  };

  await night(52495998422, "1c2d66252df5fb24c547c3b63f70cd22d2e80324", "2026-12-29T10:10:44Z", [3, 4, 6]);
  const first = (await orders(a))[0]!;
  await holdFix(a, first.id, 3739);
  await night(52724556800, "dabd398718c9a6bea0919534039295cf6585c0bb", "2026-12-30T10:05:26Z", []);
  expect((await asTeam(a, tx => HOST.workstream(tx, first.id)))?.open).toBe(true);

  const again = await night(52942573823, "6277cee2acfaaf9f5230bc0f2ecaa426eb301461", "2026-12-31T10:08:45Z", [2, 3, 1, 5]);
  const opened = await orders(a);
  expect(opened).toHaveLength(2);
  const second = opened[1]!;
  expect(second.text).toContain(again);
  expect(second.text).toContain(shard(5));
  expect(await intents(a)).toContain(second.id);
  await holdFix(a, second.id, 3740);

  const repeat = await night(53123579527, "10826cb49983bc149186aff5d324f5a9b3971176", "2027-01-01T10:24:02Z", [1, 3]);
  expect(await orders(a)).toHaveLength(2);
  const notices = h.messagesToLead!.filter(text => text.includes(repeat));
  expect(notices).toHaveLength(1);
  for (const part of [second.id, shard(1), shard(3)]) expect(notices[0]).toContain(part);
  // A different shard, even on the same commit, still belongs to this workflow's open order.
  const next = await night(53123579528, h.scheduled[0]!.head_sha, "2027-01-02T10:24:02Z", [6]);
  expect(await orders(a)).toHaveLength(2);
  expect(h.messagesToLead!.filter(text => text.includes(next) && text.includes(second.id))).toHaveLength(1);
});

/** The team's fix order for `ios`, open: a merged commit's `ios` failed, and failed again when the watch re-ran it. */
async function iosOrder(t: string, time: { ms: number }): Promise<void> {
  const h = hubOf(t);
  const merged = sha("c", 1);
  await mergedOutsideTheStep(t, 1, merged);
  for (const id of [50, 51]) {
    h.runs.set(merged, [job(10, 40, "unit", "success", merged), job(id, 40, "ios", "failure", merged)]);
    h.runs.set("main", h.runs.get(merged)!);
    await pass(time, [t]);
    await pass(time, [t]);
  }
  expect(await orders(t)).toHaveLength(1);
}

ownTest("the same check failing on a later merge while its order is open is that order's: nothing new opens, nothing is re-run", async ({ a, time }) => {
  await iosOrder(a, time);
  await holdFix(a, (await orders(a))[0]!.id, 3739);
  const h = hubOf(a);
  const merged = sha("c", 2);
  await mergedOutsideTheStep(a, 2, merged);
  h.runs.set(merged, [job(10, 60, "unit", "success", merged), job(60, 60, "ios", "failure", merged)]);
  h.runs.set("main", h.runs.get(merged)!);
  const reruns = h.reruns.length;
  await pass(time, [a]);
  await pass(time, [a]);
  expect(await orders(a)).toHaveLength(1);
  expect(h.reruns).toHaveLength(reruns);
  await flush(a);
  expect(h.messagesToLead!.filter(text => text.includes("actions/runs/60/job/60"))).toHaveLength(1);
  const [row] = await db.admin<{ workstream_id: string }[]>`select workstream_id from train_fix_orders where team_id = ${a} and sha = ${merged}`;
  expect(row?.workstream_id).toBe((await orders(a))[0]!.id);
  h.runs.set("main", [job(10, 60, "unit", "success", merged), job(61, 61, "ios", "success", merged)]);
  h.runs.set(merged, h.runs.get("main")!);
  await pass(time, [a], 6);
  expect(await watched(a)).toEqual([]);
});

ownTest("after a merge a partial list still lets the watch follow a failing check", async ({ a, time }) => {
  const merged = sha("c", 30);
  await mergedOutsideTheStep(a, 30, merged);
  const h = hubOf(a);
  h.protectionUnread = true;
  h.runs.set(merged, [job(10, 99, "unit", "success", merged), job(99, 99, "storybook", "failure", merged)]);
  await pass(time, [a]);
  expect(h.reruns).toContain(99);
});

ownTest("GitHub down leaves the watch to its next pass; another team's watch goes on meanwhile", async ({ a, b, time }) => {
  const merged = sha("c", 30);
  await mergedOutsideTheStep(a, 30, merged);
  await mergedOutsideTheStep(b, 30, merged);
  hubOf(a).down = true;
  hubOf(a).runs.set(merged, [job(10, 99, "unit", "success", merged), job(99, 99, "storybook", "failure", merged)]);
  hubOf(b).runs.set(merged, [job(10, 99, "unit", "success", merged), job(98, 98, "storybook", "failure", merged)]);
  hubOf(b).runs.set("main", hubOf(b).runs.get(merged)!);
  const [ra, rb] = [hubOf(a).reruns.length, hubOf(b).reruns.length];
  await pass(time, [a, b]);
  expect(hubOf(a).reruns.length).toBe(ra);
  expect(hubOf(b).reruns.slice(rb)).toEqual([98]);
  // The pass still exists, a minute away: once GitHub answers it goes on.
  const [next] = await db.admin<{ n: string }[]>`select count(*) as n from jobs where team_id = ${a} and kind = 'train.watch'`;
  expect(Number(next?.n)).toBe(1);
  hubOf(a).down = false;
  await pass(time, [a, b]);
  expect(hubOf(a).reruns.slice(ra)).toEqual([99]);
});

ownTest("multiple red checks on a base PR's branch (writer matched by branch) coalesce into one message and open no order", async ({ a, time }) => {
  const h = hubOf(a);
  const baseBranch = "fleetd/T20-base";
  const writer = (await tasks(one.service.db, clock).create(a, { projectRef: at[a]!.projectRef, workstreamId: at[a]!.workstreamId, title: "Base work", kind: "write", prompt: "Work." })).taskId;
  await planned(one, a, writer);
  await db.admin`update tasks set state = 'done', data = data || ${{ state: "done", branch: baseBranch }}::jsonb where team_id = ${a} and data ->> 'taskId' = ${writer}`;
  h.pulls.set(20, { number: 20, state: "open", merged: false, draft: true, title: "Draft base PR", head: { ref: baseBranch, sha: sha("a", 20), repo: { full_name: REPO } }, base: { ref: "main" } });
  const merged = sha("c", 21);
  h.pulls.set(21, { number: 21, state: "closed", merged: true, draft: false, head: { ref: "fleetd/T21-sub", sha: sha("a", 21), repo: { full_name: REPO } }, base: { ref: baseBranch } });
  await asTeam(a, async (tx) => {
    await records.ensureTrain(tx, REPO, at[a]!.projectRef, clock.now());
    await watchMerged(tx, clock, { repo: REPO, prUrl: `https://github.com/${REPO}/pull/21` }, merged);
  });
  h.messages.length = 0;

  h.runs.set(merged, [job(10, 41, "unit", "success", merged), job(60, 41, "fleetd", "failure", merged), job(61, 41, "fleetd build", "failure", merged)]);
  await pass(time, [a]);
  expect(h.reruns).toEqual([41]);
  h.runs.set(merged, [job(10, 41, "unit", "success", merged), job(62, 41, "fleetd", "failure", merged), job(63, 41, "fleetd build", "failure", merged)]);
  await pass(time, [a]);
  await pass(time, [a]);
  expect(await orders(a)).toEqual([]);
  expect(h.messages).toHaveLength(1);
  expect(h.messages[0]![0]).toBe(writer);
  expect(h.messages[0]![1]).toContain("`fleetd`");
  expect(h.messages[0]![1]).toContain("`fleetd build`");
  expect(h.messages[0]![1]).toContain("https://github.com/acme/web/actions/runs/41/job/62");
  expect(h.messages[0]![1]).toContain("https://github.com/acme/web/actions/runs/41/job/63");
});

ownTest("the note reads a red base's fixes together and says what one read after another says", async ({ a, b, time }) => {
  const repos = ["acme/one", "acme/two", "acme/three", "acme/four"];
  const failing = ["unit", "ui (a, b)", "lint", "gone", "none"];
  const base = sha("e", 1);
  const red: MainCi = { sha: base, state: "red", failing, sinceMs: NOW, asOfMs: NOW };
  const order = async (t: string, state: string) => {
    const [{ n }] = (await db.admin<{ n: string }[]>`select max(n) + 1 as n from workstreams where team_id = ${t}`) as [{ n: string }];
    await db.admin`insert into workstreams (team_id, n, machine_id, project_id, state, data) values (${t}, ${n}, 'm1', 'p1', ${state}, ${{ workstreamId: `W${n}`, title: "Fix", state }}::jsonb)`;
    return `W${n}`;
  };
  const lay = async (t: string) => {
    const [open, other, closed] = [await order(t, "open"), await order(t, "open"), await order(t, "done")];
    await asTeam(t, async (tx) => {
      for (const [i, repo] of repos.entries()) {
        const [state, names] = [["red", failing], ["pending", []], ["red", []], ["red", failing.slice(0, 2)]][i] as [string, string[]];
        await tx`insert into train_main_ci (repo, base, sha, state, failing, since_ms, as_of_ms) values (${repo}, 'main', ${base}, ${state}, ${names}::jsonb, ${NOW}, ${NOW})`;
        for (const [name, did, run] of [["unit", "reran", 1], ["lint", "reran", 2], ["lint", "recovered", 3], ["docs", "reran", 4], ["docs", "reran", 5], ["gone", "reran", 6]] as const)
          await tx`insert into train_watch_checks (repo, sha, check_name, run_id, did, at_ms) values (${repo}, ${base}, ${name}, ${run}, ${did}, ${NOW + run})`;
      }
      // A check's newest order counts: `unit` was closed and is open again, `ui` was open and is closed, `gone`'s isn't there.
      for (const [check, at, id, ms] of [["unit", 2, closed, 1], ["unit", 3, open, 2], ["ui (a, b)", 2, other, 1], ["ui (a, b)", 3, closed, 2], ["lint", 2, other, 1], ["gone", 1, "W99999", 1]] as const) await putFixOrder(tx, "acme/one", check, sha("e", at), id, NOW + ms);
      await putFixOrder(tx, "acme/four", "unit", sha("e", 2), open, NOW);
      let n = 900;
      const change = async (repo: string, state: string, workstreamId: string | undefined, wait?: { head: string; state: string }) => {
        const [pr, head] = [n, sha("f", n)];
        const data = { changeId: `X${n}`, repo, prNumber: pr, state, workstreamId, headSha: head };
        await tx`insert into changes (n, repo, pr_number, state, machine_id, project_id, train_order, data) values (${n++}, ${repo}, ${pr}, ${state}, 'm1', 'p1', ${pr}, ${data}::jsonb)`;
        if (wait) await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${data.changeId}, ${RED_FIX_WAIT}, ${repo}, ${wait.head || head}, ${NOW}, ${wait.state})`;
      };
      const on = ON_ITS_WAY[0]!;
      await change("acme/one", on, open);
      await change("acme/one", on, closed);
      await change("acme/one", on, undefined);
      await change("acme/one", on, closed, { head: "", state: redKey(red) });
      await change("acme/one", on, undefined, { head: sha("f", 1), state: redKey(red) });
      await change("acme/one", on, undefined, { head: "", state: redKey({ ...red, sha: sha("e", 2) }) });
      await change("acme/one", "merged", other);
      await change("acme/one", on, other);
      await change("acme/two", on, open);
      await change("acme/three", on, undefined, { head: "", state: redKey({ ...red, failing: [] }) });
      await change("acme/four", on, closed);
    });
  };
  await lay(a);
  // Another team's orders and Changes of the same repos and checks say nothing here.
  await asTeam(b, (tx) => tx`insert into train_main_ci (repo, base, sha, state, failing, since_ms, as_of_ms) values ('acme/one', 'main', ${base}, 'red', ${failing}::jsonb, ${NOW}, ${NOW})`);
  time.ms += MINUTE;

  /** What the note is made of, each read waiting for the one before. */
  const oneByOne = (t: string, repo: string) =>
    asTeam(t, async (tx) => {
      const ci = (await mainCi(tx, repo))!;
      const again: string[] = [];
      const seen = await tx<{ check_name: string; did: string }[]>`select check_name, did from train_watch_checks where repo = ${repo} and sha = ${ci.sha} order by at_ms, run_id`;
      for (const { check_name: name, did } of seen) {
        const settled = seen.some((s) => s.check_name === name && ["recovered", "flaky", "told", "skipped"].includes(s.did)) || (await fixOrderAt(tx, repo, name, ci.sha)) !== undefined;
        if (did === "reran" && !settled && !again.includes(name)) again.push(name);
      }
      const fixing: string[] = [];
      const onTrain: number[] = [];
      if (ci.state === "red") {
        for (const name of ci.failing) {
          const id = (await fixOrder(tx, repo, name))?.order;
          if (id !== undefined && (await HOST.workstream(tx, id))?.open === true) fixing.push(name);
        }
        for (const c of await records.inTrain(tx, repo, ON_ITS_WAY)) if (await fixesRed(tx, HOST, c, ci)) onTrain.push(c.prNumber);
      }
      return { again, fixing, onTrain };
    });
  expect(await oneByOne(a, "acme/one")).toEqual({ again: ["unit", "docs"], fixing: ["unit", "lint"], onTrain: [900, 903, 907] });
  expect(await oneByOne(b, "acme/one")).toEqual({ again: [], fixing: [], onTrain: [] });
  expect((await oneByOne(a, "acme/three")).onTrain).toEqual([909]);

  const notes = await asTeam(a, (tx) => mainCiNotes(tx, HOST));
  expect([...notes.keys()].sort()).toEqual([...repos].sort());
  for (const [t, repo] of [...repos.map((r) => [a, r]), [b, "acme/one"]] as [string, string][]) {
    const slow = await oneByOne(t, repo);
    const said = await asTeam(t, (tx) => mainCiNote(tx, HOST, repo));
    if (t === a) expect(notes.get(repo)).toBe(said!);
    expect(await asTeam(t, (tx) => rerunning(tx, repo, base))).toEqual(slow.again);
    expect([...(said!.match(/#\d+/g) ?? [])]).toEqual(slow.onTrain.map((n) => `#${n}`));
  }
  expect(notes.get("acme/one")).toBe("`unit`, `ui (a, b)`, `lint`, `gone`, `none` are red on main, fix in progress: #900, #903, #907");
  expect(notes.get("acme/two")).toBe("`unit`, `docs`, `gone` failed on main after the merge, re-running once");
  expect(notes.get("acme/three")).toBe("CI is red on main, fix in progress: #909");
  expect(notes.get("acme/four")).toBe("`unit`, `ui (a, b)` are red on main, fix in progress for `unit`");

  // A longer train takes no more statements.
  const statements = () =>
    asTeam(a, async (tx) => {
      let sent = 0;
      const counted = new Proxy(tx, { apply: (target, self, args) => (sent++, Reflect.apply(target, self, args)) });
      await mainCiNote(counted, HOST, "acme/one");
      return sent;
    });
  const before = await statements();
  await asTeam(a, async (tx) => {
    for (let n = 950; n < 970; n++) {
      const data = { changeId: `X${n}`, repo: "acme/one", prNumber: n, state: "queued", headSha: sha("f", n) };
      await tx`insert into changes (n, repo, pr_number, state, machine_id, project_id, train_order, data) values (${n}, 'acme/one', ${n}, 'queued', 'm1', 'p1', ${n}, ${data}::jsonb)`;
    }
  });
  expect(await statements()).toBe(before);
});

ownTest("a late failure on older commits opens no fix order once a newer commit on main already passed the check", async ({ a, time }) => {
  const h = hubOf(a);
  const old1 = sha("c", 101);
  const old2 = sha("c", 102);
  const newer = sha("c", 103);
  const newest = sha("c", 104);
  await mergedOutsideTheStep(a, 101, old1);
  h.runs.set(old1, [job(10, 40, "unit", "success", old1), job(101, 40, "pin", "failure", old1)]);
  h.runs.set("main", h.runs.get(old1)!);
  await pass(time, [a]);
  expect(h.reruns).toEqual([101]);

  await mergedOutsideTheStep(a, 102, old2);
  h.runs.set(old1, [job(10, 40, "unit", "success", old1), job(201, 40, "pin", null, old1)]);
  h.runs.set(old2, [job(11, 41, "unit", "success", old2), job(102, 41, "pin", "failure", old2)]);
  h.runs.set("main", h.runs.get(old2)!);
  await pass(time, [a]);
  expect(h.reruns).toEqual([101, 102]);

  // Newer commit passes `pin` on main while both older reruns are still running; then an even newer commit has `pin` running.
  h.runs.set(old2, [job(11, 41, "unit", "success", old2), job(202, 41, "pin", null, old2)]);
  h.runs.set("main", [job(12, 42, "unit", "success", newer), job(103, 42, "pin", "success", newer)]);
  await pass(time, [a]);
  h.runs.set("main", [job(13, 43, "unit", "success", newest), job(104, 43, "pin", null, newest)]);

  // Now the reruns of both older commits finish failing.
  h.runs.set(old1, [job(10, 40, "unit", "success", old1), job(201, 40, "pin", "failure", old1)]);
  h.runs.set(old2, [job(11, 41, "unit", "success", old2), job(202, 41, "pin", "failure", old2)]);
  await pass(time, [a], 6);
  await pass(time, [a]);
  expect(await orders(a)).toEqual([]);
  expect(await intents(a)).toEqual([]);
  expect(await watched(a)).toEqual([]);
});

ownTest("a newer commit where the check is still running waits to decide without opening or skipping early", async ({ a, b, time }) => {
  for (const t of [a, b]) {
    const h = hubOf(t);
    const older = sha("c", 201);
    const newer = sha("c", 202);
    await mergedOutsideTheStep(t, 201, older);
    h.runs.set(older, [job(10, 50, "unit", "success", older), job(501, 50, "pin", "failure", older)]);
    h.runs.set("main", h.runs.get(older)!);
    await pass(time, [t]);
    expect(h.reruns).toEqual([501]);

    // Older rerun fails, while newer commit on main still has `pin` running (queued/in_progress).
    h.runs.set(older, [job(10, 50, "unit", "success", older), job(502, 50, "pin", "failure", older)]);
    h.runs.set("main", [job(11, 51, "unit", "success", newer), job(503, 51, "pin", null, newer)]);
    await pass(time, [t], 6);
    expect(await orders(t)).toEqual([]);
    expect(await watched(t)).toEqual([older]);
  }

  // Team a: newer commit's `pin` passes -> no order opens, watch ends.
  const newerA = sha("c", 202);
  hubOf(a).runs.set("main", [job(11, 51, "unit", "success", newerA), job(503, 51, "pin", "success", newerA)]);
  await pass(time, [a]);
  expect(await orders(a)).toEqual([]);
  expect(await watched(a)).toEqual([]);

  // Team b: newer commit's `pin` fails -> now exactly one fix order opens.
  const newerB = sha("c", 202);
  hubOf(b).runs.set("main", [job(11, 51, "unit", "success", newerB), job(503, 51, "pin", "failure", newerB)]);
  await pass(time, [b]);
  await pass(time, [b]);
  expect(await orders(b)).toHaveLength(1);
});

ownTest("red on the newest commit opens one order, and passing on a newer commit closes an idle order or notifies a busy one once", async ({ a, b, time }) => {
  const bad = sha("c", 301);
  const good = sha("c", 302);
  for (const t of [a, b]) {
    const h = hubOf(t);
    await mergedOutsideTheStep(t, 301, bad);
    h.runs.set(bad, [job(10, 60, "unit", "success", bad), job(601, 60, "pin", "failure", bad)]);
    h.runs.set("main", h.runs.get(bad)!);
    await pass(time, [t]);
    h.runs.set(bad, [job(10, 60, "unit", "success", bad), job(602, 60, "pin", "failure", bad)]);
    h.runs.set("main", h.runs.get(bad)!);
    await pass(time, [t]);
    await pass(time, [t]);
    expect(await orders(t)).toHaveLength(1);
  }

  // Team b has a running task under its fix order, so the train must not silently close it.
  const orderA = (await orders(a))[0]!.id;
  const orderB = (await orders(b))[0]!.id;
  const worker = (await tasks(one.service.db, clock).create(b, { projectRef: at[b]!.projectRef, workstreamId: orderB, title: "Fix pin", kind: "write", prompt: "Fix pin." })).taskId;
  await db.admin`update tasks set state = 'running', data = data || '{"state":"running"}'::jsonb where team_id = ${b} and data ->> 'taskId' = ${worker}`;
  await flush(b);
  const beforeMsgs = hubOf(b).messagesToLead?.length ?? 0;

  // Newer commit passes `pin` on main for both teams.
  for (const t of [a, b]) {
    hubOf(t).runs.set("main", [job(11, 61, "unit", "success", good), job(603, 61, "pin", "success", good)]);
  }
  await pass(time, [a, b]);
  await flush(b);

  // Team a's idle order closed by itself with the passing commit in its reason.
  const [stateA] = await db.admin<{ state: string }[]>`select state from workstreams where team_id = ${a} and 'W' || n = ${orderA}`;
  expect(stateA?.state).toBe("done");
  const [doneEvent] = await db.admin<{ summary: string }[]>`select data ->> 'summary' as summary from events where team_id = ${a} and type = 'workstream.done' and data -> 'data' ->> 'workstreamId' = ${orderA}`;
  expect(doneEvent?.summary).toContain("`pin` passed on main");
  expect(doneEvent?.summary).toContain(good.slice(0, 12));

  // Team b's busy order stayed open and woke the lead once with the news.
  const [stateB] = await db.admin<{ state: string }[]>`select state from workstreams where team_id = ${b} and 'W' || n = ${orderB}`;
  expect(stateB?.state).toBe("open");
  const afterMsgs = (hubOf(b).messagesToLead ?? []).slice(beforeMsgs);
  expect(afterMsgs).toHaveLength(1);
  expect(afterMsgs[0]).toContain("`pin` passed on main");
  expect(afterMsgs[0]).toContain(good.slice(0, 12));
  expect(afterMsgs[0]).toContain(orderB);

  // Another pass does not wake the lead a second time.
  await pass(time, [b]);
  await flush(b);
  expect((hubOf(b).messagesToLead ?? []).slice(beforeMsgs)).toHaveLength(1);
});

ownTest("steady merges faster than CI still re-run and open one fix order when the check keeps failing", async ({ a, time }) => {
  const h = hubOf(a);
  const merges: { sha: string; pr: number; mergedAt: number; jobId: number; rerunJobId?: number; rerunAt?: number }[] = [];
  let nextMergeAt = time.ms;
  let nextPr = 401;
  let nextJob = 7000;
  let firstOrderAt: number | undefined;

  const updateRuns = () => {
    for (const m of merges) {
      if (m.rerunAt === undefined && h.reruns.includes(m.jobId)) {
        m.rerunAt = time.ms;
        m.rerunJobId = ++nextJob;
      }
      const list: CheckRun[] = [job(m.jobId - 1, m.pr, "unit", "success", m.sha)];
      if (m.rerunAt !== undefined && m.rerunJobId !== undefined) {
        list.push(job(m.jobId, m.pr, "pin", "failure", m.sha));
        list.push(job(m.rerunJobId, m.pr, "pin", time.ms - m.rerunAt >= 3 * MINUTE ? "failure" : null, m.sha));
      } else {
        list.push(job(m.jobId, m.pr, "pin", time.ms - m.mergedAt >= 8 * MINUTE ? "failure" : null, m.sha));
      }
      h.runs.set(m.sha, list);
    }
    const tip = merges.at(-1);
    if (tip) h.runs.set("main", h.runs.get(tip.sha)!);
  };

  const start = time.ms;
  for (let i = 0; i < 40; i++) {
    if (time.ms >= nextMergeAt) {
      const pr = nextPr++;
      const s = sha("c", pr);
      const jobId = (nextJob += 2);
      await mergedOutsideTheStep(a, pr, s);
      merges.push({ sha: s, pr, mergedAt: time.ms, jobId });
      nextMergeAt += 5.5 * MINUTE;
    }
    updateRuns();
    await pass(time, [a], 1);
    if (firstOrderAt === undefined && (await orders(a)).length > 0) firstOrderAt = (time.ms - start) / MINUTE;
  }

  expect(h.reruns).toHaveLength(1);
  expect(await orders(a)).toHaveLength(1);
  expect(firstOrderAt).toBeDefined();
  expect(firstOrderAt!).toBeLessThan(25);
});

ownTest("a green main CI read overlapping a newer merge never stamps the parent newer than the merge", async ({ a, time }) => {
  const h = hubOf(a);
  const oldTip = sha("c", 501);
  const newer = sha("c", 502);
  await asTeam(a, async (tx) => {
    await records.ensureTrain(tx, REPO, at[a]!.projectRef, time.ms);
    await ensureWatch(tx, REPO, time.ms);
  });
  h.runs.set("main", [job(10, 70, "unit", "success", oldTip), job(701, 70, "pin", "success", oldTip)]);

  // While mainCiPass's checkRuns("main") is in flight returning oldTip green, a newer commit merges 400 ms later.
  let raced = false;
  h.onCheckRuns = async (ref) => {
    if (ref !== "main" || raced) return;
    raced = true;
    time.ms += 400;
    await mergedOutsideTheStep(a, 502, newer);
    h.runs.set(newer, [job(11, 71, "unit", "success", newer), job(702, 71, "pin", "failure", newer)]);
    h.runs.set("main", h.runs.get(newer)!);
  };

  await pass(time, [a]);
  expect(h.reruns).toEqual([702]);

  h.runs.set(newer, [job(11, 71, "unit", "success", newer), job(702, 71, "pin", "failure", newer), job(703, 71, "pin", "failure", newer)]);
  h.runs.set("main", h.runs.get(newer)!);
  await pass(time, [a]);
  await pass(time, [a]);
  expect(await orders(a)).toHaveLength(1);
});

ownTest("passing on a commit merged before the fix order opened still closes the idle order", async ({ a, time }) => {
  const h = hubOf(a);
  const first = sha("c", 601);
  const second = sha("c", 602);
  const third = sha("c", 603);

  await mergedOutsideTheStep(a, 601, first);
  h.runs.set(first, [job(10, 80, "unit", "success", first), job(801, 80, "pin", "failure", first)]);
  h.runs.set("main", h.runs.get(first)!);
  await pass(time, [a]);
  expect(h.reruns).toEqual([801]);

  // Second commit merges before the fix order opens, with only `unit` running (`pin` not listed yet).
  time.ms += MINUTE;
  await mergedOutsideTheStep(a, 602, second);
  h.runs.set(second, [job(11, 81, "unit", null, second)]);
  h.runs.set(first, [job(10, 80, "unit", "success", first), job(802, 80, "pin", "failure", first)]);
  h.runs.set("main", h.runs.get(second)!);
  await pass(time, [a]);
  const opened = await orders(a);
  expect(opened).toHaveLength(1);
  const orderId = opened[0]!.id;

  // Third commit merges and skips `pin` (path-scoped), then second commit's `pin` passes.
  time.ms += MINUTE;
  await mergedOutsideTheStep(a, 603, third);
  h.runs.set(third, [job(12, 82, "unit", "success", third), job(803, 82, "pin", "skipped", third)]);
  h.runs.set(second, [job(11, 81, "unit", "success", second), job(804, 81, "pin", "success", second)]);
  h.runs.set("main", h.runs.get(third)!);
  await pass(time, [a]);

  const [state] = await db.admin<{ state: string }[]>`select state from workstreams where team_id = ${a} and 'W' || n = ${orderId}`;
  expect(state?.state).toBe("done");
  const [doneEvent] = await db.admin<{ summary: string }[]>`select data ->> 'summary' as summary from events where team_id = ${a} and type = 'workstream.done' and data -> 'data' ->> 'workstreamId' = ${orderId}`;
  expect(doneEvent?.summary).toContain("`pin` passed on main");
  expect(doneEvent?.summary).toContain(second.slice(0, 12));
});

ownTest("steady merges with a slower unrelated check still open one fix order without re-running every merge", async ({ a, time }) => {
  const h = hubOf(a);
  const merges: { sha: string; pr: number; at: number; id: number; rerunAt?: number }[] = [];
  const start = time.ms;
  let next = time.ms;
  let pr = 1000;
  let firstOrderMin: number | undefined;
  while (time.ms - start < 60 * MINUTE) {
    if (time.ms >= next) {
      const s = sha("c", ++pr);
      await mergedOutsideTheStep(a, pr, s);
      merges.push({ sha: s, pr, at: time.ms, id: pr * 10 });
      next += 5 * MINUTE;
    }
    for (const m of merges) {
      if (m.rerunAt === undefined && h.reruns.includes(m.id)) m.rerunAt = time.ms;
      const pin =
        m.rerunAt !== undefined
          ? job(m.id + 1, m.pr, "pin", time.ms - m.rerunAt >= 3 * MINUTE ? "failure" : null, m.sha)
          : job(m.id, m.pr, "pin", time.ms - m.at >= 4 * MINUTE ? "failure" : null, m.sha);
      h.runs.set(m.sha, [pin, job(m.id + 5, m.pr + 50000, "e2e", time.ms - m.at >= 12 * MINUTE ? "success" : null, m.sha)]);
    }
    h.runs.set("main", h.runs.get(merges.at(-1)!.sha)!);
    await pass(time, [a], 1);
    if (firstOrderMin === undefined && (await orders(a)).length > 0) {
      firstOrderMin = Math.round((time.ms - start) / MINUTE);
      break;
    }
  }
  expect(await orders(a)).toHaveLength(1);
  expect(h.reruns.length).toBeLessThanOrEqual(3);
  expect(firstOrderMin).toBeLessThanOrEqual(20);
});

ownTest("steady merges where the re-run takes longer than the merge interval still open one fix order", async ({ a, time }) => {
  const h = hubOf(a);
  const merges: { sha: string; pr: number; at: number; id: number; rerunAt?: number }[] = [];
  const start = time.ms;
  let next = time.ms;
  let pr = 2000;
  let firstOrderMin: number | undefined;
  while (time.ms - start < 90 * MINUTE) {
    if (time.ms >= next) {
      const s = sha("c", ++pr);
      await mergedOutsideTheStep(a, pr, s);
      merges.push({ sha: s, pr, at: time.ms, id: pr * 10 });
      next += 6 * MINUTE;
    }
    for (const m of merges) {
      if (m.rerunAt === undefined && h.reruns.includes(m.id)) m.rerunAt = time.ms;
      const pin =
        m.rerunAt !== undefined
          ? job(m.id + 1, m.pr, "pin", time.ms - m.rerunAt >= 10 * MINUTE ? "failure" : null, m.sha)
          : job(m.id, m.pr, "pin", time.ms - m.at >= 10 * MINUTE ? "failure" : null, m.sha);
      h.runs.set(m.sha, [pin, job(m.id + 5, m.pr + 50000, "e2e", time.ms - m.at >= 20 * MINUTE ? "success" : null, m.sha)]);
    }
    h.runs.set("main", h.runs.get(merges.at(-1)!.sha)!);
    await pass(time, [a], 1);
    if (firstOrderMin === undefined && (await orders(a)).length > 0) {
      firstOrderMin = Math.round((time.ms - start) / MINUTE);
      break;
    }
  }
  expect(await orders(a)).toHaveLength(1);
  expect(h.reruns.length).toBeLessThanOrEqual(3);
  expect(firstOrderMin).toBeLessThanOrEqual(40);
});

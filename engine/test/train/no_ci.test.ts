// Whether any CI runs on a PR nothing reported on (src/train/no_ci.ts), read from GitHub's API as a local stand-in
// answers it: its workflow files, required checks, rules, pushes and events. What GitHub doesn't tell for sure is CI.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { ownNumber } from "fleetd/shared/git_host";
import type { CheckRun } from "fleetd/hub/train/checks";
import { Conditional, Github, Tally } from "../../src/github/client.ts";
import type { Instance } from "../../src/instance.ts";
import { afterMergeGithub, reportedOn, trainGithub } from "../../src/train/github.ts";
import type { Pull } from "../../src/train/host.ts";
import { goneChecks, lastCheck, writerWithoutCi } from "../../src/train/no_ci.ts";
import { fastOf, judge } from "../../src/train/settings.ts";
import { directCi, passed } from "../../src/train/own_checks.ts";
import { stalled, stallWhy } from "../../src/train/stall.ts";
import { ruledRuns } from "../../src/train/ruled.ts";
import { jobViewer } from "../../src/sees.ts";
import { viewing } from "../../src/viewer.ts";
import { instance, type TestDb, team, startPair, stopCluster } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
let late = 0;
const clock = { now: () => NOW + late };
const REPO = "/repos/acme/web";
const [TIP, HEAD, WAS, FORK] = ["1", "2", "3", "4"].map((c) => c.repeat(40)) as [string, string, string, string];
const iso = (ms: number) => new Date(ms).toISOString();
const PULL: Pull = { number: 2, state: "open", merged: false, draft: false, title: "PR 2", node_id: "PR_2", mergeable_state: "clean", created_at: iso(NOW - 60 * 60_000), head: { ref: "b2", sha: HEAD, repo: { full_name: "acme/web" } }, base: { ref: "main" } };

/** GitHub's answers by path (with its query, when that decides); a string is a file's text, none is a 404. */
type Answers = Record<string, unknown>;
let answers: Answers = {};
const asked: string[] = [];
class Refusal {
  constructor(readonly status: number, readonly message: string) {}
}
/** The workflow files at `at` (`<ref>:.github/workflows`), as GraphQL gives the folder and texts `workflow` puts in the answers. */
function workflowsAnswer(at: string | undefined): Response {
  if (at === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
  const ref = at.slice(0, at.indexOf(":"));
  const dir = `${REPO}/contents/.github/workflows`;
  asked.push(dir);
  const of = (path: string) => answers[`${path}?ref=${ref}`] ?? answers[path];
  const list = of(dir);
  if (list instanceof Refusal) return Response.json({ message: list.message }, { status: list.status });
  const entry = ({ path }: { path: string }) => {
    const text = of(`${REPO}/contents/${path}`);
    return { name: path.split("/").at(-1), type: "blob", mode: 0o100644, object: { text: typeof text === "string" ? text : null, isTruncated: false } };
  };
  return Response.json({ data: { repository: { object: list === undefined ? null : { entries: (list as { path: string }[]).map(entry) } } } });
}
let server: ReturnType<typeof Bun.serve>;
let db: TestDb;
let one: Instance;
let two: Instance;
let workspace: string;
beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/graphql") return workflowsAnswer(((await request.json()) as { variables: { at?: string } }).variables.at);
      const path = decodeURIComponent(url.pathname);
      const ref = url.searchParams.get("ref");
      asked.push(path);
      const found = answers[`${path}?ref=${ref}`] ?? answers[path];
      if (found === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
      if (found instanceof Refusal) return Response.json({ message: found.message }, { status: found.status });
      return typeof found === "string" ? new Response(found, { headers: { "content-type": "application/vnd.github.raw" } }) : Response.json(found);
    },
  });
  ({ db, one, two } = await startPair({ clock }));
  workspace = await team(db, "reads");
});
afterAll(async () => {
  await stopCluster(db, one, two);
  server.stop(true);
});

const open = async () => ({
  github: new Github({ api: server.url.origin, web: server.url.origin }, { clock, sleep: async () => {}, team: "t1", kept: new Conditional(), tally: new Tally(() => {}) }),
  auth: { bearer: "ghs_one" },
});
const github = trainGithub(open);

const JOBS = "jobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n";
/** One workflow file, `on` as given, on the PR's head and its base (or at `ref` alone). */
const workflow = (on: string, name = "ci.yml", ref?: string): Answers => {
  const at = ref === undefined ? "" : `?ref=${ref}`;
  const dir = `${REPO}/contents/.github/workflows`;
  return { [`${dir}${at}`]: [{ type: "file", path: `.github/workflows/${name}` }], [`${dir}/${name}${at}`]: `on: ${on}\n${JOBS}` };
};
const checks = (sha: string, runs: unknown[], statuses: unknown[] = []): Answers => ({
  [`${REPO}/commits/${sha}/check-runs`]: { total_count: runs.length, check_runs: runs },
  [`${REPO}/commits/${sha}/status`]: { statuses },
});
/** A repo that only deploys pushes to main: GitHub Actions' runs are on main alone. */
const quiet = (): Answers => ({
  [`${REPO}/git/ref/heads/main`]: { object: { sha: TIP } },
  [`${REPO}/actions/workflows`]: { total_count: 1, workflows: [{ path: ".github/workflows/ci.yml", state: "active" }] },
  [`${REPO}/rules/branches/main`]: [],
  [`${REPO}/commits`]: [{ sha: TIP }],
  [`${REPO}/pulls`]: [PULL],
  [`${REPO}/compare/${TIP}...${HEAD}`]: { merge_base_commit: { sha: TIP } },
  [`${REPO}/pulls/2/files`]: [{ filename: "src/a.ts", status: "modified" }],
  [`${REPO}/activity`]: [{ before: WAS, after: HEAD, timestamp: iso(NOW - 60_000) }],
  [`${REPO}/issues/2/events`]: [],
  ...checks(HEAD, []),
  ...checks(WAS, []),
  ...checks(TIP, [{ id: 1, name: "deploy", status: "completed", conclusion: "success", app: { slug: "github-actions" } }]),
  ...workflow("{ push: { branches: [main] } }"),
});
const OLD = "5".repeat(40);
/** As once the 10 minutes the checks a base requires are kept are over (src/train/github.ts `REQUIRED_TTL_MS`). */
const readAgain = (t: string) => db.admin`delete from github_reads where team_id = ${t}`;
let teams = 0;
/** Whether no CI runs on the PR, as a team of its own reads it: the quiet repo, with `more` over it. */
async function none(more: Answers = {}, pull: Pull = PULL, main = true, of?: string, fresh = false): Promise<boolean> {
  answers = { ...quiet(), ...more };
  const t = of ?? (await team(db, `n${++teams}`));
  if (main) await db.admin`insert into train_main_ci (team_id, repo, base) values (${t}, 'acme/web', 'main') on conflict do nothing`;
  return (await goneChecks(github, one.service, t, "acme/web", pull, [WAS], fresh)) !== undefined;
}

test("no CI runs on a PR: its repo has no workflow, or none of them runs on it", async () => {
  expect(await none()).toBe(true);
  expect(await none({ [`${REPO}/contents/.github/workflows`]: undefined })).toBe(true);
  expect(await none(workflow("{ pull_request: { branches: [release] } }"))).toBe(true);
  expect(await none(workflow("{ pull_request: { paths: ['docs/**'] } }"))).toBe(true);
  expect(await none(workflow("{ pull_request: { types: [labeled] } }"))).toBe(true);
  // One that would run, switched off in the repo's Actions settings.
  expect(await none({ ...workflow("pull_request"), [`${REPO}/actions/workflows`]: { total_count: 1, workflows: [{ path: ".github/workflows/ci.yml", state: "disabled_manually" }] } })).toBe(true);
  // A private repo on a free plan has no rules: none is required. Code Quality's rule does nothing where it is off.
  expect(await none({ [`${REPO}/rules/branches/main`]: new Refusal(403, "Upgrade to GitHub Pro or make this repository public to enable this feature.") })).toBe(true);
  expect(await none({ [`${REPO}/rules/branches/main`]: [{ type: "code_quality" }, { type: "pull_request" }] })).toBe(true);
});

test("CI runs on a PR nothing reported on yet: a workflow, a required check, a rule, the repo's own file or another provider says so", async () => {
  expect(await none(workflow("pull_request"))).toBe(false);
  expect(await none(workflow("push"))).toBe(false);
  expect(await none(workflow("{ pull_request: { paths: ['src/**'] } }"))).toBe(false);
  // Only the PR's own head has it.
  expect(await none(workflow("pull_request", "new.yml", HEAD))).toBe(false);
  // The label was put on since the push, or the PR was opened with its head.
  expect(await none({ ...workflow("{ pull_request: { types: [labeled] } }"), [`${REPO}/issues/2/events`]: [{ event: "labeled", created_at: iso(NOW - 30_000) }] })).toBe(false);
  expect(await none(workflow("{ pull_request: { types: [opened] } }"), { ...PULL, created_at: iso(NOW - 60_000) })).toBe(false);
  expect(await none({ [`${REPO}/rules/branches/main`]: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "test" }] } }] })).toBe(false);
  for (const type of ["workflows", "code_scanning"]) expect(await none({ [`${REPO}/rules/branches/main`]: [{ type }] })).toBe(false);
  expect(await none({ [`${REPO}/rules/branches/main`]: [{ type: "code_quality" }], [`${REPO}/actions/workflows`]: { total_count: 1, workflows: [{ path: "dynamic/github-code-quality/codeql", state: "active" }] } })).toBe(false);
  const file = JSON.stringify({ fastChecks: ["smoke"] });
  expect(await none({ [`${REPO}/contents/.fleetd/train.json`]: { type: "file", encoding: "base64", size: file.length, content: Buffer.from(file).toString("base64") } })).toBe(false);
  // Classic protection, which GitHub's own endpoint for it refuses the App: the branch names the check.
  const classic = `${REPO}/branches/main/protection/required_status_checks`;
  const denied = new Refusal(403, "Resource not accessible by integration");
  const branch = (contexts: string[]) => ({ [classic]: denied, [`${REPO}/branches/main`]: { protected: true, protection: { required_status_checks: { contexts } } } });
  expect(await none(branch(["smoke"]))).toBe(false);
  expect(await none(branch([]))).toBe(true);
  expect(await none({ [classic]: denied, [`${REPO}/branches/main`]: { protected: false } })).toBe(true);
  for (const more of [{}, { [`${REPO}/branches/main`]: { protected: true } }]) expect(await none({ [classic]: denied, ...more })).toBe(false);
  // What its rulesets name is known while the classic side can't be read, and known not to be all: only the train's own isn't "none".
  for (const context of ["fleetd/train", "smoke"]) {
    const rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context }] } }];
    const unread = { [`${REPO}/rules/branches/main`]: rules, [classic]: denied, [`${REPO}/branches/main`]: { protected: true, protection: { enabled: true } } };
    expect(await none(unread)).toBe(false);
    expect(await github.required(one.service, workspace, "acme/web", "main")).toEqual({ names: [context], complete: false });
  }
  // CircleCI on an earlier head of the PR, or on main; anything at all on its head.
  for (const sha of [WAS, TIP]) expect(await none(checks(sha, [], [{ context: "ci/circleci", state: "success" }]))).toBe(false);
  expect(await none(checks(HEAD, [{ id: 1, name: "test", status: "queued", conclusion: null, app: { slug: "github-actions" } }]))).toBe(false);
});

test("writers use their own push branch and skip host reads for known requirements", async () => {
  const t = await team(db, "writers");
  answers = quiet();
  const read = await writerWithoutCi(github, one.service, t, "acme/web", "main");
  expect(read?.("fleetd/fix")).toBe(true);
  expect(read?.("main")).toBe(false);
  answers = { ...quiet(), [`${REPO}/branches/main/protection/required_status_checks`]: { contexts: ["build"] } };
  await readAgain(t);
  await github.required(two.service, t, "acme/web", "main");
  asked.length = 0;
  expect(await writerWithoutCi(github, one.service, t, "acme/web", "main")).toBeUndefined();
  expect(await writerWithoutCi(github, two.service, t, "acme/web", "main")).toBeUndefined();
  expect(asked).toHaveLength(0);
});

test("writers keep CI rules for uncertain path filters, external PR checks and failed reads", async () => {
  for (const extra of [
    workflow("{ pull_request: { paths: ['src/**'] } }"),
    checks(HEAD, [], [{ context: "ci/external", state: "pending" }]),
    { [`${REPO}/actions/workflows`]: new Refusal(403, "denied") },
    { [`${REPO}/commits`]: new Refusal(403, "denied") },
  ]) {
    answers = { ...quiet(), ...extra };
    const t = await team(db, `writer${++teams}`);
    expect(await writerWithoutCi(github, one.service, t, "acme/web", "main")).toBeUndefined();
  }
});

test("the last look at a landing commit sees a requirement added since CI went green", async () => {
  const t = await team(db, "landing");
  const required = (fresh = false) => github.required(one.service, t, "acme/web", "main", fresh);
  const classic = `${REPO}/branches/main/protection/required_status_checks`;
  answers = { [classic]: { contexts: [] }, [`${REPO}/rules/branches/main`]: [] };
  expect(await required()).toEqual({ names: [], complete: true });
  answers[classic] = { contexts: ["test"] };
  expect(await required()).toEqual({ names: [], complete: true });
  expect(await required(true)).toEqual({ names: ["test"], complete: true });
});

test("another instance still waits for each unread source, and only a fresh answer clears its checks", async () => {
  const t = await team(db, "partial");
  const classic = `${REPO}/branches/main/protection/required_status_checks`;
  const rules = `${REPO}/rules/branches/main`;
  const file = `${REPO}/contents/.fleetd/train.json`;
  const denied = new Refusal(403, "Resource not accessible by integration");
  const rule = (context: string) => [{ type: "required_status_checks", parameters: { required_status_checks: [{ context }] } }];
  const text = JSON.stringify({ fastChecks: ["smoke"], afterMerge: ["late"] });
  answers = { [classic]: { contexts: ["build"] }, [rules]: rule("old"), [file]: { type: "file", encoding: "base64", size: text.length, content: Buffer.from(text).toString("base64") } };
  answers[`${REPO}/actions/workflows`] = { workflows: [{ name: "CI", path: ".github/workflows/ci.yml", state: "active" }] };
  await github.ciRules(one.service, t, "acme/web", "main");
  const initial = await fastOf(github, one.service, t, "acme/web", "main");
  expect(initial.fast?.set.slice().sort()).toEqual(["build", "old", "smoke"]);
  await db.admin`delete from train_files where team_id = ${t}`;
  await readAgain(t);
  answers = { [classic]: denied, [rules]: rule("test"), [file]: denied };
  const partial = await fastOf(github, two.service, t, "acme/web", "main");
  expect(partial.fast).toBeUndefined();
  expect(partial.required.complete).toBe(false);
  const green: CheckRun = { id: 1, name: "test", status: "completed", conclusion: "success" };
  const judged = judge([green], [], partial.fast, partial.required, partial.settings, ["smoke"]);
  expect(judged.unreported.sort()).toEqual(["build", "smoke"]);
  expect(judged.read.kind).toBe("pending");
  // A malformed list must not be stored as an empty ruleset.
  answers = { [classic]: denied, [rules]: {} };
  await expect(github.required(one.service, t, "acme/web", "main")).rejects.toThrow("omitted");
  const [stored] = await db.admin`select config::jsonb as config from train_base_configs where team_id = ${t}`;
  expect(stored?.config).toMatchObject({ workflows: ["CI"], gates: { ruled: false }, ruleChecks: ["test"], classicChecks: ["build"] });
  answers = { [classic]: { contexts: [] }, [rules]: denied };
  expect(await github.required(one.service, t, "acme/web", "main")).toEqual({ complete: false, names: ["test"] });
  expect(await github.required(one.service, await team(db, "separate"), "acme/web", "main")).toEqual({ complete: false, names: [] });
  expect(await github.required(one.service, t, "acme/web", "other")).toEqual({ complete: false, names: [] });
  answers = { [classic]: { contexts: [] }, [rules]: [] };
  const cleared = await fastOf(github, one.service, t, "acme/web", "main");
  expect(cleared.fast?.set).toEqual([]);
  await db.admin`delete from teams where team_id = ${t}`;
  expect(await db.admin`select * from train_base_configs where team_id = ${t}`).toHaveLength(0);
});

test("a failed refresh still saves the source that answered for the next instance", async () => {
  const t = await team(db, "retry");
  const rules = `${REPO}/rules/branches/main`;
  const classic = `${REPO}/branches/main/protection/required_status_checks`;
  const down = new Refusal(502, "temporarily unavailable");
  const denied = new Refusal(403, "Resource not accessible by integration");
  answers = { [rules]: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "unit" }] } }], [classic]: down };
  await expect(github.required(one.service, t, "acme/web", "main")).rejects.toThrow();
  answers = { [rules]: down, [classic]: { contexts: ["lint"] } };
  await expect(github.required(one.service, t, "acme/web", "main")).rejects.toThrow();
  answers = { [rules]: denied, [classic]: denied };
  expect(await github.required(two.service, t, "acme/web", "main")).toEqual({ complete: false, names: ["unit", "lint"] });
});

test("what GitHub doesn't tell is CI: an unread workflow, a failed read, a list cut short, a default branch not known", async () => {
  expect(await none({ ...workflow("{ push: { branches: [main] } }"), [`${REPO}/contents/.github/workflows/ci.yml`]: "x".repeat(600 * 1024) })).toBe(false);
  expect(await none({ [`${REPO}/contents/.github/workflows/ci.yml`]: "on: [push\n" })).toBe(false);
  for (const path of ["actions/workflows", "rules/branches/main", "contents/.github/workflows", "commits", `commits/${WAS}/check-runs`]) {
    expect(await none({ [`${REPO}/${path}`]: new Refusal(403, "Resource not accessible by integration") })).toBe(false);
  }
  // A path filter against a PR whose files GitHub may not list whole; an activity filter with the push not listed.
  expect(await none({ ...workflow("{ pull_request: { paths: ['docs/**'] } }"), [`${REPO}/pulls/2/files`]: undefined })).toBe(false);
  expect(await none({ ...workflow("{ pull_request: { types: [labeled] } }"), [`${REPO}/activity`]: [] })).toBe(false);
  expect(await none({}, PULL, false)).toBe(false);
});

test("a push workflow's `paths` is read from what the push changed: the files that differ, not those the base brought both sides", async () => {
  const on = workflow("{ push: { paths: ['docs/**'] } }");
  const side = (files: unknown[]) => ({ files });
  const compared = (after: unknown[], before: unknown[]) => ({ ...on, [`${REPO}/compare/${WAS}...${HEAD}`]: side(after), [`${REPO}/compare/${HEAD}...${WAS}`]: side(before) });
  expect(await none(compared([{ filename: "src/a.ts", status: "modified", sha: "a1" }], []))).toBe(true);
  expect(await none(compared([{ filename: "docs/a.md", status: "modified", sha: "a1" }], []))).toBe(false);
  // A rebase: both sides changed it since their merge base, to the same blob, or not.
  const doc = (sha: string) => ({ filename: "docs/a.md", status: "modified", sha });
  expect(await none(compared([doc("a1")], [doc("a1")]))).toBe(true);
  expect(await none(compared([doc("a1")], [doc("a2")]))).toBe(false);
  // Renamed out of docs/.
  expect(await none(compared([{ filename: "src/a.md", previous_filename: "docs/a.md", status: "renamed", sha: "a1" }], []))).toBe(false);
  // GitHub lists 300 files at most: as many may be cut.
  expect(await none(compared(Array.from({ length: 300 }, (_, i) => ({ filename: `src/${i}.ts`, status: "modified", sha: "a1" })), []))).toBe(false);
  // The push that made the branch: since the parent of its first commit, unless a merge is among them.
  const made = (parents: { sha: string }[]) => ({
    ...on,
    [`${REPO}/activity`]: [{ before: "0".repeat(40), after: HEAD, timestamp: iso(NOW - 60_000) }],
    [`${REPO}/compare/main...${HEAD}`]: { commits: [{ parents }], total_commits: 1 },
    [`${REPO}/compare/${FORK}...${HEAD}`]: side([{ filename: "src/a.ts", status: "modified", sha: "a1" }]),
  });
  expect(await none(made([{ sha: FORK }]))).toBe(true);
  expect(await none(made([{ sha: FORK }, { sha: TIP }]))).toBe(false);
});

test("only optional skips wait two minutes from the last report, or its first observation", async () => {
  const t = await team(db, "direct-skips");
  const skip = { id: 1, name: "test", head_sha: HEAD, status: "completed", conclusion: "skipped" };
  const read = async (...runs: CheckRun[]) => {
    answers = { ...quiet(), ...checks(HEAD, runs), [`${REPO}/commits/${HEAD}/status`]: { sha: HEAD, statuses: [] } };
    // As the train's own step asks, which sees every bot: the first observation is written down with the change.
    return (await viewing(jobViewer("train.step", one.service.registry.jobs.get("train.step")!, undefined),
      () => directCi(github, one.service, t, "acme/web", "main", HEAD, undefined, "X1"))).read;
  };
  const first = { ...skip, completed_at: iso(NOW - 120_000) };
  const last = { ...skip, id: 2, started_at: first.completed_at, completed_at: iso(NOW - 119_999) };
  expect((await read(first, last)).kind).toBe("pending");
  expect((await read(first, { ...last, conclusion: null, status: "queued" })).kind).toBe("pending");
  expect((await read(first, { ...last, conclusion: "success" })).kind).toBe("green");
  expect((await read(skip)).kind).toBe("pending");
  try {
    late = 1;
    expect((await read(first, last)).kind).toBe("red");
    late = 120_000;
    expect(await read(skip)).toMatchObject({ kind: "red", runs: [{ name: "test (skipped)" }] });
    expect((await read(skip, { ...skip, id: 2 })).kind).toBe("pending");
  } finally {
    late = 0;
  }
});

test("a required skipped scan takes priority over a cancelled or failed build", async () => {
  const t = await team(db, "scan-skipped");
  const scan = { id: 2, name: "CodeQL", app: { slug: "github-advanced-security" }, status: "completed", conclusion: "skipped", head_sha: HEAD };
  for (const conclusion of ["success", "cancelled", "failure", null]) {
    const build = { id: 1, name: "build", head_sha: HEAD, status: conclusion ? "completed" : "in_progress", conclusion };
    answers = {
      ...quiet(), ...checks(HEAD, [build, scan]),
      [`${REPO}/commits/${HEAD}/status`]: { sha: HEAD, statuses: [] },
      [`${REPO}/branches/main/protection/required_status_checks`]: { contexts: ["build"] },
      [`${REPO}/rules/branches/main`]: [{ type: "code_scanning", parameters: { code_scanning_tools: [{ tool: "CodeQL" }] } }],
    };
    const { read } = await directCi(github, one.service, t, "acme/web", "main", HEAD, undefined, "X1");
    expect(read).toMatchObject({ kind: "red", runs: [{ name: "CodeQL (skipped)", conclusion: "skipped" }] });
  }
});

test("a merged PR identifies the configured App by its bot user id", async () => {
  const host = trainGithub(open, 12345, "fleetd");
  const pull = { ...PULL, merged: true, merged_by: { login: "fleetd[bot]", type: "Bot", id: 42 } };
  answers = { [`${REPO}/pulls/2`]: pull, "/users/fleetd[bot]": { id: 42 } };
  expect((await host.pull(one.service, workspace, "acme/web", 2)).trainBotId).toBe(42);
  delete answers["/users/fleetd[bot]"];
  expect((await host.pull(one.service, workspace, "acme/web", 2)).trainBotId).toBeUndefined();
});

test("only the configured App's own train status can wait until after CI", async () => {
  const host = trainGithub(open, 12345);
  const t = await team(db, "train-status");
  const build = { id: 1, name: "build", head_sha: HEAD, status: "completed", conclusion: "success", app: { id: 15368 } };
  const context = "fleetd/train";
  const run = { ...build, id: 2, name: context };
  const ready = async (appId: number, runs: CheckRun[], statuses: unknown[] = []) => {
    answers = {
      ...quiet(), ...checks(HEAD, runs),
      [`${REPO}/commits/${HEAD}/status`]: { sha: HEAD, statuses },
      [`${REPO}/branches/main/protection/required_status_checks`]: { checks: [{ context: "build" }, { context, app_id: appId }] },
    };
    return passed(host, one.service, t, "acme/web", ownNumber(1), "main", HEAD);
  };
  expect(await ready(12345, [build])).toBe(true);
  expect((await directCi(host, one.service, t, "acme/web", "main", HEAD, undefined, "X1")).read.kind).toBe("green");
  expect(await ready(12345, [build], [{ context, state: "success" }])).toBe(true);
  expect(await ready(12345, [build, { ...run, conclusion: "failure" }])).toBe(false);
  expect(await ready(15368, [])).toBe(false);
  expect((await directCi(host, one.service, t, "acme/web", "main", HEAD, undefined, "X1")).read.kind).toBe("pending");
  expect(await ready(15368, [build], [{ context, state: "success" }])).toBe(false);
  expect(await ready(15368, [build, run])).toBe(true);
  expect(await ready(15368, [build, { ...run, app: { id: 12345 } }])).toBe(false);
});

test("a status without a verifiable App cannot stand in for a pinned check", async () => {
  const t = await team(db, "pinned-status");
  const context = "external-ci";
  answers = {
    ...quiet(),
    [`${REPO}/commits/${HEAD}/status`]: { sha: HEAD, statuses: [{ context, state: "success", creator: { login: "ci[bot]" } }] },
    [`${REPO}/rules/branches/main`]: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context, integration_id: 12345 }] } }],
  };
  const poll = (...runs: CheckRun[]) => {
    answers[`${REPO}/commits/${HEAD}/check-runs`] = { total_count: runs.length, check_runs: runs };
    return directCi(github, one.service, t, "acme/web", "main", HEAD, undefined, "X1");
  };
  const prepare = { id: 1, name: "prepare", app: { id: 12345 }, status: "in_progress", head_sha: HEAD };
  expect((await poll(prepare)).read.kind).toBe("pending");
  const done = { ...prepare, status: "completed", conclusion: "success" };
  const waiting = await poll(done);
  expect(waiting.read.kind).toBe("pending");
  const timeout = stalled(waiting, NOW, NOW + 45 * MIN);
  expect(timeout && stallWhy(timeout)).toContain("external-ci from App 12345 (GitHub does not identify the App behind the commit status)");
  expect((await poll(done, { ...done, id: 2, name: context })).read.kind).toBe("green");
});

test("the final direct check enforces the required App and the repo's current fast checks", async () => {
  const branch = `${REPO}/branches/main`;
  const classic = `${branch}/protection/required_status_checks`;
  const protection = { contexts: ["build"], checks: [{ context: "build", app_id: 15368 }] };
  const rule = { type: "required_status_checks", parameters: { required_status_checks: [{ context: "build", integration_id: 15368 }] } };
  const build = { id: 1, name: "build", head_sha: HEAD, status: "completed", conclusion: "success", app: { id: 15368 } };
  const t = await team(db, "direct-gates");
  const ready = (runs: unknown[], statuses: unknown[] = []) => {
    Object.assign(answers, checks(HEAD, runs), { [`${REPO}/commits/${HEAD}/status`]: { sha: HEAD, statuses } });
    return passed(github, one.service, t, "acme/web", ownNumber(1), "main", HEAD);
  };
  for (const source of [
    { [`${REPO}/rules/branches/main`]: [rule] },
    { [classic]: protection },
    { [classic]: new Refusal(403, "Forbidden"), [branch]: { protected: true, protection: { required_status_checks: protection } } },
  ]) {
    answers = { ...quiet(), ...source };
    expect(await ready([{ ...build, app: { id: 12345 } }])).toBe(false);
    expect(await ready([], [{ context: "build", state: "success" }])).toBe(false);
    expect(await ready([build])).toBe(true);
  }
  const file = JSON.stringify({ fastChecks: ["lint"] });
  answers[`${REPO}/contents/.fleetd/train.json`] = { type: "file", encoding: "base64", size: file.length, content: Buffer.from(file).toString("base64") };
  const lint = { ...build, id: 2, name: "lint" };
  expect(await ready([build, lint])).toBe(true);
  expect(await ready([build, { ...lint, conclusion: "failure" }])).toBe(false);
  expect(await ready([build, { ...lint, status: "in_progress", conclusion: null }])).toBe(false);
  expect(await ready([build])).toBe(false);
});

test("what a base's rules wait for on a green head: the organization's workflow and the scan themselves, passed", async () => {
  const org = (id: number, repository_id: number) => ({ path: ".github/workflows/org.yml", repository_id, id });
  const ran = (id: number, conclusion: string, more: object = {}) => ({ id, event: "pull_request", workflow_id: id, path: ".github/workflows/org.yml", workflow_url: `https://api.github.com/repos/acme/web/actions/required_workflows/${id}`, status: "completed", conclusion, ...more });
  const check = (name: string, conclusion: string, app: string, run = 0): CheckRun => ({ id: 1, name, status: "completed", conclusion, app: { slug: app }, html_url: `https://github.com/acme/web/actions/runs/${run}/job/1` });
  const read = async (rules: unknown, runs: unknown[], shown: CheckRun[] = [check("preview", "success", "vercel")], direct = false) => {
    answers = { ...quiet(), [`${REPO}/rules/branches/main`]: rules, [`${REPO}/actions/runs`]: { total_count: runs.length, workflow_runs: runs } };
    const r = await ruledRuns(github, one.service, workspace, "acme/web", "main", HEAD, shown, direct);
    return [r.read.kind, r.missing] as const;
  };
  const workflows = (...list: object[]) => [{ type: "workflows", parameters: { workflows: list } }];
  const missing = [".github/workflows/org.yml (a required workflow)"];
  expect(await read([], [])).toEqual(["none", []]);
  expect(await read(workflows(org(1, 7)), [])).toEqual(["none", missing]);
  expect(await read(workflows(org(1, 7)), [ran(5, "success")])).toEqual(["none", []]);
  expect(await read(workflows(org(1, 7)), [ran(5, "success", { workflow_url: "https://api.github.com/repos/acme/web/actions/workflows/5" })])).toEqual(["none", missing]);
  expect(await read(workflows(org(1, 7)), [ran(5, "skipped")])).toEqual(["none", []]);
  expect(await read(workflows(org(1, 7)), [ran(5, "skipped")], [], true)).toEqual(["red", missing]);
  // Two repos' workflows of one path are two; a newer run of one counts over its older.
  expect(await read(workflows(org(1, 7), org(2, 8)), [ran(5, "success")])).toEqual(["none", missing]);
  expect(await read(workflows(org(1, 7)), [ran(5, "success", { workflow_id: 3 }), ran(6, "failure", { workflow_id: 3 })], [check("org", "failure", "github-actions", 6)])).toEqual(["red", missing]);
  const scan = [{ type: "code_scanning", parameters: { code_scanning_tools: [{ tool: "CodeQL" }] } }];
  expect(await read(scan, [], [check("CodeQL", "success", "vercel")])).toEqual(["none", ["CodeQL (a required scan)"]]);
  expect(await read(scan, [], [check("CodeQL", "success", "github-advanced-security")])).toEqual(["green", []]);
  const skipped = check("CodeQL", "skipped", "github-advanced-security");
  expect(await read(scan, [], [skipped])).toEqual(["green", []]);
  expect(await read(scan, [], [skipped], true)).toEqual(["red", []]);
  expect((await ruledRuns(github, one.service, workspace, "acme/web", "main", HEAD, [skipped], true)).read)
    .toMatchObject({ kind: "red", runs: [{ name: "CodeQL (skipped)" }] });
  // Rules GitHub doesn't give, or in a shape fleetd doesn't know, are waited for.
  expect(await read(new Refusal(403, "Resource not accessible by integration"), [])).toEqual(["none", ["what the rules of main wait for (GitHub didn't say)"]]);
  expect(await read([{ type: "workflows" }], [])).toEqual(["none", ["a run the rules of main require"]]);
});

const MIN = 60_000;
const Y = "7".repeat(40);
const vercelAt = (sha: string, ago: number) => checks(sha, [], [{ context: "Vercel", state: "success", target_url: "https://vercel.com/acme/web/1", updated_at: iso(NOW - ago * MIN) }]);
const push = (branch: string, after: string, ago: number, before = WAS) => ({ ref: `refs/heads/${branch}`, before, after, timestamp: iso(NOW - ago * MIN) });
/** Another PR as GitHub lists it, open since its push `ago` minutes ago. */
const other = (number: number, sha: string, ago: number, more: object = {}) => ({ number, draft: false, created_at: iso(NOW - ago * MIN), updated_at: iso(NOW - ago * MIN), closed_at: null, head: { ref: `b${number}`, sha, repo: { full_name: "acme/web" } }, ...more });
/** PR 2 opened with its head, pushed `head` minutes ago; Vercel last reported two hours ago on PR 4, and not on PR 3, pushed an hour ago. */
const vercel = (head = 20): Answers => ({
  ...vercelAt(OLD, 120),
  ...checks(Y, []),
  [`${REPO}/pulls`]: [pull(head), other(3, Y, 60), other(4, OLD, 121)],
  [`${REPO}/activity?ref=refs/heads/b2`]: [push("b2", HEAD, head)],
  [`${REPO}/activity?ref=null`]: [push("b2", HEAD, head), push("b3", Y, 60), push("b4", OLD, 121)],
  [`${REPO}/issues/3/events`]: [],
});
const pull = (head: number): Pull => ({ ...PULL, created_at: iso(NOW - head * MIN) });

test("a provider silent on two pull request heads after its last report, each for 15 minutes, is gone; one that is late or silent on one is waited for", async () => {
  expect(await none(vercel(), pull(20))).toBe(true);
  // Late: this head is 14 minutes old.
  expect(await none(vercel(14), pull(14))).toBe(false);
  // Silent on this head alone, and on main, where it may never run.
  const alone = { ...vercel(), [`${REPO}/pulls`]: [pull(20), other(4, OLD, 121)] };
  expect(await none(alone, pull(20))).toBe(false);
  expect(await none({ ...alone, [`${REPO}/activity?ref=null`]: [push("b2", HEAD, 20), push("main", TIP, 60), push("b4", OLD, 121)] }, pull(20))).toBe(false);
  // It reported on the other PR's head too.
  expect(await none({ ...vercel(), ...vercelAt(Y, 59) }, pull(20))).toBe(false);
  // What GitHub doesn't tell: a head's statuses, the PRs, the pushes, what happened to a PR that counts.
  for (const path of [`/commits/${Y}/status`, "/pulls", "/activity?ref=null", "/issues/3/events", "/issues/2/events"]) {
    expect(await none({ ...vercel(), [`${REPO}${path}`]: new Refusal(403, "Resource not accessible by integration") }, pull(20))).toBe(false);
  }
  // Where no push is listed, no provider is ever gone.
  expect(await none({ ...vercel(), ...vercelAt(TIP, 120), [`${REPO}/activity?ref=null`]: [] }, pull(20))).toBe(false);
});

test("a hundred removed branches hide every push: a first silent head waits, by a report read before and with none known", async () => {
  const removed = { [`${REPO}/activity?ref=refs/heads/b2`]: [push("b2", HEAD, 20)], [`${REPO}/activity?ref=null`]: Array.from({ length: 100 }, (_, i) => ({ ref: `refs/heads/old${i}`, before: WAS, after: "0".repeat(40), timestamp: iso(NOW - 5 * MIN) })) };
  const t = await team(db, `n${++teams}`);
  answers = checks(Y, [], [{ context: "preview", state: "success", updated_at: iso(NOW - 60 * MIN) }]);
  await github.checks(one.service, t, "acme/web", Y);
  expect(reportedOn(one.service, t, "acme/web").size).toBe(1);
  const only = { ...removed, [`${REPO}/pulls`]: [pull(20)] };
  expect(await none(only, pull(20), true, t, true)).toBe(false);
  expect(await none(only, pull(20))).toBe(false);
  expect(await none({ ...only, [`${REPO}/activity?ref=null`]: [push("b2", HEAD, 20)] }, pull(20))).toBe(true);
});

test("a pull request waits while any answer that would show its CI is missing: refused, not found, moved, or of another shape", async () => {
  const gone = vercel();
  const never = { [`${REPO}/pulls`]: [pull(20)], [`${REPO}/activity?ref=refs/heads/b2`]: [push("b2", HEAD, 20)], [`${REPO}/activity?ref=null`]: [push("b2", HEAD, 20)] };
  for (const repo of [gone, never]) expect(await none(repo, pull(20), true, undefined, true)).toBe(true);
  // An empty list of pushes is whole, as a repo may have had none in years: it only says that no provider is gone.
  const refused = [new Refusal(403, "Resource not accessible by integration"), new Refusal(404, "Not Found"), new Refusal(301, "Moved Permanently")];
  const lists = ["/activity?ref=null", "/activity?ref=refs/heads/b2", "/pulls", "/commits"];
  const reads = [...lists, `/commits/${HEAD}/check-runs`, `/commits/${HEAD}/status`, `/commits/${TIP}/check-runs`, `/commits/${TIP}/status`, `/commits/${WAS}/status`, "/git/ref/heads/main", "/rules/branches/main", "/actions/workflows"];
  const wrong = async (repo: Answers, path: string, answer: unknown) => ({ path, answer, merges: await none({ ...repo, [`${REPO}${path}`]: answer }, pull(20), true, undefined, true) });
  const all: [Answers, string, unknown][] = [gone, never].flatMap((repo) => reads.flatMap((path) => [...refused, {}, ...(lists.includes(path) && (repo === gone || !path.startsWith("/activity")) ? [[]] : [])].map((answer): [Answers, string, unknown] => [repo, path, answer])));
  for (const answer of [...refused, {}]) all.push([gone, "/issues/3/events", answer], [gone, "/issues/2/events", answer]);
  for (const answer of refused) all.push([never, "/contents/.github/workflows/ci.yml", answer]);
  for (const [repo, path, answer] of all) expect(await wrong(repo, path, answer)).toEqual({ path, answer, merges: false });
  // Renamed: the pull requests name the repo as it is called now, so none of their heads counts as silent.
  const now = { full_name: "acme/site" };
  const renamed = { ...gone, [`${REPO}/pulls`]: (gone[`${REPO}/pulls`] as Pull[]).map((p) => ({ ...p, head: { ...p.head, repo: now } })) };
  expect(await none(renamed, { ...pull(20), head: { ...pull(20).head, repo: now } })).toBe(false);
});

test("a commit with a hundred checks may have more: a pull request waits at each look, also when that commit is a day old", async () => {
  const jobs = Array.from({ length: 100 }, (_, id) => ({ id, name: `job ${id % 50}`, status: "completed", conclusion: "success", app: { slug: "github-actions" } }));
  for (const age of [60, 25 * 60]) {
    const t = await team(db, `n${++teams}`);
    const repo = (runs: unknown[]) => ({ ...checks(Y, runs), [`${REPO}/pulls`]: [pull(20), other(3, Y, age)], [`${REPO}/activity?ref=refs/heads/b2`]: [push("b2", HEAD, 20)], [`${REPO}/activity?ref=null`]: [push("b2", HEAD, 20), push("b3", Y, age)] });
    const look = () => none(repo(jobs), pull(20), true, t, true);
    expect([age, await look(), await look()]).toEqual([age, false, false]);
    expect(await none(repo(jobs.slice(1)), pull(20))).toBe(true);
  }
});

test("a note names a required check by where an open fork's pull request has it, not by another check on main", async () => {
  const t = await team(db, `n${++teams}`);
  const ran = (name: string, ago: number) => [{ id: 1, name, status: "completed", conclusion: "success", app: { slug: "github-actions" }, completed_at: iso(NOW - ago * MIN) }];
  answers = {
    ...quiet(),
    ...checks(TIP, ran("deploy", 60)),
    ...checks(FORK, ran("preview", 120)),
    [`${REPO}/rules/branches/main`]: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "preview" }] } }],
    [`${REPO}/pulls`]: [pull(20), other(5, FORK, 121, { head: { ref: "b5", sha: FORK, repo: { full_name: "someone/web" } } })],
  };
  const { seen, text } = await lastCheck(github, one.service, t, "acme/web", pull(20), []);
  expect([seen?.check, seen?.sha]).toEqual(["preview", FORK]);
  expect(text).toBe(`The last check seen was preview (github-actions), on ${FORK.slice(0, 12)}`);
  // Main has an older run of it too: the newest is named.
  Object.assign(answers, checks(TIP, ran("preview", 180)));
  expect((await lastCheck(github, one.service, await team(db, `n${++teams}`), "acme/web", pull(20), [])).seen?.sha).toBe(FORK);
});

test("a head's 15 minutes start again when its pull request is reopened or marked ready", async () => {
  const event = (n: number, name: string, ago: number) => ({ ...vercel(), [`${REPO}/issues/${n}/events`]: [{ event: name, created_at: iso(NOW - ago * MIN) }] });
  expect(await none(event(2, "ready_for_review", 14), pull(20))).toBe(false);
  expect(await none(event(3, "reopened", 14), pull(20))).toBe(false);
  expect(await none(event(3, "reopened", 50), pull(20))).toBe(true);
  expect(await none(event(3, "labeled", 14), pull(20))).toBe(true);
});

test("a push from before the last report is no silence, though its PR opened later; nor is a merge commit on main", async () => {
  // PR 2's branch: a push 90 minutes ago, main's report 60 minutes ago, the PR opened 40 minutes ago, its head 20 ago.
  const own = [push("b2", HEAD, 20, Y), push("b2", Y, 90)];
  const branch = (opened: number) => ({ ...vercelAt(TIP, 60), ...checks(Y, []), [`${REPO}/pulls`]: [pull(opened)], [`${REPO}/activity?ref=refs/heads/b2`]: own, [`${REPO}/activity?ref=null`]: [...own, push("main", TIP, 100)] });
  for (const opened of [90, 40]) expect(await none(branch(opened), pull(opened))).toBe(false);
  // It runs on PRs alone. PR 4 merged as TIP an hour ago, and its head is among main's newest commits.
  const merged = { ...vercelAt(OLD, 70), [`${REPO}/commits`]: [{ sha: TIP }, { sha: OLD }], [`${REPO}/pulls`]: [pull(20), other(4, OLD, 71, { closed_at: iso(NOW - 60 * MIN) })], [`${REPO}/activity?ref=refs/heads/b2`]: [push("b2", HEAD, 20)], [`${REPO}/activity?ref=null`]: [push("b2", HEAD, 20), push("main", TIP, 60), push("b4", OLD, 71)] };
  expect(await none(merged, pull(20))).toBe(false);
});

test("a check seen on another pull request alone is waited for, a fork's too, and after its commit has left every list", async () => {
  const fork = { ...vercel(), ...checks(OLD, []), ...vercelAt(FORK, 30), [`${REPO}/pulls`]: [pull(20), other(3, Y, 60), other(5, FORK, 31, { head: { ref: "b5", sha: FORK, repo: { full_name: "someone/web" } } })] };
  expect(await none(fork, pull(20))).toBe(false);
  // Once read, for the team it was read for.
  const t = await team(db, `n${++teams}`);
  expect(await none(fork, pull(20), true, t)).toBe(false);
  const left = { ...vercel(), ...checks(OLD, []) };
  late = 11 * MIN;
  try {
    expect(await none(left, pull(20), true, t)).toBe(false);
    expect(await none(left, pull(20))).toBe(true);
  } finally {
    late = 0;
  }
});

test("a check read by a branch's name is remembered with its commit", async () => {
  const t = await team(db, `n${++teams}`);
  answers = { ...quiet(), ...checks("main", [{ id: 2, name: "build", status: "completed", conclusion: "success", app: { slug: "circleci" }, head_sha: TIP, completed_at: iso(NOW) }]) };
  await afterMergeGithub(open).checkRuns(one.service, t, "acme/web", "main");
  expect([...reportedOn(one.service, t, "acme/web").values()].flatMap(({ on }) => [...on.values()]).map((s) => [s.check, s.sha])).toEqual([["build", TIP]]);
});

test("other heads are read once in ten minutes, afresh for a merge, and one silent for a day only once its pull request changes", async () => {
  const t = await team(db, `n${++teams}`);
  const read = async (more: Answers, fresh = false) => {
    asked.length = 0;
    const out = await none({ ...vercel(), ...more }, pull(20), true, t, fresh);
    return [out, asked.filter((path) => path === `${REPO}/commits/${Y}/status`).length];
  };
  const day = 25 * 60;
  // Opened a day ago, with nothing since.
  const quietPr = { [`${REPO}/pulls`]: [pull(20), other(3, Y, day), other(4, OLD, day + 60)], ...vercelAt(OLD, day + 59), [`${REPO}/activity?ref=null`]: [push("b2", HEAD, 20), push("b3", Y, day), push("b4", OLD, day + 60)] };
  expect(await read({})).toEqual([true, 1]);
  expect(await read({})).toEqual([true, 0]);
  // The provider is back on that head: a merge hears of it.
  expect(await read(vercelAt(Y, 5), true)).toEqual([false, 1]);
  const u = await team(db, `n${++teams}`);
  const look = async (more: Answers) => {
    asked.length = 0;
    return [await none({ ...vercel(), ...quietPr, ...more }, pull(20), true, u, true), asked.filter((path) => path === `${REPO}/commits/${Y}/status`).length];
  };
  expect(await look({})).toEqual([true, 1]);
  expect(await look({})).toEqual([true, 0]);
  const back = { ...vercelAt(Y, 5), [`${REPO}/pulls`]: [pull(20), other(3, Y, day, { updated_at: iso(NOW - 6 * MIN) }), other(4, OLD, day + 60)] };
  late = 11 * MIN;
  try {
    expect(await look(back)).toEqual([false, 1]);
  } finally {
    late = 0;
  }
});

test("a landing waits for its own push workflow, never for a pull request event", async () => {
  const change = { ...PULL, number: ownNumber(1) };
  const recent = { [`${REPO}/pulls`]: [change] };
  expect(await none({ ...recent, ...workflow("{ push: { branches: ['fleetd/land/**'] } }") }, change)).toBe(false);
  expect(await none({ ...recent, ...workflow("[pull_request, pull_request_target]") }, change)).toBe(true);
});

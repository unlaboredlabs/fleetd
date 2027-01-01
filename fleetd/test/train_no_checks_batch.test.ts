import { expect, test } from "bun:test";
import { QUALITY_PATH } from "../src/hub/train/github.ts";
import { GAINED_CI, HELD } from "../src/hub/train/notes.ts";
import { type PrFacts, prHasWorkflow, type Reads, runsOnPr } from "../src/hub/train/pr_workflows.ts";
import { httpError, Kit, REPO } from "./train_kit.ts";
import { setup, CI, DEPLOY, DOC, besideAGreenApp, check, deployOnly, duringCi, job, kit, merges, onReviewAlone, orgRule, orgRun } from "./train_no_checks_kit.ts";

setup();

test("there, a check that fails on main after the merge is still re-run and gets its fix order", async () => {
  const k = kit({ ciTimeoutMs: 120_000 });
  const ran = (name: string, id: number, conclusion = "success") => check({ name, id, conclusion, html_url: `https://github.com/${REPO}/actions/runs/${id}/job/${id}` });
  k.gh.required = ["unit"];
  k.gh.unreadable = ["contexts"];
  k.trainFile([]);
  k.pr(3, "fleetd/T3-x", { "x.md": "x\n" });
  await k.enqueue(3);
  k.gh.runs = () => [ran("unit", 1)];
  const step = async () => {
    k.clock.ms += 61_000;
    await k.train.step(REPO);
  };
  await step();
  expect(merges(k)).toEqual(["merge #3"]);
  k.gh.runs = () => [ran("unit", 1), ran("deploy", 40, "failure")];
  for (let i = 0; i < 4; i++) await step();
  expect(k.gh.failedReruns).toEqual([40]);
  expect(k.host.orders).toHaveLength(1);
});

test("a Code Quality rule is read past the first page of workflows: off, it holds nothing; on, it does", async () => {
  const manual = Array.from({ length: 100 }, (_, i) => ({ name: `Manual ${i}`, path: `.github/workflows/manual${i}.yml`, state: "disabled_manually" }));
  const state = async (...more: { name: string; path: string; state: string }[]) => {
    const k = deployOnly({ ciTimeoutMs: 120_000 });
    k.gh.moreRules = [{ type: "code_quality", parameters: { severity: "errors" } }];
    k.gh.moreWorkflows = [...manual, ...more];
    k.pr(2, "feature/doc", DOC);
    await k.enqueue(2);
    const at = k.clock.ms;
    await k.train.step(REPO);
    return [k.change(2).state, k.clock.ms - at < 60_000];
  };
  expect(await state()).toEqual(["merged", true]);
  expect(await state({ name: "CodeQL", path: QUALITY_PATH, state: "active" })).toEqual(["ci_failed", false]);
});

test("the organization's workflow starting late: the PR merges once it passed, not before", async () => {
  let started = 0;
  const merged = await besideAGreenApp(orgRule, (k) => {
    started = k.clock.ms;
    k.gh.shaRuns = () => (k.clock.ms - started < 60_000 ? [] : [orgRun(5)]);
    const merge = k.gh.log.push.bind(k.gh.log);
    k.gh.log.push = (...lines) => {
      if (lines.some((l) => l.startsWith("merge"))) expect(k.clock.ms - started).toBeGreaterThanOrEqual(60_000);
      return merge(...lines);
    };
  });
  expect(merged).toEqual(["merge #2"]);
});

test("a scan the base's rules require must have reported", async () => {
  const rule = { type: "code_scanning", parameters: { code_scanning_tools: [{ tool: "CodeQL", alerts_threshold: "errors", security_alerts_threshold: "high_or_higher" }] } };
  expect(await besideAGreenApp(rule, () => {})).toEqual([]);
  const scan = check({ id: 2, name: "CodeQL", app: { slug: "github-advanced-security" } });
  expect(await besideAGreenApp(rule, (k) => (k.gh.runs = () => [check(), scan]))).toEqual(["merge #2"]);
});

test("a rebase over a docs change pushes only the docs: a workflow on pushes to src doesn't start for the PR's own file", async () => {
  const k = kit();
  await onReviewAlone(k, "{push: {paths: ['src/**']}}", { "src/a.ts": "a\n" }, () => k.commitMain({ "docs/latest.md": "latest\n" }));
  expect(k.gh.log).toContain("rebase #2");
});

test("a rebase over a change and its revert pushes no file: a workflow on pushes to some paths doesn't start", async () => {
  const k = kit();
  k.commitMain({ "docs/base.md": "old\n" });
  await onReviewAlone(k, "{push: {paths: ['src/**']}}", DOC, () => {
    k.commitMain({ "docs/base.md": "new\n" });
    k.commitMain({ "docs/base.md": "old\n" });
  });
  expect(k.gh.log).toContain("rebase #2");
});

test("pushedFiles: what differs between the two heads, whatever each changed since they parted", async () => {
  const k = kit();
  k.pr(2, "feature/x", { "same.ts": "1\n", "both.ts": "1\n", "dropped.ts": "1\n" });
  const old = k.gh.headOf("feature/x");
  k.commitMain({ "base.ts": "1\n" });
  k.pr(2, "feature/x", { "same.ts": "1\n", "both.ts": "2\n" });
  const files = async (before?: string) => (await k.train.github.pushedFiles(REPO, "main", k.gh.headOf("feature/x")!, before))?.sort();
  expect(await files(old)).toEqual(["base.ts", "both.ts", "dropped.ts"]);
  expect(await files()).toEqual(["both.ts", "same.ts"]);
});

// `on` starts a run on each PR's own branch and none on the batch's.
for (const [what, on, files] of [
  ["by its branch", '{push: {branches: ["feature/**"]}}', ["docs/a.md", "docs/b.md"]],
  ["by its files", '{push: {branches: ["feature/**"]}, pull_request: {paths: ["src/**"]}}', ["docs/a.md", "docs/b.md"]],
  ["by the last PR merged into it", '{push: {paths: ["src/**"]}}', ["src/a.ts", "docs/b.md"]],
] as const) test(`PRs whose CI leaves out a batch ${what} merge one at a time, at once`, async () => {
  const k = kit();
  k.commitMain({ [CI]: `on: ${on}\n${job}` });
  k.pr(2, "feature/doc", { [files[0]]: "a\n" });
  k.pr(8, "feature/guide", { [files[1]]: "b\n" });
  k.gh.runs = (sha) => (["feature/doc", "feature/guide"].some((b) => k.gh.headOf(b) === sha) ? [check()] : []);
  await k.enqueue(2);
  await k.enqueue(8);
  const at = k.clock.ms;
  await k.train.step(REPO);
  await k.train.step(REPO);
  expect(merges(k)).toEqual(["merge #2", "merge #8"]);
  expect(k.clock.ms - at).toBeLessThan(60_000);
  expect([...k.gh.pulls.values()].some((p) => p.branch.startsWith("fleetd/train/"))).toBe(false);
});

test("a batch one of whose PRs has files the workflow takes is tested as a batch", async () => {
  const k = kit();
  k.commitMain({ [CI]: `on: {pull_request: {paths: ["src/**"]}}\n${job}` });
  k.pr(2, "feature/doc", DOC);
  k.pr(8, "feature/src", { "src/b.ts": "b\n" });
  k.gh.runs = () => [check()];
  await k.enqueue(8);
  await k.enqueue(2);
  await k.train.step(REPO);
  expect([...k.gh.pulls.values()].some((p) => p.branch.startsWith("fleetd/train/"))).toBe(true);
  expect([k.change(2).state, k.change(8).state]).toEqual(["merged", "merged"]);
});

for (const [branches, stacks] of [["feature/**", false], ["**", true]] as const) test(`a batch forms behind a PR in CI only if CI runs on it: pushes to ${branches}`, async () => {
  const k = kit({ pipelineDepth: 2, ciTimeoutMs: 120_000 });
  k.commitMain({ [CI]: `on: {push: {branches: ["${branches}"]}}\n${job}` });
  k.pr(2, "feature/doc", DOC);
  await k.enqueue(2);
  k.gh.runs = PENDING;
  await duringCi(k, 2, () => {
    k.pr(8, "feature/guide", { "docs/b.md": "b\n" });
    const guide = k.gh.headOf("feature/guide");
    k.gh.runs = (sha) => (sha === guide ? [check()] : PENDING());
    k.train.records.create({ ...k.change(2), prNumber: 8, prUrl: `https://github.com/${REPO}/pull/8`, headSha: guide!, state: "ready" });
  });
  expect([...k.gh.pulls.values()].some((p) => p.branch.includes("train/"))).toBe(stacks);
});

test("a batch whose own PR takes the PR workflow away goes one at a time, with no wait", async () => {
  const k = kit();
  k.commitMain({ [CI]: `on: pull_request\n${job}` });
  k.pr(2, "feature/doc", DOC);
  k.pr(8, "feature/deploy", { [CI]: DEPLOY });
  const own = ["feature/doc", "feature/deploy"].map((b) => k.gh.headOf(b));
  k.gh.runs = (sha) => (own.includes(sha) ? [check()] : []);
  await k.enqueue(2);
  await k.enqueue(8);
  const at = k.clock.ms;
  await k.train.step(REPO);
  await k.train.step(REPO);
  expect(merges(k)).toEqual(["merge #2", "merge #8"]);
  expect(k.clock.ms - at).toBeLessThan(60_000);
});

// The `hold` label on what the train has.

test("`hold` while GitHub refuses the merge for a check it expects: it steps aside at the next look, not after the wait", async () => {
  let held: number | undefined;
  const k: Kit = kit({
    pollIntervalMs: 15_000,
    sleep: async (ms) => {
      if (held === undefined && k.gh.log.filter((l) => l.startsWith("refused")).length === 3) {
        held = k.clock.ms;
        k.gh.pulls.get(2)!.labels.push("hold");
      }
      k.clock.ms += ms;
    },
  });
  k.commitMain({ [CI]: `on: pull_request\n${job}` });
  k.gh.runs = () => [check()];
  k.gh.mergeReplies = Array.from({ length: 3 }, () => httpError(405, 'Required status check "other" is expected.'));
  k.pr(2, "feature/doc", DOC);
  await k.enqueue(2);
  await k.train.step(REPO);
  expect(k.change(2)).toMatchObject({ state: "ready", lastError: HELD });
  expect(k.clock.ms - held!).toBeLessThanOrEqual(15_000);
});

const PENDING = () => [check({ status: "in_progress", conclusion: null })];

test("`hold` on the PR in CI steps it aside at the next look, and the next PR goes", async () => {
  const k = kit();
  k.commitMain({ ".github/workflows/check.yml": `on: pull_request\n${job}` });
  k.gh.runs = PENDING;
  k.pr(2, "fleetd/T2-x", { "x.md": "x\n" });
  await k.enqueue(2);
  const took = await duringCi(k, 2, () => k.gh.pulls.get(2)!.labels.push("hold"));
  expect(k.change(2)).toMatchObject({ state: "ready", lastError: HELD });
  expect(took).toBeLessThanOrEqual(5_000);
  k.gh.runs = () => [check()];
  k.pr(8, "fleetd/T8-y", { "y.md": "y\n" });
  await k.enqueue(8);
  await k.settle();
  expect(merges(k)).toEqual(["merge #8"]);
  expect(k.change(2)).toMatchObject({ state: "ready", lastError: HELD });
  // Taken off, it goes.
  k.gh.pulls.get(2)!.labels = [];
  await k.settle();
  expect(merges(k)).toEqual(["merge #8", "merge #2"]);
});

test("`hold` on the first of two PRs, its checks never starting: the second merges", async () => {
  const k = kit();
  k.commitMain({ ".github/workflows/check.yml": `on: pull_request\n${job}` });
  k.pr(2, "fleetd/T2-x", { "x.md": "x\n" });
  k.pr(8, "fleetd/T8-y", { "y.md": "y\n" });
  const two = () => k.gh.headOf("fleetd/T2-x");
  k.gh.runs = (sha) => (sha === two() || k.change(8)?.state !== "ci" ? [] : [check()]);
  await k.enqueue(2);
  await k.enqueue(8);
  const took = await duringCi(k, 2, () => k.gh.pulls.get(2)!.labels.push("hold"));
  expect(took).toBeLessThanOrEqual(5_000);
  await k.settle();
  expect(k.change(8).state).toBe("merged");
  expect(k.change(2)).toMatchObject({ state: "ready", lastError: HELD });
});

test("`hold` on a PR of the batch in CI: the batch lets go at once, and the others go without it", async () => {
  const k = kit();
  k.commitMain({ ".github/workflows/check.yml": `on: pull_request\n${job}` });
  for (const n of [11, 12, 13]) k.pr(n, `fleetd/T${n}-x`, { [`f${n}.md`]: `${n}\n` });
  const own = [11, 12, 13].map((n) => k.gh.headOf(`fleetd/T${n}-x`));
  k.gh.runs = (sha) => (own.includes(sha) ? [check()] : PENDING());
  for (const n of [11, 12, 13]) await k.enqueue(n);
  const took = await duringCi(k, 12, () => k.gh.pulls.get(12)!.labels.push("hold"));
  expect(took).toBeLessThanOrEqual(5_000);
  expect(k.change(12)).toMatchObject({ state: "ready", lastError: HELD });
  expect(k.change(11).lastError).toContain("#12 got the `hold` label");
  k.gh.runs = () => [check()];
  await k.settle();
  expect([11, 12, 13].map((n) => k.change(n).state)).toEqual(["merged", "ready", "merged"]);
});

/** PR `n`, approved, then pushed to: its re-review runs beside its CI, with `each` run at every look at it. */
async function rereviewed(k: Kit, n: number, each: () => boolean): Promise<void> {
  k.pr(n, `fleetd/T${n}-x`, { "x.md": "first\n" });
  await k.enqueue(n);
  k.pr(n, `fleetd/T${n}-x`, { "x.md": "second\n" });
  const review = k.gate.review.bind(k.gate);
  k.gate.rereview = () => true;
  k.gate.review = async () => ({ kind: "pending" });
  k.gate.again = async (c) => (each() ? review(c) : { kind: "pending" });
}

test("`hold` while the PR waits for its re-review, its CI green: it steps aside then too", async () => {
  const k = kit();
  let looks = 0;
  let at = 0;
  await rereviewed(k, 2, () => {
    if (++looks !== 2) return false;
    at = k.clock.ms;
    k.gh.pulls.get(2)!.labels.push("hold");
    return false;
  });
  await k.train.step(REPO);
  expect(looks).toBeGreaterThanOrEqual(2);
  expect(k.clock.ms - at).toBeLessThanOrEqual(5_000);
  expect(k.change(2)).toMatchObject({ state: "reviewing", lastError: HELD });
  expect(merges(k)).toEqual([]);
});

test("CI the repo gains while a PR with none waits for its re-review: the PR goes again, for those checks", async () => {
  const k = deployOnly({ ciTimeoutMs: 5 * 60_000 });
  let looks = 0;
  await rereviewed(k, 2, () => {
    if (++looks === 2) k.commitMain({ ".github/workflows/check.yml": `on: pull_request\n${job}` });
    return looks >= 3;
  });
  await k.train.step(REPO);
  expect(k.change(2)).toMatchObject({ state: "ready", lastError: GAINED_CI });
  expect(merges(k)).toEqual([]);
});

// Which workflow files run on a PR.

const yaml = (on: string, jobs = job) => [["w.yml", `on: ${on}\n${jobs}`]] as [string, string][];
const pr = { base: "main", head: "fleetd/T1-x" };

test("runsOnPr: what never starts on a PR's commits", () => {
  for (const on of ["{push: {branches: [main]}}", "{push: {branches: main}}", "{push: {tags: ['v*']}}", "{push: {branches-ignore: ['fleetd/**']}}", "workflow_dispatch", "[schedule, workflow_run, issue_comment, release]", "{pull_request: {types: [closed]}}", "{pull_request: {branches: ['release/*']}}", "{pull_request_target: {branches-ignore: [main]}}", "{push: {branches: ['**', '!fleetd/**']}}"]) expect([on, runsOnPr(yaml(on), pr)]).toEqual([on, false]);
  expect(runsOnPr([["empty.yml", "# nothing\n"], ["nojobs.yml", "on: pull_request\n"]], pr)).toBe(false);
  expect(runsOnPr([], pr)).toBe(false);
});

test("runsOnPr: what runs, and what fleetd can't be sure of", () => {
  for (const on of ["push", "pull_request", "[push, workflow_dispatch]", "{pull_request: {branches: ['ma*']}}", "{push: {branches: ['fleetd/**']}}", "{push: {branches: ['fleetd/*'], tags: ['v*']}}", "{pull_request: {types: [opened, synchronize]}}", "{pull_request: {branches: ['[main']}}", "{pull_request: {branches: 3}}", "deployment_status", "some_new_event", "3"]) expect([on, runsOnPr(yaml(on), pr)]).toEqual([on, true]);
  expect(runsOnPr([["bad.yml", "on: [push\njobs: {"]], pr)).toBe(true);
  expect(runsOnPr([...yaml("workflow_dispatch"), ...yaml("pull_request")], pr)).toBe(true);
});

test("runsOnPr: path filters go by the PR's files, a renamed one's old name too", async () => {
  const src = yaml("{pull_request: {paths: ['src/**', '!src/**/*.md', '**/go.mod']}}");
  const notDocs = yaml("{pull_request: {paths-ignore: ['docs/**', '*.md']}}");
  const of = (files: [string, string][], ...paths: string[]) => runsOnPr(files, { ...pr, paths });
  expect(runsOnPr(src, pr)).toBe("paths");
  expect([of(src, "docs/a.md"), of(src, "src/deep/a.md"), of(src, "a.ts", "src/a.ts"), of(src, "go.mod")]).toEqual([false, false, true, true]);
  expect([of(notDocs, "docs/a/b.ts", "README.md"), of(notDocs, "docs/a.md", "sub/README.md")]).toEqual([false, true]);
  const many = Array.from({ length: 301 }, (_, i) => `docs/${i}.md`);
  expect([of(src, ...many), of(src, ...many, "src/a.ts")]).toEqual([false, true]);
  const has = (paths: string[] | undefined) => prHasWorkflow(copies(src), pr, reads({ paths }));
  expect([await has(["lib/a.ts", "src/a.ts"]), await has(["lib/a.ts"]), await has(undefined)]).toEqual([true, false, true]);
});

const copies = (head: [string, string][], base = head, current = true) => ({ head, base, current: async () => current });
const reads = (f: PrFacts = {}): Reads => ({ paths: async () => f.paths, pushed: async () => f.pushed, acts: async () => f.acts });

test("runsOnPr: a push's paths go by what was pushed, a PR's activities by what happened at its head", async () => {
  const push = yaml("{push: {paths: ['src/**']}}");
  expect([runsOnPr(push, pr), runsOnPr(push, { ...pr, pushed: ["docs/a.md"] }), runsOnPr(push, { ...pr, pushed: ["docs/a.md", "src/a.ts"] })]).toEqual(["pushed", false, true]);
  const acts = (types: string, ...a: string[]) => runsOnPr(yaml(`{pull_request: {types: ${types}}}`), { ...pr, acts: new Set(a) });
  expect([acts("[opened]", "synchronize"), acts("[opened]", "opened"), acts("[labeled]", "synchronize"), acts("[labeled]", "synchronize", "labeled"), acts("[synchronize]", "opened")]).toEqual([false, true, false, true, false]);
  // `edited` isn't among the events GitHub lists.
  expect(acts("[edited]", "synchronize")).toBe(true);
  for (const on of ["{push: {paths: ['src/**']}}", "{pull_request: {types: [opened]}}"]) expect(await prHasWorkflow(copies(yaml(on)), pr, reads())).toBe(true);
});

test("prHasWorkflow: each event by the copy of the workflow GitHub reads for it", async () => {
  const none = yaml("{push: {branches: [main]}}");
  const has = (head: string, base: string, current = true) => prHasWorkflow(copies(yaml(head), yaml(base), current), pr, reads());
  const off = "{push: {branches: [main]}}";
  expect([await has(off, "pull_request"), await has(off, "pull_request", false), await has(off, "push")]).toEqual([false, true, false]);
  expect([await has(off, "pull_request_target"), await has("pull_request_target", off), await has("pull_request", off)]).toEqual([true, false, true]);
  expect(await prHasWorkflow(copies([], none), pr, reads())).toBe(false);
});

// The train never sits on a PR: one no CI runs on merges on its review alone, judged from the repo's own workflows and
// rules, and one that gets the `hold` label gives its place to the next at once.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { GAINED_CI, HELD } from "../src/hub/train/notes.ts";
import { prHasWorkflow, runsOnPr } from "../src/hub/train/pr_workflows.ts";
import { Kit, REPO } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
setDefaultTimeout(30_000);

const kit = (...a: ConstructorParameters<typeof Kit>) => {
  const k = new Kit(...a);
  kits.push(k);
  return k;
};

const merges = (k: Kit) => k.gh.log.filter((l) => l.startsWith("merge #"));
const job = "jobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n";
const DEPLOY = `on:\n  push:\n    branches: [main]\n  workflow_dispatch:\n${job}`;
const check = (over: object = {}) => ({ id: 5, name: "check", status: "completed", conclusion: "success", app: { slug: "github-actions" }, html_url: `https://github.com/${REPO}/actions/runs/5/job/5`, ...over });

/** A repo whose only workflow deploys on pushes to main (tasty-desk, 2026-12-22): no check ever reports on a PR. */
function deployOnly(...a: ConstructorParameters<typeof Kit>): Kit {
  const k = kit(...a);
  k.gh.runs = () => [];
  k.commitMain({ ".github/workflows/edge.yml": DEPLOY });
  return k;
}

/** Steps the train once, with `act` run once PR `n` is in CI: how long the pass went on after it, on the kit's clock. */
async function duringCi(k: Kit, n: number, act: () => void): Promise<number> {
  let at: number | undefined;
  const watch = k.gh.runs;
  k.gh.runs = (sha) => {
    if (at === undefined && k.change(n).state === "ci") {
      at = k.clock.ms;
      act();
    }
    return watch?.(sha) ?? [];
  };
  await k.train.step(REPO);
  expect(at).toBeDefined();
  return k.clock.ms - at!;
}

test("a PR in a repo whose only workflow deploys main merges on its review alone, and the next one goes", async () => {
  const k = deployOnly({ ciTimeoutMs: 5 * 60_000 });
  k.pr(2, "fleetd/T2-x", { "x.md": "x\n" });
  k.pr(8, "fleetd/T8-y", { "y.md": "y\n" });
  await k.enqueue(2);
  await k.enqueue(8);
  const started = k.clock.ms;
  await k.settle();
  expect(merges(k)).toEqual(["merge #2", "merge #8"]);
  expect(k.clock.ms - started).toBeLessThan(5 * 60_000);
  expect(k.host.told[0]).toContain("merged on its review alone: no CI runs on it");
});

test("a PR that brings the first PR workflow waits for its checks, and merges once they pass", async () => {
  const k = deployOnly();
  k.pr(8, "fleetd/T8-ci", { ".github/workflows/check.yml": `on:\n  pull_request:\n${job}` });
  await k.enqueue(8);
  let reads = 0;
  const early: string[] = [];
  k.gh.runs = () => {
    // Nothing listed at first: not reported yet, never taken for none.
    if (reads++ < 5) return [];
    if (reads < 10) early.push(...merges(k));
    return [check(reads < 10 ? { status: "in_progress", conclusion: null } : {})];
  };
  await k.settle();
  expect(reads).toBeGreaterThanOrEqual(10);
  expect(early).toEqual([]);
  expect(merges(k)).toEqual(["merge #8"]);
  expect(k.host.told).toEqual([]);
});

test("a PR whose own workflow never reports is not merged without it", async () => {
  const k = deployOnly();
  k.commitMain({ ".github/workflows/check.yml": `on: [push, pull_request]\n${job}` });
  k.pr(8, "fleetd/T8-y", { "y.md": "y\n" });
  await k.enqueue(8);
  await k.settle();
  expect(merges(k)).toEqual([]);
  expect(k.change(8).state).toBe("ci_failed");
});

test("a workflow only for some paths: a PR outside them merges on its review, one inside waits", async () => {
  const k = deployOnly();
  k.commitMain({ ".github/workflows/check.yml": `on:\n  pull_request:\n    paths: ["src/**"]\n${job}` });
  k.pr(3, "fleetd/T3-docs", { "docs/a.md": "a\n" });
  await k.enqueue(3);
  await k.settle();
  expect(merges(k)).toEqual(["merge #3"]);
  k.pr(4, "fleetd/T4-src", { "src/a.ts": "a\n" });
  await k.enqueue(4);
  await k.settle();
  expect(merges(k)).toEqual(["merge #3"]);
});

test("a check the repo's train file waits for is CI, whatever its workflows say", async () => {
  const k = deployOnly();
  k.trainFile(["external"]);
  k.pr(3, "fleetd/T3-x", { "x.md": "x\n" });
  await k.enqueue(3);
  await k.settle();
  expect(merges(k)).toEqual([]);
});

test("a red run on the PR's own head keeps it out, though no workflow says it runs there", async () => {
  const k = deployOnly();
  k.gh.runs = () => [check({ conclusion: "failure" })];
  k.pr(3, "fleetd/T3-x", { "x.md": "x\n" });
  await k.enqueue(3);
  await k.settle();
  expect(merges(k)).toEqual([]);
  expect(k.change(3).state).toBe("ci_failed");
});

test("workflows GitHub couldn't show at first: the PR merges once they are read, not after CI's timeout", async () => {
  const k = deployOnly();
  k.pr(3, "fleetd/T3-x", { "x.md": "x\n" });
  await k.enqueue(3);
  k.gh.unreadable = ["workflows"];
  const took = await duringCi(k, 3, () => (k.gh.unreadable = []));
  expect(merges(k)).toEqual(["merge #3"]);
  expect(took).toBeLessThan(5 * 60_000);
});

test("no author is asked to push for checks no workflow would start", async () => {
  const k = deployOnly({ checksStartWaitMs: 0 });
  k.pr(3, "fleetd/T3-x", { "x.md": "x\n" }, { labels: ["hold"] });
  await k.enqueue(3);
  for (let i = 0; i < 3; i++) {
    k.clock.ms += 61_000;
    await k.train.step(REPO);
  }
  expect(k.host.sends.filter(([, text]) => text.includes("no check started"))).toEqual([]);
});

// The `hold` label on what the train has.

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
  for (const on of ["push", "pull_request", "[push, workflow_dispatch]", "{pull_request: {types: [opened, closed]}}", "{pull_request: {branches: ['ma*']}}", "{push: {branches: ['fleetd/**']}}", "{push: {branches: ['fleetd/*'], tags: ['v*']}}", "{push: {paths: ['src/**']}}", "{pull_request: {branches: ['[main']}}", "{pull_request: {branches: 3}}", "deployment_status", "some_new_event", "3"]) expect([on, runsOnPr(yaml(on), pr)]).toEqual([on, true]);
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
  expect(of(src, ...Array.from({ length: 301 }, (_, i) => `docs/${i}.md`))).toBe(true);
  expect(await prHasWorkflow(src, pr, async () => [{ path: "lib/a.ts", previousPath: "src/a.ts" }])).toBe(true);
  expect(await prHasWorkflow(src, pr, async () => [{ path: "lib/a.ts" }])).toBe(false);
  expect(await prHasWorkflow(src, pr, async () => undefined)).toBe(true);
});

// The train never sits on a PR: one no CI runs on merges on its review alone, judged from the repo's own workflows and
// rules, and one that gets the `hold` label gives its place to the next at once.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownCi } from "../src/hub/train/batch.ts";
import { QUALITY_PATH } from "../src/hub/train/github.ts";
import { GAINED_CI, HELD } from "../src/hub/train/notes.ts";
import { type History, type Known, lastSeen, type Push, remember, seenText, waitsFor } from "../src/hub/train/other_ci.ts";
import { type PrFacts, prHasWorkflow, type Reads, runsOnPr } from "../src/hub/train/pr_workflows.ts";
import { httpError, Kit, PROJECT, REPO } from "./train_kit.ts";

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

for (const source of ["workflows", "branch", "rules", "train.json"]) {
  test(`a PR with no CI merges on the first recheck after GitHub can read ${source} again`, async () => {
    const k = kit({ pollIntervalMs: 15_000 });
    k.gh.runs = () => [];
    k.pr(3, "feature/doc", DOC);
    await k.enqueue(3);
    k.gh.unreadable = [source];
    const took = await duringCi(k, 3, () => (k.gh.unreadable = []));
    expect(merges(k)).toEqual(["merge #3"]);
    expect(took).toBeLessThan(90_000);
  });
}

test("a branch that omits classic contexts keeps its incomplete answer for ten minutes", async () => {
  const k = kit({ pollIntervalMs: 15_000 });
  k.gh.unreadable = ["contexts"];
  const read = () => k.train.ciConfig(REPO, "main");
  expect((await read()).requiredComplete).toBe(false);
  const calls = k.gh.calls.length;
  k.clock.ms += 10 * 60_000 - 1;
  expect((await read()).requiredComplete).toBe(false);
  expect(k.gh.calls.length).toBe(calls);
  k.clock.ms++;
  expect((await read()).requiredComplete).toBe(false);
  expect(k.gh.calls.length).toBeGreaterThan(calls);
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

// Each case the train once waited out CI's timeout for, with nothing ever to report.

/** PR 2 with `files`, in a repo whose one workflow has `on`, through one pass: on its review alone, with no wait. */
async function onReviewAlone(k: Kit, on: string, files: Record<string, string>, before: () => void = () => {}): Promise<void> {
  k.gh.runs = () => [];
  k.commitMain({ [CI]: `on: ${on}\n${job}` });
  k.pr(2, "feature/doc", files);
  await k.enqueue(2);
  before();
  const at = k.clock.ms;
  await k.train.step(REPO);
  expect(merges(k)).toEqual(["merge #2"]);
  expect(k.clock.ms - at).toBeLessThan(60_000);
}
const CI = ".github/workflows/ci.yml";
const DOC = { "docs/a.md": "doc\n" };

test("a workflow on pushes to some paths: a PR whose push has none of them merges on its review", () => onReviewAlone(kit(), "{push: {paths: ['src/**']}}", DOC));

test("such a push that brings the base's files of those paths waits for its run", async () => {
  const k = kit();
  k.gh.runs = () => [];
  k.commitMain({ [CI]: `on: {push: {paths: ['src/**']}}\n${job}` });
  k.pr(2, "feature/doc", DOC);
  await k.enqueue(2);
  k.commitMain({ "src/a.ts": "a\n" });
  await k.train.step(REPO);
  expect(k.gh.log).toContain("rebase #2");
  expect(merges(k)).toEqual([]);
});

test("a workflow only as a PR opens: the head the train rebased it to merges on its review", async () => {
  const k = kit();
  await onReviewAlone(k, "{pull_request: {types: [opened]}}", DOC, () => k.commitMain({ "later.txt": "later\n" }));
  expect(k.gh.log).toContain("rebase #2");
});

test("a workflow only as a PR opens waits for its run on the head the PR opened with", async () => {
  const k = kit();
  k.gh.runs = () => [];
  k.commitMain({ [CI]: `on: {pull_request: {types: [opened]}}\n${job}` });
  k.pr(2, "feature/doc", DOC);
  await k.enqueue(2);
  await k.train.step(REPO);
  expect(merges(k)).toEqual([]);
});

test("a workflow switched off in the repo's settings starts nothing", () => {
  const k = kit();
  k.gh.workflowState = "disabled_manually";
  return onReviewAlone(k, "pull_request", DOC);
});

test("a PR that turns the only PR workflow into a deploy of main has none", () => onReviewAlone(kit(), "pull_request", { ...DOC, [CI]: DEPLOY }));

test("301 files, all outside the workflow's paths", () => onReviewAlone(kit(), "{pull_request: {paths: ['src/**']}}", Object.fromEntries(Array.from({ length: 301 }, (_, i) => [`docs/${i}.md`, "doc\n"]))));

test("a workflow the organization requires is CI, though nothing reported yet and GitHub would let the train merge", async () => {
  const k = deployOnly();
  k.gh.moreRules = [{ type: "workflows", parameters: { workflows: [{ repository_id: 123, path: ".github/workflows/org.yml", ref: "refs/heads/main" }] } }];
  k.pr(2, "feature/doc", DOC);
  await k.enqueue(2);
  await k.settle();
  expect(merges(k)).toEqual([]);
  expect(k.change(2).state).toBe("ci_failed");
});

const ORG = ".github/workflows/org.yml";
const orgRule = { type: "workflows", parameters: { workflows: [{ repository_id: 123, path: ORG, ref: "refs/heads/main" }] } };
/** Workflow run `id` of the organization's required workflow, as GitHub lists it on a commit. */
const orgRun = (id: number, more: object = {}) => ({ id, event: "pull_request", workflow_id: 7, path: ORG, workflow_url: `https://api.github.com/repos/${REPO}/actions/required_workflows/7`, status: "completed", conclusion: "success", ...more });

/** PR 2 through one pass, another app's check green on it, in a repo whose base has `rule`: what merged. */
async function besideAGreenApp(rule: object, more: (k: Kit) => void): Promise<string[]> {
  const k = deployOnly({ ciTimeoutMs: 120_000 });
  k.gh.moreRules = [rule];
  k.gh.runs = () => [check({ name: "unrelated", app: { slug: "other-app" } })];
  k.pr(2, "feature/doc", DOC);
  await k.enqueue(2);
  more(k);
  await k.train.step(REPO);
  return merges(k);
}

test("a workflow the organization requires must pass itself: another app's green check isn't it", async () => {
  const merged = async (...runs: object[]) => (await besideAGreenApp(orgRule, (k) => (k.gh.shaRuns = () => runs))).length === 1;
  expect(await merged()).toBe(false);
  expect(await merged(orgRun(5, { status: "in_progress", conclusion: null }))).toBe(false);
  expect(await merged(orgRun(5, { conclusion: "action_required" }))).toBe(false);
  // The repo's own workflow file of that path.
  expect(await merged(orgRun(5, { workflow_url: `https://api.github.com/repos/${REPO}/actions/workflows/7` }))).toBe(false);
  expect(await merged(orgRun(5), orgRun(6, { conclusion: "failure" }))).toBe(false);
  expect(await merged(orgRun(5, { conclusion: "failure" }), orgRun(6))).toBe(true);
  expect(await merged(orgRun(5, { conclusion: "skipped" }))).toBe(true);
});

test("a required workflow is told from the repo's own run of that file, and from another repo's of the same path", async () => {
  const ordinary = { workflow_id: 8, workflow_url: `https://api.github.com/repos/${REPO}/actions/workflows/8` };
  const from = (...ids: number[]) => ({ type: "workflows", parameters: { workflows: ids.map((repository_id) => ({ repository_id, path: ORG })) } });
  const merged = async (rule: object, ...runs: object[]) => (await besideAGreenApp(rule, (k) => (k.gh.shaRuns = () => runs))).length === 1;
  expect(await merged(from(1), orgRun(5, { ...ordinary, event: "push" }))).toBe(false);
  expect(await merged(from(1), orgRun(5, { ...ordinary, event: "push" }), orgRun(6))).toBe(true);
  expect(await merged(from(123, 456), orgRun(5))).toBe(false);
  expect(await merged(from(123, 456), orgRun(5), orgRun(6, { workflow_id: 9 }))).toBe(true);
  // A rule listed twice, by two rulesets, is one workflow; its run for each event counts.
  expect(await merged(from(123, 123), orgRun(5))).toBe(true);
  expect(await merged(from(123), orgRun(5, { status: "in_progress", conclusion: null }), orgRun(6, { event: "pull_request_target" }))).toBe(false);
});

test("Code Quality, where the repo has it on and a rule requires it, must have finished on the head; off, the rule asks nothing", async () => {
  const rule = { type: "code_quality", parameters: { severity: "errors" } };
  const run = (more: object = {}) => ({ id: 9, event: "dynamic", workflow_id: 3, path: QUALITY_PATH, status: "completed", conclusion: "success", ...more });
  const merged = async (state: string | undefined, ...runs: object[]) => {
    const out = await besideAGreenApp(rule, (k) => {
      k.trainFile(["unrelated"]);
      if (state) k.gh.moreWorkflows = [{ name: "CodeQL", path: QUALITY_PATH, state }];
      k.gh.shaRuns = () => runs;
    });
    return out.length === 1;
  };
  expect([await merged("active"), await merged("active", run({ status: "in_progress", conclusion: null })), await merged("active", run())]).toEqual([false, false, true]);
  expect([await merged(undefined), await merged("disabled_manually")]).toEqual([true, true]);
  // The check GitHub's docs name, should it show.
  const shown = (over: object) => besideAGreenApp(rule, (k) => {
    k.trainFile(["unrelated"]);
    k.gh.runs = () => [check({ name: "unrelated" }), check({ id: 2, name: "CodeQL - Code Quality", app: { slug: "github-advanced-security" }, ...over })];
  });
  expect([await shown({ status: "in_progress", conclusion: null }), await shown({})]).toEqual([[], ["merge #2"]]);
});

test("a Code Quality rule in a repo with it off isn't CI: a PR no workflow runs on merges on its review", async () => {
  const k = deployOnly();
  k.gh.moreRules = [{ type: "code_quality", parameters: { severity: "all" } }];
  k.pr(2, "feature/doc", DOC);
  await k.enqueue(2);
  const at = k.clock.ms;
  await k.train.step(REPO);
  expect(merges(k)).toEqual(["merge #2"]);
  expect(k.clock.ms - at).toBeLessThan(60_000);
});

test("a workflow known to be required stays so while the base's rules can't be read again", async () => {
  const k = deployOnly({ ciTimeoutMs: 20 * 60_000, pollIntervalMs: 15_000 });
  k.gh.moreRules = [orgRule];
  k.gh.runs = () => [check({ name: "unrelated", app: { slug: "other-app" } })];
  k.pr(2, "feature/doc", DOC);
  await k.enqueue(2);
  const start = k.clock.ms;
  k.gh.shaRuns = () => {
    k.gh.unreadable = ["rules"];
    return k.clock.ms - start < 15 * 60_000 ? [] : [orgRun(5)];
  };
  await k.train.step(REPO);
  expect(merges(k)).toEqual(["merge #2"]);
  expect(k.clock.ms - start).toBeGreaterThanOrEqual(15 * 60_000);
});

test("a check the base requires since is waited for while it runs, though the rules can't be read again", async () => {
  const k = kit({ ciTimeoutMs: 120_000 });
  k.trainFile(["check"]);
  await k.train.ciConfig(REPO, "main");
  k.clock.ms += 20 * 60_000;
  k.gh.required = ["integration"];
  k.gh.unreadable = ["rules"];
  k.gh.runs = () => [check(), check({ id: 6, name: "integration", status: "in_progress", conclusion: null })];
  k.pr(2, "feature/doc", DOC);
  await k.enqueue(2);
  await k.train.step(REPO);
  expect(merges(k)).toEqual([]);
});

for (const read of ["again", "at all"]) {
  test(`a check the repo's own file names is waited for though the base's rules can't be read ${read}, beside an unrelated green one`, async () => {
    const k = kit({ ciTimeoutMs: 120_000 });
    k.commitMain({ ".github/workflows/ci.yml": "name: CI\non: pull_request\njobs:\n  integration:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n" });
    k.trainFile(["integration"]);
    if (read === "again") await k.train.ciConfig(REPO, "main");
    k.clock.ms += 20 * 60_000;
    k.gh.unreadable = ["rules"];
    k.gh.runs = () => [check({ name: "unrelated", app: { slug: "other-app" } })];
    k.pr(2, "feature/doc", DOC);
    await k.enqueue(2);
    await k.train.step(REPO);
    expect(merges(k)).toEqual([]);
    expect(k.change(2).state).toBe("ci_failed");
  });
}

test("rulesets that name only the train's own check, on a branch that doesn't say what its classic protection requires: no merge on the review alone", async () => {
  const k = deployOnly();
  k.gh.required = ["fleetd/train"];
  k.gh.unreadable = ["contexts"];
  k.pr(3, "fleetd/T3-x", { "x.md": "x\n" });
  await k.enqueue(3);
  await k.settle();
  expect(merges(k)).toEqual([]);
  expect(k.change(3).state).toBe("ci_failed");
});

for (const late of ["a check run", "a commit status"]) {
  test(`a ruleset's check passed, on a branch that doesn't say what its classic protection requires: ${late} still going is waited for`, async () => {
    const k = kit();
    k.gh.required = ["smoke"];
    k.gh.unreadable = ["contexts"];
    k.pr(3, "fleetd/T3-x", { "x.md": "x\n" });
    await k.enqueue(3);
    let reads = 0;
    const early: string[] = [];
    const smoke = check({ id: 6, name: "smoke" });
    k.gh.runs = () => {
      const going = reads++ < 8;
      if (going) early.push(...merges(k));
      const integration = going ? { status: "in_progress", conclusion: null } : {};
      if (late === "a check run") return [smoke, check({ name: "integration", ...integration })];
      k.gh.provider = () => [["ci/integration", going ? "pending" : "success"]];
      return [smoke];
    };
    await k.settle();
    expect(reads).toBeGreaterThan(8);
    expect(early).toEqual([]);
    expect(merges(k)).toEqual(["merge #3"]);
  });
}

test("there, a green check beside the ruleset's isn't it: alone or for a batch, the PR waits for that one too", async () => {
  const k = kit({ ciTimeoutMs: 120_000 });
  k.gh.required = ["smoke"];
  k.gh.unreadable = ["contexts"];
  k.gh.runs = () => [check({ name: "preview" })];
  k.pr(3, "fleetd/T3-x", { "x.md": "x\n" });
  await k.enqueue(3);
  expect(await ownCi(k.train, REPO, k.change(3), "main")).toContain("smoke");
  await k.settle();
  expect(merges(k)).toEqual([]);
});

test("there, a green commit status isn't the PR's CI while its workflow is still to start", async () => {
  const k = deployOnly({ ciTimeoutMs: 120_000 });
  k.commitMain({ ".github/workflows/ci.yml": `on: pull_request\n${job}` });
  k.gh.required = ["fleetd/train"];
  k.gh.unreadable = ["contexts"];
  k.gh.provider = () => [["preview", "success"]];
  k.pr(3, "fleetd/T3-x", { "x.md": "x\n" });
  await k.enqueue(3);
  await k.settle();
  expect(merges(k)).toEqual([]);
});

test("there, a commit status the repo's file names is the PR's CI, though a workflow deploys main", async () => {
  const k = deployOnly({ ciTimeoutMs: 120_000 });
  k.gh.unreadable = ["contexts"];
  k.trainFile(["external-ci"]);
  k.gh.provider = () => [["external-ci", "success"]];
  k.pr(3, "fleetd/T3-x", { "x.md": "x\n" });
  await k.enqueue(3);
  await k.settle();
  expect(merges(k)).toEqual(["merge #3"]);
});

/** A restarted train can take a pass to pick up the queued PR. */
async function runQueued(k: Kit, train: Kit["train"]): Promise<void> {
  for (let i = 0; i < 5 && k.change(3).state === "ready"; i++) {
    k.clock.ms += 61_000;
    await train.step(REPO);
  }
}

test("what the classic protection required when last read is waited for while the branch doesn't say, after a restart too; a ruleset's old check isn't", async () => {
  const k = kit({ ciTimeoutMs: 120_000 });
  k.gh.classicChecks = ["integration"];
  let train = k.train;
  const read = async (ruleset: string) => {
    k.gh.required = [ruleset];
    k.clock.ms += 20 * 60_000;
    const { requiredChecks, requiredComplete } = await train.ciConfig(REPO, "main");
    return [requiredChecks, requiredComplete];
  };
  expect(await read("smoke")).toEqual([["integration", "smoke"], true]);
  k.gh.unreadable = ["contexts"];
  expect(await read("smoke")).toEqual([["integration", "smoke"], false]);
  expect(await read("unit")).toEqual([["integration", "unit"], false]);
  train = k.restarted();
  expect(await read("unit")).toEqual([["integration", "unit"], false]);
  k.gh.runs = () => [check({ name: "unit" })];
  k.pr(3, "fleetd/T3-x", { "x.md": "x\n" });
  await k.enqueue(3);
  await runQueued(k, train);
  expect(merges(k)).toEqual([]);
  k.gh.unreadable = [];
  k.gh.classicChecks = [];
  expect(await read("unit")).toEqual([["unit"], true]);
  k.gh.unreadable = ["contexts"];
  expect(await read("unit")).toEqual([["unit"], false]);
});

for (const restart of [false, true]) {
  for (const [source, unreadable] of [
    ["classic", ["contexts"]],
    ["classic", ["rules"]],
    ["classic", ["contexts", "rules"]],
    ["classic", ["workflows"]],
    ["ruleset", ["rules"]],
    ["organization workflow", ["rules"]],
    ["train.json", ["train.json"]],
  ] as const) {
    test(`the train waits for the last known ${source} requirement with ${unreadable.join(" and ")} unavailable, ${restart ? "after a restart" : "without a restart"}`, async () => {
      const k = kit({ ciTimeoutMs: 120_000 });
      k.gh.required = ["smoke"];
      if (source === "classic") k.gh.classicChecks = ["integration"];
      if (source === "ruleset") k.gh.required.push("integration");
      if (source === "organization workflow") k.gh.moreRules = [orgRule];
      if (source === "train.json") k.trainFile(["integration"]);
      k.gh.runs = () => [check({ name: "smoke" })];
      k.pr(3, "feature/doc", DOC);
      await k.enqueue(3);
      if (source === "organization workflow") expect((await k.train.ciConfig(REPO, "main")).gates?.ruled).toBe(true);
      else expect(await k.train.namedChecks(REPO, "main")).toContain("integration");

      k.gh.unreadable = [...unreadable];
      k.clock.ms += 20 * 60_000;
      const train = restart ? k.restarted() : k.train;
      await runQueued(k, train);
      expect(merges(k)).toEqual([]);
      expect(k.change(3).state).toBe("ci_failed");
    });
  }
}

// What a restarted train merges is what one that kept running does, however the requirements were read before and now.
// `integration` is the classic protection's: once GitHub listed it, no merge without it.
for (const [before, saved] of [["nothing", undefined], ["an incomplete set", ["contexts"]], ["a complete set", []]] as const) {
  for (const [now, unreadable] of [
    ["everything", []],
    ["all but the classic contexts", ["contexts"]],
    ["all but the rules", ["rules"]],
    ["all but train.json", ["train.json"]],
    ["nothing", ["contexts", "rules", "workflows", "train.json"]],
  ] as const) {
    for (const reports of ["a commit status", "a check run"]) {
      test(`${before} read before, ${now} now, another required check green as ${reports}: a restarted train merges what a running one does`, async () => {
        const merged: string[][] = [];
        for (const restart of [false, true]) {
          const k = kit({ ciTimeoutMs: 120_000 });
          k.gh.required = ["smoke"];
          k.gh.classicChecks = ["integration"];
          if (saved) {
            k.gh.unreadable = [...saved];
            await k.train.namedChecks(REPO, "main");
            k.clock.ms += 20 * 60_000;
          }
          k.gh.unreadable = [...unreadable];
          k.gh.runs = () => (reports === "a check run" ? [check({ name: "smoke" })] : []);
          if (reports === "a commit status") k.gh.provider = () => [["smoke", "success"]];
          k.pr(3, "feature/doc", DOC);
          await k.enqueue(3);
          await runQueued(k, restart ? k.restarted() : k.train);
          merged.push(merges(k));
        }
        expect(merged[1]).toEqual(merged[0]!);
        const listed = saved?.length === 0 || !(unreadable as readonly string[]).includes("contexts");
        if (listed) expect(merged[0]).toEqual([]);
      });
    }
  }
}

test("an empty saved rules list cannot hide a pending required status when the next rules request fails", async () => {
  for (const restart of [false, true]) {
    const k = kit({ ciTimeoutMs: 120_000 });
    k.gh.classicChecks = ["smoke"];
    k.gh.unreadable = ["contexts"];
    await k.train.ciConfig(REPO, "main");
    k.clock.ms += 20 * 60_000;
    k.gh.required = ["integration"];
    k.gh.unreadable = ["rules"];
    k.gh.runs = () => [check({ name: "smoke" })];
    k.gh.provider = () => [["integration", "pending"]];
    k.pr(3, "feature/doc", DOC);
    await k.enqueue(3);
    await runQueued(k, restart ? k.restarted() : k.train);
    expect(merges(k)).toEqual([]);
    expect(k.change(3).state).toBe("ci_failed");
  }
});

// Isolate each refresh on its own base. A zero timeout gives the real CI decision after one poll.
const refreshes = ["", "contexts", "branch"].flatMap((branch) =>
  ["", "omit-rules", "rules"].flatMap((rules) =>
    ["", "omit-workflows", "deny-workflows"].flatMap((workflows) =>
      ["empty-settings", "", "deny-settings"].map((file) => [branch, rules, workflows, file].filter(Boolean)))));

for (const saved of ["nothing", "empty", "partial", "full"]) {
  test(`only fresh sources can narrow the statuses judged (previous read: ${saved})`, async () => {
    for (const restart of [false, true]) {
      const k = kit({ ciTimeoutMs: 0 });
      k.pr(3, "feature/doc", DOC);
      const change = await k.enqueue(3);
      if (saved !== "nothing") {
        k.gh.classicChecks = saved === "full" ? ["smoke"] : [];
        k.gh.required = saved === "empty" ? [] : ["integration"];
        k.gh.unreadable = saved === "partial" ? ["contexts"] : [];
        for (const i of refreshes.keys()) await k.train.namedChecks(REPO, `base-${i}`);
        // Force a refresh even while the old train.json would still be cached.
        k.train.ciConfigs.clear();
      }
      const train = restart ? k.restarted() : k.train;
      k.gh.classicChecks = ["smoke"];
      k.gh.required = ["integration"];
      k.gh.runs = () => [check({ name: "smoke" })];
      for (const [i, unreadable] of refreshes.entries()) {
        const base = `base-${i}`;
        k.gh.unreadable = unreadable;
        const why = JSON.stringify({ saved, restart, unreadable });
        const decide = async () => (await train.waitCi(change, REPO, change.headSha, base, undefined, [])).kind;
        k.gh.provider = () => [["integration", "pending"]];
        expect(await decide(), why).toBe("timeout");
        // Even a requirement that hasn't reported yet blocks as soon as either read named it.
        if (saved === "partial" || saved === "full" || !(unreadable.includes("rules") || unreadable.includes("omit-rules"))) {
          k.gh.provider = () => [];
          expect(await decide(), why).toBe("timeout");
        }
        // An absent train.json is a successful read of an empty configuration.
        const complete = unreadable.every((part) => part === "empty-settings");
        k.gh.provider = () => [["integration", "success"], ["other", "pending"]];
        expect(await decide(), why).toBe(complete ? "green" : "timeout");
      }
    }
  });
}

test("a complete read replaces removed requirements even if the next read after restart fails", async () => {
  const k = kit({ ciTimeoutMs: 120_000 });
  k.gh.classicChecks = ["integration"];
  k.gh.required = ["unit"];
  k.gh.moreRules = [orgRule];
  k.trainFile(["external"]);
  expect(await k.train.namedChecks(REPO, "main")).toEqual(["integration", "unit", "external"]);
  k.gh.classicChecks = [];
  k.gh.required = ["smoke"];
  k.gh.moreRules = [];
  k.trainFile([]);
  k.clock.ms += 20 * 60_000;
  expect(await k.train.namedChecks(REPO, "main")).toEqual(["smoke"]);
  k.gh.runs = () => [check({ name: "smoke" })];
  k.pr(3, "feature/doc", DOC);
  await k.enqueue(3);
  k.gh.unreadable = ["rules", "train.json"];
  const train = k.restarted();
  expect(await train.namedChecks(REPO, "main")).toEqual(["smoke"]);
  await runQueued(k, train);
  expect(merges(k)).toEqual(["merge #3"]);
});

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

const HOUR = 60 * 60_000;
/**
 * A repo with no workflow, where Vercel last reported two hours ago on main's newest commit, `silent` more were pushed since, half
 * an hour apart, and PR 6 was pushed just now. `late`: when Vercel reports on the PR's head after all.
 */
function vercel(silent: number, late?: number): Kit {
  const k = deployOnly();
  k.gh.noCi = true;
  const now = k.clock.ms;
  const last = k.gh.headOf("main")!;
  k.gh.pushedAt.set(last, now - 2 * HOUR);
  for (let i = 0; i < silent; i++) {
    k.commitMain({ [`later${i}.md`]: "x\n" });
    k.gh.pushedAt.set(k.gh.headOf("main")!, now - 1.5 * HOUR + i * HOUR / 2);
  }
  k.pr(6, "fleetd/T6-x", { "x.md": "x\n" });
  const head = k.gh.headOf("fleetd/T6-x")!;
  k.gh.pushedAt.set(head, now);
  k.gh.provider = (sha) => (sha === last ? [["Vercel", "success", now - 2 * HOUR + 60_000]] : sha === head && late !== undefined && k.clock.ms >= now + late ? [["Vercel", "success", now + late]] : []);
  return k;
}

test("a provider silent on the two pushes after its last report is gone: the PR merges on its review alone", async () => {
  const k = vercel(2);
  await k.enqueue(6);
  await k.settle();
  expect(merges(k)).toEqual(["merge #6"]);
  expect(k.host.told.filter((t) => t.includes("merged on its review alone: no CI runs on it"))).toHaveLength(1);
});

for (const silent of [1, 2]) test(`a provider that is only late is waited for: silent on ${silent} of main's pushes, and on the PR's head for ten minutes`, async () => {
  const k = vercel(silent, 10 * 60_000);
  const start = k.clock.ms;
  await k.enqueue(6);
  await k.settle();
  expect(merges(k)).toEqual(["merge #6"]);
  expect(k.clock.ms - start).toBeGreaterThanOrEqual(10 * 60_000);
  expect(k.host.told).toEqual([]);
});

test("a provider silent on the PR's head alone is waited for, and the note names it and where it last reported", async () => {
  const k = vercel(0);
  await k.enqueue(6);
  await k.settle();
  expect(merges(k)).toEqual([]);
  expect(k.host.sends.map(([, text]) => text).join("\n")).toContain(`The last check seen was Vercel (ci.example.invalid), on ${k.gh.headOf("main")!.slice(0, 12)}.`);
});

test("silence on main says nothing of a provider that reports on PRs alone", async () => {
  const k = vercel(2);
  const old = k.gh.headOf("fleetd/T6-x")!;
  k.gh.pushedAt.set(old, k.clock.ms - 3 * HOUR);
  const at = k.clock.ms - 2.5 * HOUR;
  k.gh.provider = (sha) => (sha === old ? [["ci/circleci: build", "success", at]] : []);
  await k.enqueue(6);
  // The train's own rebase makes the head CircleCI is still to report on.
  k.commitMain({ "other.md": "o\n" });
  k.gh.pushedAt.set(k.gh.headOf("main")!, k.clock.ms - HOUR / 4);
  await k.settle();
  expect(k.change(6).headSha).not.toBe(old);
  expect(merges(k)).toEqual([]);
});

test("a push no review saw counts: the provider that reported on it was silent on one push since", async () => {
  const k = vercel(1);
  const branch = "fleetd/T6-x";
  const old = k.gh.headOf(branch)!;
  k.gh.pushedAt.set(old, k.clock.ms - HOUR);
  k.pr(6, branch, { "x.md": "y\n" });
  k.gh.pushedAt.set(k.gh.headOf(branch)!, k.clock.ms - HOUR / 2);
  const before = k.gh.provider!;
  const at = k.clock.ms - HOUR * 0.9;
  k.gh.provider = (sha) => (sha === old ? [["Vercel", "success", at]] : before(sha));
  await k.enqueue(6);
  await k.settle();
  expect(merges(k)).toEqual([]);
});

test("two silent pushes no review saw make a provider gone", async () => {
  const k = vercel(0);
  const branch = "fleetd/T6-x";
  k.gh.pushedAt.set(k.gh.headOf(branch)!, k.clock.ms - HOUR);
  k.pr(6, branch, { "x.md": "y\n" });
  k.gh.pushedAt.set(k.gh.headOf(branch)!, k.clock.ms - HOUR / 2);
  await k.enqueue(6);
  await k.settle();
  expect(merges(k)).toEqual(["merge #6"]);
});

test("a provider that reported on another PR since is still there", async () => {
  const k = vercel(1);
  k.gh.pushedAt.set(k.gh.headOf("fleetd/T6-x")!, k.clock.ms - HOUR / 3);
  k.pr(7, "fleetd/T7-y", { "y.md": "y\n" });
  const [other, before, at] = [k.gh.headOf("fleetd/T7-y")!, k.gh.provider!, k.clock.ms - HOUR / 2];
  k.gh.pushedAt.set(other, at);
  k.gh.provider = (sha) => (sha === other ? [["Vercel", "success", at]] : before(sha));
  await k.enqueue(6);
  await k.settle();
  expect(merges(k)).toEqual([]);
  expect(k.host.sends.map(([, text]) => text).join("\n")).toContain(`The last check seen was Vercel (ci.example.invalid), on ${other.slice(0, 12)}.`);
});

test("a provider's report on another PR still counts once that PR has a newer push", async () => {
  const k = vercel(1);
  k.gh.pushedAt.set(k.gh.headOf("fleetd/T6-x")!, k.clock.ms - HOUR / 3);
  const push = (text: string, at: number) => {
    k.pr(7, "fleetd/T7-y", { "y.md": text });
    k.gh.pushedAt.set(k.gh.headOf("fleetd/T7-y")!, at);
    return k.gh.headOf("fleetd/T7-y")!;
  };
  const [other, before, at] = [push("y\n", k.clock.ms - HOUR * 0.6), k.gh.provider!, k.clock.ms - HOUR / 2];
  k.gh.provider = (sha) => (sha === other ? [["Vercel", "success", at]] : before(sha));
  push("z\n", k.clock.ms);
  await k.enqueue(6);
  await k.settle();
  expect(merges(k)).toEqual([]);
  expect(k.host.sends.map(([, text]) => text).join("\n")).toContain(`The last check seen was Vercel (ci.example.invalid), on ${other.slice(0, 12)}.`);
});

const MINUTE = 60_000;
/** Pushes PR `n`'s branch `ago` minutes before now: the head it gets. */
function pushOf(k: Kit, n: number, ago: number): string {
  k.pr(n, `fleetd/T${n}-x`, { [`${n}.md`]: `${ago}\n` });
  const sha = k.gh.headOf(`fleetd/T${n}-x`)!;
  k.gh.pushedAt.set(sha, k.clock.ms - ago * MINUTE);
  return sha;
}
/** Has `count` pushes to a branch no PR of the test is about, all `ago` minutes before now, `gone` of them the branch's removal. */
function burstOf(k: Kit, count: number, ago: number, gone = 0): void {
  pushOf(k, 8, ago);
  const [none, shas] = ["0".repeat(40), Array.from({ length: count }, (_, i) => `${i + 1}`.padStart(40, "a"))];
  writeFileSync(join(k.origin, "logs/refs/heads/fleetd/T8-x"), shas.map((sha, i) => `${i < gone ? `${sha} ${none}` : `${none} ${sha}`} x <x@example.invalid> 0 +0000\tpush\n`).join(""));
  for (const sha of [none, ...shas]) k.gh.pushedAt.set(sha, k.clock.ms - ago * MINUTE);
}
/** Vercel reported on main `main` minutes ago, just after its push, and 50 minutes ago on PR 7, pushed `other` minutes ago; PR 6 was pushed 70 and 25 minutes ago. */
function ranAgain(main: number, other: number): { k: Kit; on: string } {
  const k = deployOnly();
  k.gh.noCi = true;
  const [now, tip] = [k.clock.ms, k.gh.headOf("main")!];
  k.gh.pushedAt.set(tip, now - (main + 10) * MINUTE);
  const on = pushOf(k, 7, other);
  for (const ago of [70, 25]) pushOf(k, 6, ago);
  k.gh.provider = (sha) => (sha === tip ? [["Vercel", "success", now - main * MINUTE]] : sha === on ? [["Vercel", "success", now - 50 * MINUTE]] : []);
  return { k, on };
}

test("a provider that reported on another PR on an old push, run again since, is still there", async () => {
  const { k } = ranAgain(110, 180);
  await k.enqueue(6);
  await k.settle();
  expect(merges(k)).toEqual([]);
});

test("a report the train never read may be missing from a full list of pushes: none from before the list's CI is over counts", async () => {
  const { k } = ranAgain(110, 55);
  burstOf(k, 100, 1);
  await k.enqueue(6);
  await k.settle();
  expect(merges(k)).toEqual([]);
});

for (const [what, main, other, burst, then] of [
  ["a hundred pushes", 110, 55, 0, (k: Kit) => burstOf(k, 100, 1)],
  ["the one push that takes it off a full list", 190, 180, 97, (k: Kit) => void pushOf(k, 9, 1)],
] as const) test(`a report the train has read stays read after ${what}: the PR waits, and the note names its commit`, async () => {
  const { k, on } = ranAgain(main, other);
  if (burst > 0) burstOf(k, burst, 150);
  const change = await k.enqueue(6);
  expect(await k.train.withoutCi(change, "main", true)).toBe(false);
  then(k);
  expect((await k.train.github.pushes(REPO)).pushes.map((p) => p.sha)).not.toContain(on);
  await k.settle();
  expect(merges(k)).toEqual([]);
  expect(k.host.sends.map(([, text]) => text).join("\n")).toContain(`The last check seen was Vercel (ci.example.invalid), on ${on.slice(0, 12)}.`);
});

/**
 * PR 6, pushed ten minutes ago, waits for Vercel, which reported two minutes ago on main's push of half an hour ago. Then
 * main gets ten pushes, `gap` minutes apart, so its ten newest commits show Vercel no more. `then` runs before them.
 */
async function leftMain(gap: number, then: (k: Kit) => unknown = () => {}): Promise<{ k: Kit; tip: string }> {
  const k = kit();
  k.gh.noCi = true;
  k.gh.runs = () => [];
  const [now, tip] = [k.clock.ms, k.gh.headOf("main")!];
  k.gh.pushedAt.set(tip, now - 30 * MINUTE);
  k.gh.provider = (sha) => (sha === tip ? [["Vercel", "success", now - 2 * MINUTE]] : []);
  pushOf(k, 6, 10);
  expect(await k.train.withoutCi(await k.enqueue(6), "main", true)).toBe(false);
  await then(k);
  for (let i = 0; i < 10; i++) {
    k.clock.ms += gap * MINUTE;
    k.commitMain({ [`main${i}.md`]: "x\n" });
    k.gh.pushedAt.set(k.gh.headOf("main")!, k.clock.ms);
  }
  return { k, tip };
}

test("a check read on main is waited for once ten pushes in a minute hide its report, and the note names its commit", async () => {
  const { k, tip } = await leftMain(0.1);
  await k.settle();
  expect(merges(k)).toEqual([]);
  expect(k.host.sends.map(([, text]) => text).join("\n")).toContain(`The last check seen was Vercel (ci.example.invalid), on ${tip.slice(0, 12)}.`);
});

test("so it is when its newest report is one on another PR", async () => {
  const { k } = await leftMain(0.1, async (k) => {
    const [other, before, at] = [pushOf(k, 7, 1), k.gh.provider!, k.clock.ms];
    k.gh.provider = (sha) => (sha === other ? [["Vercel", "success", at]] : before(sha));
    await k.train.github.statuses(REPO, other);
  });
  await k.settle();
  expect(merges(k)).toEqual([]);
});

test("a check read on main whose provider is gone is let go once main's later pushes had their time", async () => {
  const { k } = await leftMain(16);
  await k.settle();
  expect(merges(k)).toEqual(["merge #6"]);
  expect(k.host.told.filter((t) => t.includes("merged on its review alone: no CI runs on it"))).toHaveLength(1);
});

/** CircleCI's `build` on the commits of `on`, done `at` minutes from the kit's now. */
function circle(k: Kit, on: [sha: string, at: number][]): void {
  const now = k.clock.ms;
  k.gh.runs = (ref) => on.filter(([sha]) => sha === (k.gh.headOf(ref) ?? ref)).map(([sha, at]) => check({ id: on.findIndex(([s]) => s === sha) + 7, name: "build", app: { slug: "circleci" }, html_url: "https://circleci.com/x", completed_at: new Date(now + at * MINUTE).toISOString() }));
}

for (const [by, first] of [
  ["the poll of main's CI", async (k: Kit) => {
    circle(k, [[k.gh.headOf("main")!, -2], [pushOf(k, 7, 5), -1]]);
    await k.train.mainCiPass(REPO, PROJECT);
    await k.train.github.checkRuns(REPO, k.gh.headOf("fleetd/T7-x")!);
  }],
  ["the poll of main's CI while another PR merges", async (k: Kit) => {
    circle(k, [[k.gh.headOf("main")!, -2], [pushOf(k, 7, 5), -1]]);
    await k.enqueue(7);
    await k.settle();
    expect(merges(k)).toEqual(["merge #7"]);
  }],
  ["the watch after a merge", async (k: Kit) => {
    pushOf(k, 7, 5);
    await k.enqueue(7);
    await k.settle();
    circle(k, [[k.gh.headOf("main")!, 1], [pushOf(k, 9, 5), 2]]);
    const { watchPass } = await import("../src/hub/train/watch.ts");
    await watchPass(k.train, REPO);
    await k.train.github.checkRuns(REPO, k.gh.headOf("fleetd/T9-x")!);
  }],
] as const) test(`a check read on main by ${by} is waited for after another PR's newer report and ten quick pushes to main`, async () => {
  const k = kit();
  k.gh.noCi = true;
  k.gh.runs = () => [];
  k.gh.pushedAt.set(k.gh.headOf("main")!, k.clock.ms - 30 * MINUTE);
  await first(k);
  const before = merges(k);
  for (let i = 0; i < 10; i++) {
    k.clock.ms += 6000;
    k.commitMain({ [`main${i}.md`]: "x\n" });
    k.gh.pushedAt.set(k.gh.headOf("main")!, k.clock.ms);
  }
  pushOf(k, 6, 1);
  await k.enqueue(6);
  await k.settle();
  expect(merges(k)).toEqual(before);
  expect(k.change(6).state).toBe("ci_failed");
});

test("a check on both main and an earlier push of the PR is let go once main's later pushes had their time", async () => {
  const k = kit();
  k.gh.noCi = true;
  k.gh.runs = () => [];
  const [now, tip] = [k.clock.ms, k.gh.headOf("main")!];
  k.gh.pushedAt.set(tip, now - 30 * MINUTE);
  const old = pushOf(k, 6, 20);
  pushOf(k, 6, 10);
  k.gh.provider = (sha) => (sha === tip ? [["Vercel", "success", now - 2 * MINUTE]] : sha === old ? [["Vercel", "success", now - 18 * MINUTE]] : []);
  expect(await k.train.withoutCi(await k.enqueue(6), "main", true)).toBe(false);
  for (let i = 0; i < 10; i++) {
    k.clock.ms += 16 * MINUTE;
    k.commitMain({ [`main${i}.md`]: "x\n" });
    k.gh.pushedAt.set(k.gh.headOf("main")!, k.clock.ms);
  }
  await k.settle();
  expect(merges(k)).toEqual(["merge #6"]);
});

test("the note names the commit of a check that the train last read by main's name", async () => {
  const k = kit();
  k.gh.noCi = true;
  const [now, tip] = [k.clock.ms, k.gh.headOf("main")!];
  k.gh.pushedAt.set(tip, now - 30 * MINUTE);
  k.gh.runs = (sha) => {
    if (sha !== "main" && sha !== tip) return [];
    const done = k.clock.ms >= now + 13 * MINUTE;
    return [check({ name: "build", app: { slug: "circleci" }, status: done ? "completed" : "in_progress", conclusion: done ? "success" : null, started_at: new Date(now - 20 * MINUTE).toISOString(), completed_at: done ? new Date(now + 13 * MINUTE).toISOString() : null })];
  };
  pushOf(k, 6, 10);
  await k.enqueue(6);
  await k.settle();
  expect(k.host.sends.map(([, text]) => text).join("\n")).toContain(`The last check seen was build (circleci), on ${tip.slice(0, 12)}.`);
});

test("a commit status read by a branch's name is kept with its commit", async () => {
  const k = vercel(0);
  await k.train.github.statuses(REPO, "main");
  expect([...k.train.github.reported.get(REPO)!.values()].flatMap((on) => [...on.keys()])).toEqual([k.gh.headOf("main")!]);
});

// Minutes ago: main's push that Vercel reported on, a minute later; main's silent one after it; and the PR's pushes.
for (const [what, main, silent, own] of [["the PR's two pushes", 60, undefined, [40, 20]], ["main's next push and the PR's", 1200, 1180, [25]]] as const)
  test(`a short list of pushes is all there were: silent on ${what} soon after the first one, the provider is gone`, async () => {
    const k = kit();
    k.gh.noCi = true;
    k.gh.runs = () => [];
    const [now, tip] = [k.clock.ms, k.gh.headOf("main")!];
    k.gh.pushedAt.set(tip, now - main * MINUTE);
    k.gh.provider = (sha) => (sha === tip ? [["Vercel", "success", now - (main - 1) * MINUTE]] : []);
    if (silent !== undefined) {
      k.commitMain({ "later.md": "x\n" });
      k.gh.pushedAt.set(k.gh.headOf("main")!, now - silent * MINUTE);
    }
    for (const ago of own) pushOf(k, 6, ago);
    await k.enqueue(6);
    await k.settle();
    expect(merges(k)).toEqual(["merge #6"]);
  });

test("GitHub's list of pushes is full at a hundred, removed branches counted", async () => {
  const k = kit();
  const listed = async (count: number, gone: number) => {
    burstOf(k, count, 1, gone);
    const { pushes, more } = await k.train.github.pushes(REPO, "fleetd/T8-x");
    return [pushes.length, more];
  };
  expect([await listed(99, 0), await listed(100, 0), await listed(100, 1)]).toEqual([[99, false], [100, true], [99, true]]);
});

for (const [what, first, burst, gone] of [["its provider reported before them", 13, 10, false], ["the provider was silent on a push before them", 70, 40, true]] as const)
  test(`ten pushes in a row before the first review hide nothing: ${what}`, async () => {
    const k = vercel(0);
    const [now, minute, branch] = [k.clock.ms, 60_000, "fleetd/T6-x"];
    const old = k.gh.headOf(branch)!;
    k.gh.pushedAt.set(old, now - first * minute);
    for (let i = 1; i <= 10; i++) {
      k.pr(6, branch, { "x.md": `${i}\n` });
      k.gh.pushedAt.set(k.gh.headOf(branch)!, now - (burst - i) * minute);
    }
    if (!gone) k.gh.provider = (sha) => (sha === old ? [["Vercel", "success", now - 12 * minute]] : []);
    await k.enqueue(6);
    await k.settle();
    expect(merges(k)).toEqual(gone ? ["merge #6"] : []);
  });

const iso = (hour: number) => new Date(hour * HOUR).toISOString();
const pushed = (at: Record<string, number>): Push[] => Object.entries(at).map(([sha, hour]) => ({ sha, at: hour * HOUR })).sort((a, b) => b.at - a.at);
const listed = (at: Record<string, number>, more = false) => ({ pushes: pushed(at), more });
/** A PR that opened at hour 0 with the head `now`, in a repo where `build` reported on the commits of `on`, at those hours. */
const history = (on: Record<string, number>, over: Partial<History> = {}): History => ({
  heads: ["now"], pr: async () => ({ opened: iso(0), pushes: [] }), main: async () => [], mainPushes: async () => [], others: async () => listed({ start: 0 }), known: () => undefined,
  checks: async (sha) => ({ runs: [], statuses: on[sha] === undefined ? [] : [{ context: "build", state: "success", target_url: "https://ci.example.com/x", updated_at: iso(on[sha]) }] }),
  ...over,
});
/** What the train has read: `build` of each provider, at that hour on that commit. */
const readOf = (...seen: [provider: string, sha: string, hour: number][]): Known => {
  const known: Known = new Map();
  for (const [provider, sha, hour] of seen) remember(known, sha, { runs: [], statuses: [{ context: "build", state: "success", target_url: `https://${provider}/x`, updated_at: iso(hour) }], sha });
  return known;
};

// The PR's head was pushed at hour 12, the push before it (the PR's own, or main's) at 10; it is 13 now. The check also
// reported once at hour 1: on main, or on the PR's first head for one that main never shows.
for (const last of ["main", "this PR", "another PR"]) for (const onMain of [true, false]) for (const later of [0, 1, 2]) for (const push of ["the PR's", "main's"]) for (const reviewed of [true, false]) {
  if (last === "main" && !onMain) continue;
  const counted = later === 2 && push === "main's" && !onMain ? 1 : later;
  test(`last report on ${last}, ${onMain ? "seen" : "never seen"} on main, then ${later} silent pushes, the first one ${push}, ${reviewed ? "reviewed" : "unreviewed"}: ${counted < 2 ? "waited for" : "gone"}`, async () => {
    const at = [12.5, 11, 9][later]!;
    const sha = { main: "tip", "this PR": "first", "another PR": "other" }[last]!;
    const own: Record<string, number> = push === "the PR's" ? { first: 2, mid: 10, now: 12 } : { first: 2, now: 12 };
    const h = history({ [onMain ? "tip" : "first"]: 1, [sha]: at }, {
      heads: reviewed ? Object.keys(own).reverse() : ["now"],
      pr: async () => ({ opened: iso(2), pushes: pushed(own) }),
      main: async () => (push === "the PR's" ? ["tip"] : ["mid", "tip"]),
      mainPushes: async () => pushed(push === "the PR's" ? { tip: 0 } : { mid: 10, tip: 0 }),
      others: async () => listed({ now: 12, other: at - 0.1, start: 0 }),
    });
    expect((await waitsFor(h, 13 * HOUR)) !== undefined).toBe(counted < 2);
    expect((await lastSeen(h, 13 * HOUR, []))?.sha).toBe(sha);
  });
}

// Twenty pushes half a minute apart end at hour 12, the PR's head the last of them.
for (const [what, on, before, waits] of [
  ["the last report was on the PR, just before them", { first: 11.5 }, { first: 11 }, "first"],
  ["the last report was on main, and the PR's push before them was silent", { tip: 1 }, { first: 10 }, undefined],
  ["the last report was on main, and nothing was pushed between", { tip: 1 }, {}, "tip"],
  ["another PR's earlier head had the last report, before its own twenty", { tip: 1, other: 11 }, { first: 10 }, "other"],
] as const) test(`twenty pushes in a burst: ${what}`, async () => {
  const burst = (name: string, last: number) => Object.fromEntries(Array.from({ length: 20 }, (_, i) => [i === 0 ? last === 12 ? "now" : name : `${name}${i}`, last - i / 120]));
  const own = { ...before, ...burst("own", 12) };
  const h = history(on, { pr: async () => ({ opened: iso(2), pushes: pushed(own) }), main: async () => ["tip"], others: async () => listed({ ...own, other: 10.9, ...burst("others", 11.9), start: 0 }) });
  expect((await waitsFor(h, 13 * HOUR))?.sha).toBe(waits);
});

test("a silent head's reads: each older commit once, and all the listed pushes before a provider is gone", async () => {
  const all = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`p${i}`, 100 - i]));
  const reads: string[] = [];
  const h = (on: Record<string, number>, own: Record<string, number>) => {
    const from = history(on, { pr: async () => ({ opened: iso(0), pushes: pushed(own) }), main: async () => ["tip"], others: async () => listed(all, true) });
    return { ...from, checks: (sha: string) => (reads.push(sha), from.checks(sha)) };
  };
  const looked = async (at: History) => {
    reads.length = 0;
    const last = await waitsFor(at, 102 * HOUR);
    return [last?.sha, reads.length];
  };
  // The head, one more of the PR's and main's; then the hundred pushes.
  expect(await looked(h({ tip: 90.5 }, { mid: 95, now: 100 }))).toEqual([undefined, 103]);
  // It ends at the first report that shows it is waited for.
  expect(await looked(h({ tip: 90.5, p2: 98.5 }, { mid: 95, now: 100 }))).toEqual(["p2", 6]);
  // A PR with 100 pushes of its own: each once, and main's.
  expect(await looked(h({}, { ...all, now: 101 }))).toEqual([undefined, 102]);
});

test("a silent head on a repo with 100 pushes: the train's next look within ten minutes reads the head's checks alone", async () => {
  const k = vercel(0);
  const log = join(k.origin, "logs/refs/heads/fleetd/T6-x");
  const older = Array.from({ length: 99 }, (_, i) => `${i + 1}`.padStart(40, "a"));
  writeFileSync(log, older.map((sha) => `${"0".repeat(40)} ${sha} x <x@example.invalid> 0 +0000\tpush\n`).join("") + readFileSync(log, "utf8"));
  for (const [i, sha] of older.entries()) k.gh.pushedAt.set(sha, k.clock.ms - (200 - i) * 60_000);
  const change = await k.enqueue(6);
  const calls = async () => {
    const from = k.gh.calls.length;
    await k.train.withoutCi(change, "main");
    return k.gh.calls.slice(from).filter((c) => c.some((a) => /\/(check-runs|status|statuses|activity)\b/.test(a))).length;
  };
  k.train.ciHistory.clear();
  // Each commit has two reads, check runs and statuses; the PR's push list and main's are two more.
  expect([await calls(), await calls()]).toEqual([204, 3]);
});

test("a report read before counts wherever it was, until two pushes after it are silent too", async () => {
  // The PR was pushed to at hours 10, 11 and 12, and main's one report was at hour 1; it is 13 now.
  const h = (at?: number, others = listed({ start: 0 })) => history({ tip: 1 }, {
    pr: async () => ({ opened: iso(2), pushes: pushed({ a: 10, b: 11, now: 12 }) }), main: async () => ["tip"], others: async () => others,
    known: () => (at === undefined ? undefined : readOf(["ci.example.com", "gone", at], ["elsewhere.example.com", "not it", 12.5])),
  });
  const waits = async (at?: number, others?: ReturnType<typeof listed>) => (await waitsFor(h(at, others), 13 * HOUR))?.sha;
  expect([await waits(), await waits(10.5), await waits(11.5), await waits(12.5)]).toEqual([undefined, undefined, "gone", "gone"]);
  // A full list says nothing of the 45 minutes after its first push.
  expect([await waits(1, listed({ start: 10 }, true)), await waits(1, listed({ start: 10.5 }, true)), await waits(1, listed({ start: 10.5 }))]).toEqual([undefined, "tip", undefined]);
});

test("a check known only from what was read before: main's is judged by main's pushes, a fork's PR too; another PR's isn't waited for", async () => {
  // Reported at hour 1 on `left`, no longer among main's newest commits; main was pushed to at the hours of `mains`, and it is 13 now.
  const waits = async (mains: Record<string, number>, own: Record<string, number> = { now: 12 }, on: Record<string, number> = {}) =>
    (await waitsFor(history(on, {
      heads: ["now", ...Object.keys(on)], pr: async () => ({ opened: iso(2), pushes: pushed(own) }), main: async () => Object.keys(mains).filter((sha) => sha !== "left").reverse(), mainPushes: async () => pushed(mains),
      known: () => readOf(["ci.example.com", "left", 1]),
    }), 13 * HOUR))?.sha;
  // The PR's own push is one silence, and main's are the others.
  expect([await waits({ left: 0.9 }), await waits({ left: 0.9, a: 10 })]).toEqual(["left", undefined]);
  // The PR's newest push has 15 minutes of its own.
  expect(await waits({ left: 0.9, a: 9, b: 10 }, { now: 12.9 })).toBe("left");
  // A fork's pushes aren't told.
  expect([await waits({ left: 0.9, a: 10 }, {}), await waits({ left: 0.9, a: 10, b: 11 }, {})]).toEqual(["left", undefined]);
  // Nor is it then waited for on what the fork's earlier head shows.
  expect([await waits({ left: 0.9, a: 10 }, {}, { old: 0.5 }), await waits({ left: 0.9, a: 10, b: 11 }, {}, { old: 0.5 })]).toEqual(["left", undefined]);
  // Never pushed to main.
  expect(await waits({ a: 0.9 })).toBeUndefined();
});

test("each check's reports are kept by its provider and commit, a commit's newest; one with no time or commit isn't", () => {
  const known: Known = new Map();
  const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(40)) as [string, string, string];
  const shown = (url: string, updated_at?: string) => ({ runs: [check()], statuses: [{ context: "build", state: "success", target_url: url, updated_at }] });
  remember(known, a, shown("https://a.example.com/1", iso(5)));
  remember(known, b, shown("https://a.example.com/2", iso(3)));
  remember(known, a, shown("https://a.example.com/3", iso(4)));
  remember(known, c, shown("https://c.example.com/4"));
  // Asked by a branch's name: the host doesn't say which commit it was, or does.
  remember(known, "main", shown("https://b.example.com/5", iso(6)));
  remember(known, "main", { ...shown("https://b.example.com/5", iso(6)), sha: b });
  remember(known, "main", { runs: [check({ name: "test", app: { slug: "circleci" }, completed_at: iso(7), head_sha: b })], statuses: [] });
  expect([...known.values()].map((on) => [...on.values()].map((s) => [s.provider, s.sha, s.at! / HOUR]))).toEqual([[["a.example.com", a, 5], ["a.example.com", b, 3]], [["b.example.com", b, 6]], [["circleci", b, 7]]]);
  // A busy check's oldest are let go.
  for (let i = 0; i < 1001; i++) remember(known, `${i}`.padStart(40, "0"), shown("https://b.example.com/6", iso(8)));
  expect([...known.values()].map((on) => on.size)).toEqual([2, 1000, 1]);
});

// Where a check reported, what became of that one since, and the silent pushes
// after its last report. The PR's head was pushed at hour 12; it is 13 now.
const [TIP, OLD_HEAD, OTHER] = ["a", "b", "c"].map((x) => x.repeat(40)) as [string, string, string];
for (const where of ["main", "this PR's earlier push", "both", "another PR"]) for (const since of ["still shown", "dropped out", "replaced by another PR's newer one"]) {
  const onMain = where === "main" || where === "both";
  if (!onMain && since !== "still shown") continue;
  test(`a check that reported on ${where}${onMain ? `, ${since}` : ""}: ${where === "another PR" ? "not waited for" : "waited for until two silent pushes"}`, async () => {
    const got: boolean[] = [];
    for (const last of [12.5, 11, 9]) {
      const replaced = since.startsWith("replaced");
      const on: Record<string, number> = { ...(onMain && { [TIP]: replaced ? 1 : last }), ...(where === "both" && { [OLD_HEAD]: 0.9 }), ...(where.startsWith("this") && { [OLD_HEAD]: last }), ...((replaced || where === "another PR") && { [OTHER]: last }) };
      const known: Known = new Map();
      const show = history(on).checks;
      if (onMain) remember(known, "main", { ...(await show(TIP)), sha: TIP });
      if (on[OTHER] !== undefined) remember(known, OTHER, await show(OTHER));
      // The push at hour 10 is main's for a check seen there, else the PR's. Ten of main's in a minute are no silence yet.
      const burst = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`burst${i}`, 12.9 + i / 1000]));
      const mains: Record<string, number> = since === "still shown" ? { [TIP]: 0.5, ...(onMain && { mid: 10 }) } : { [TIP]: 0.5, mid: 10, ...burst };
      const own = { [OLD_HEAD]: 0.8, ...(!onMain && { mid: 10 }), now: 12 };
      const h = history(on, {
        heads: ["now", OLD_HEAD], pr: async () => ({ opened: iso(0.8), pushes: pushed(own) }), main: async () => Object.keys(mains).reverse().slice(0, 10), mainPushes: async () => pushed(mains), known: () => known,
        checks: async (sha) => {
          const shown = await show(sha);
          remember(known, sha, shown);
          return shown;
        },
      });
      got.push((await waitsFor(h, 13 * HOUR)) !== undefined);
    }
    expect(got).toEqual(where === "another PR" ? [false, false, false] : [true, true, false]);
  });
}

test("what a host gives no time for, or can't be read, never makes a provider gone", async () => {
  const on = (report: number, mid: number, over: Partial<History> = {}) => history({ tip: report }, { main: async () => ["mid", "tip"], mainPushes: async () => pushed({ mid, tip: 0 }), pr: async () => ({ opened: iso(0), pushes: pushed({ now: 2 }) }), ...over });
  expect(await waitsFor(on(0, 1), 3 * HOUR)).toBeUndefined();
  const untimed = on(0, 1);
  expect(await waitsFor({ ...untimed, checks: async (sha) => ({ runs: [], statuses: (await untimed.checks(sha)).statuses.map((s) => ({ ...s, updated_at: undefined })) }) }, 3 * HOUR)).toMatchObject({ check: "build", provider: "ci.example.com", sha: "tip" });
  // No push of main's, none of the PR's (a fork's), or no time the PR opened at.
  expect(await waitsFor(on(0, 1, { mainPushes: async () => [] }), 3 * HOUR)).toMatchObject({ sha: "tip" });
  expect(await waitsFor(on(0, 1, { pr: async () => ({ opened: iso(0), pushes: [] }) }), 3 * HOUR)).toMatchObject({ sha: "tip" });
  expect(await waitsFor(on(0, 1, { pr: async () => ({ pushes: pushed({ now: 2 }) }) }), 3 * HOUR)).toMatchObject({ sha: "tip" });
  // Two pushes in one outage are one silence.
  expect(await waitsFor(on(0, 1.9), 3 * HOUR)).toMatchObject({ sha: "tip" });
  for (const read of ["pr", "main", "mainPushes", "others"] as const) await expect(waitsFor(on(0, 1, { [read]: async () => { throw new Error("502"); } }), 3 * HOUR)).rejects.toThrow("502");
});

test("a branch's pushes from before its PR opened aren't the PR's: checks that run on PRs start as it opens", async () => {
  const h = (opened: number) => history({ first: 5 }, { heads: ["now", "first"], pr: async () => ({ opened: iso(opened), pushes: pushed({ first: 1, mid: 6, now: 8 }) }) });
  expect(await waitsFor(h(1), 9 * HOUR)).toBeUndefined();
  expect(await waitsFor(h(8.9), 9 * HOUR)).toMatchObject({ sha: "first" });
  expect(await waitsFor(h(8.5), 9 * HOUR)).toMatchObject({ sha: "first" });
});

// Main reported at hour 12, the PR's head was pushed at 12.67, and it is 13 now; the push it opened with was at 11.5, or 12.2.
test("the push a PR opened with counts from when it was made, not from when the PR opened", async () => {
  const gone = async (first: number, opened: number) =>
    (await waitsFor(history({ tip: 12 }, { pr: async () => ({ opened: iso(opened), pushes: pushed({ first, now: 12.67 }) }), main: async () => ["tip"], mainPushes: async () => pushed({ tip: 11.3 }) }), 13 * HOUR)) === undefined;
  expect([await gone(11.5, 11.5), await gone(11.5, 12.33), await gone(12.2, 12.33)]).toEqual([false, false, true]);
  // It opened four minutes before its next push: checks that start as a PR opens had only those.
  expect(await gone(12.2, 12.6)).toBe(false);
});

// `build` reported on `theirs`, another PR's head, at hour 9; that PR was merged at 10, and main was pushed to again at 11.
for (const [how, commits, mains] of [
  ["with a merge commit, which brings its head among main's commits", ["next", "merge", "theirs", "base"], { base: 1, merge: 10, next: 11 }],
  ["as the very commit that was tested, by a merge queue or as a batch", ["next", "theirs", "base"], { base: 1, theirs: 10, next: 11 }],
] as const) test(`a check that runs on PRs alone doesn't run on main because a PR was merged ${how}`, async () => {
  const waits = async (own: Record<string, number>, on: Record<string, number> = {}) => (await waitsFor(history({ theirs: 9, ...on }, {
    pr: async () => ({ opened: iso(8), pushes: pushed(own) }), main: async () => [...commits], mainPushes: async () => pushed(mains), known: () => readOf(["ci.example.com", "theirs", 9]),
  }), 13 * HOUR))?.sha;
  expect(await waits({ now: 12.7 })).toBe("theirs");
  // Gone by the PR's own pushes, or where it ran on main too.
  expect(await waits({ first: 11.5, now: 12.7 })).toBeUndefined();
  expect(await waits({ now: 12.7 }, { base: 2 })).toBeUndefined();
});

test("a commit pushed twice, or to the PR and to main, is one silent push", async () => {
  const waits = async (own: Push[], mains: Record<string, number>) =>
    (await waitsFor(history({ tip: 2 }, { pr: async () => ({ opened: iso(2), pushes: own }), main: async () => Object.keys(mains).reverse(), mainPushes: async () => pushed(mains) }), 13 * HOUR))?.sha;
  expect(await waits([{ sha: "now", at: 12 * HOUR }, { sha: "now", at: 10 * HOUR }], { tip: 1 })).toBe("tip");
  expect(await waits(pushed({ now: 10 }), { tip: 1, now: 12 })).toBe("tip");
  expect(await waits(pushed({ now: 10 }), { tip: 1, mid: 12 })).toBeUndefined();
});

test("two providers' checks of one name are told apart: main's silence says nothing of the one that reports on PRs alone", async () => {
  const on: Record<string, [string, number]> = { old: ["pr-app", 2], a: ["main-app", 1] };
  const h = history({}, {
    heads: ["now", "old"], pr: async () => ({ opened: iso(0), pushes: pushed({ old: 1, now: 5 }) }), main: async () => ["c", "b", "a"], mainPushes: async () => pushed({ a: 0.5, b: 3, c: 4 }),
    checks: async (sha) => ({ statuses: [], runs: on[sha] ? [check({ name: "build", app: { slug: on[sha][0] }, completed_at: iso(on[sha][1]) })] : [] }),
  });
  expect(await waitsFor(h, 6 * HOUR)).toMatchObject({ provider: "pr-app", sha: "old" });
});

test("a note says where the check reported last: on the PR, reviewed there or not, the default branch or another PR", async () => {
  const of = (on: Record<string, number>) => history(on, { pr: async () => ({ opened: iso(0), pushes: pushed({ old: 1, now: 8 }) }), main: async () => ["tip", "before"], others: async () => listed({ now: 8, other: 3.9 }) });
  for (const wanted of [["build"], []]) {
    // Pushed before main's newest, a new branch of which is a later push; its check finished last.
    expect((await lastSeen(history({ tip: 6, other: 7 }, { main: async () => ["tip"], others: async () => ({ pushes: [...pushed({ now: 8, tip: 5, other: 3 }), { sha: "tip", at: 2 * HOUR }], more: false }) }), 9 * HOUR, wanted))?.sha).toBe("other");
    expect((await lastSeen(of({ old: 3, tip: 2, before: 1 }), 9 * HOUR, wanted))?.sha).toBe("old");
    expect((await lastSeen(of({ old: 1, tip: 2, before: 3 }), 9 * HOUR, wanted))?.sha).toBe("before");
    expect((await lastSeen(of({ old: 1, tip: 2, before: 3, other: 4 }), 9 * HOUR, wanted))?.sha).toBe("other");
  }
});

test("a note names a check asked for by name, or says that none is known", async () => {
  const h = history({}, { heads: ["c"], main: async () => ["a"], checks: async (sha) => ({ runs: sha === "a" ? [check({ name: "test" })] : [], statuses: [] }) });
  expect(seenText(await lastSeen(h, 0, []), [])).toBe("The last check seen was test (github-actions), on a");
  expect(seenText(await lastSeen(h, 0, ["build"]), ["build"])).toBe("It waits for build, which no recent commit shows. The last check seen was test (github-actions), on a");
  expect(seenText(await lastSeen({ ...h, main: async () => [] }, 0, []), [])).toBe("No earlier check is known on this repo");
});

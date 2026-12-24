// The train never sits on a PR: one no CI runs on merges on its review alone, judged from the repo's own workflows and
// rules, and one that gets the `hold` label gives its place to the next at once.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownCi } from "../src/hub/train/batch.ts";
import type { GhOut } from "../src/hub/train/gh.ts";
import { QUALITY_PATH } from "../src/hub/train/github.ts";
import { GAINED_CI, HELD } from "../src/hub/train/notes.ts";
import { type History, type Known, lastSeen, otherCi, remember, seenText } from "../src/hub/train/other_ci.ts";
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
const MINUTE = 60_000;
/** Pushes PR `n`'s branch `ago` minutes before now: the head it gets. */
function pushOf(k: Kit, n: number, ago: number, extra: Parameters<Kit["pr"]>[3] = {}): string {
  k.pr(n, `fleetd/T${n}-x`, { [`${n}.md`]: `${ago}\n` }, extra);
  const sha = k.gh.headOf(`fleetd/T${n}-x`)!;
  k.gh.pushedAt.set(sha, k.clock.ms - ago * MINUTE);
  return sha;
}
/** Has `count` pushes to a branch with no PR, all `ago` minutes before now, `gone` of them the branch's removal. */
function burstOf(k: Kit, count: number, ago: number, gone = 0): void {
  pushOf(k, 8, ago);
  k.gh.pulls.delete(8);
  const [none, shas] = ["0".repeat(40), Array.from({ length: count }, (_, i) => `${i + 1}`.padStart(40, "a"))];
  writeFileSync(join(k.origin, "logs/refs/heads/fleetd/T8-x"), shas.map((sha, i) => `${i < gone ? `${sha} ${none}` : `${none} ${sha}`} x <x@example.invalid> 0 +0000\tpush\n`).join(""));
  for (const sha of [none, ...shas]) k.gh.pushedAt.set(sha, k.clock.ms - ago * MINUTE);
}
/**
 * A repo with no workflow, where Vercel last reported two hours ago on main's newest commit. PR 5 was pushed `silent`
 * minutes ago, with no report, and PR 6 just now. `late`: when Vercel reports on PR 6's head after all.
 */
function vercel(silent?: number, late?: number): Kit {
  const k = deployOnly();
  k.gh.noCi = true;
  const [now, last] = [k.clock.ms, k.gh.headOf("main")!];
  k.gh.pushedAt.set(last, now - 2 * HOUR);
  if (silent !== undefined) pushOf(k, 5, silent);
  const head = pushOf(k, 6, 0);
  k.gh.provider = (sha) => (sha === last ? [["Vercel", "success", now - 2 * HOUR + MINUTE]] : sha === head && late !== undefined && k.clock.ms >= now + late ? [["Vercel", "success", now + late]] : []);
  return k;
}
const run6 = async (k: Kit) => {
  await k.enqueue(6);
  await k.settle();
  return merges(k);
};
const notes = (k: Kit) => k.host.sends.map(([, text]) => text).join("\n");

test("a provider silent on two PRs since its last report is gone: the PR merges on its review alone, and says which provider and where it last reported", async () => {
  const k = vercel(60);
  const [start, last] = [k.clock.ms, k.gh.headOf("main")!];
  expect(await run6(k)).toEqual(["merge #6"]);
  expect(k.clock.ms - start).toBeGreaterThanOrEqual(15 * MINUTE);
  const said = `no longer waits for Vercel (ci.example.invalid), last seen on ${last.slice(0, 12)}`;
  expect(k.host.told.filter((t) => t.includes(`merged on its review alone: no CI runs on it. The train ${said}.`))).toHaveLength(1);
  expect(k.gh.calls.flat().filter((a) => a.includes(`reviewed; ${said}`))).toHaveLength(1);
});

for (const late of ["failure", "failed read"]) test(`a ${late} on the head while the other commits are read for the last time keeps a PR whose provider was gone from merging on its review alone`, async () => {
  const k = vercel(60);
  const [start, before, head, other] = [k.clock.ms, k.gh.provider!, k.gh.headOf("fleetd/T6-x")!, k.gh.headOf("fleetd/T5-x")!];
  // PR 5's silent head is read afresh for the merge, once PR 6's has had its 15 minutes.
  let read = false;
  k.gh.provider = (sha) => {
    read ||= sha === other && k.clock.ms >= start + 15 * MINUTE;
    if (sha !== head || !read) return before(sha);
    if (late === "failure") return [["Vercel", "failure", k.clock.ms]];
    throw new Error("GitHub gave no answer");
  };
  expect(await run6(k)).toEqual([]);
  expect(read).toBe(true);
  expect(k.gh.calls.flat().filter((a) => a.includes("reviewed;"))).toEqual([]);
});

for (const back of [true, false]) test(`GitHub refuses a PR whose provider was gone until its check reports: ${back ? "it reports, so the PR merges as one with CI, on the base that moved meanwhile" : "it stays silent, and the PR merges on its review alone, said once"}`, async () => {
  const k = vercel(60);
  k.gh.upToDate = false;
  const [before, head, main] = [k.gh.provider!, k.gh.headOf("fleetd/T6-x")!, k.gh.headOf("main")!];
  k.gh.mergeReplies = [httpError(405, 'Required status check "Vercel" is expected.')];
  const refused = () => k.gh.log.includes("refused #6");
  if (back) {
    Object.defineProperty(k.gh, "required", { get: () => (refused() ? ["Vercel"] : []) });
    k.gh.provider = (sha) => {
      if (!refused() || sha === main) return before(sha);
      if (k.gh.headOf("main") === main) k.commitMain({ "other.md": "y" });
      return [["Vercel", "success", k.clock.ms]];
    };
  }
  expect(await run6(k)).toEqual(["merge #6"]);
  expect(refused()).toBe(true);
  // Tested again on the base as it stands, not merged on the head Vercel passed before it moved.
  expect(k.gh.headOf("fleetd/T6-x") === head).toBe(!back);
  const said = k.gh.calls.flat().filter((a) => a.includes("rebased onto main, "));
  expect(said.map((a) => a.includes("reviewed; no longer waits for Vercel"))).toEqual(back ? [true, false, false] : [true]);
  expect(k.host.told.filter((t) => t.includes("merged on its review alone"))).toHaveLength(back ? 0 : 1);
});

test("a PR whose provider turns out gone while a batch is in CI behind it merges on that look, not after the batch's CI", async () => {
  const k = vercel(60);
  k.train.options.pipelineDepth = 2;
  await k.enqueue(6);
  const took = await duringCi(k, 6, () => {
    const seven = pushOf(k, 7, 0);
    k.gh.runs = (sha) => (sha === seven ? [check()] : []);
    k.train.records.create({ ...k.change(6), prNumber: 7, prUrl: `https://github.com/${REPO}/pull/7`, headSha: seven, state: "ready" });
  });
  expect([...k.gh.pulls.values()].some((p) => p.branch.includes("train/"))).toBe(true);
  expect(merges(k)).toEqual(["merge #6"]);
  expect(took).toBeLessThan(20 * MINUTE);
  expect(k.gh.calls.flat().filter((a) => a.includes("rebased onto main, reviewed; no longer waits for Vercel"))).toHaveLength(1);
});

for (const silent of [undefined, 60]) test(`a provider that is only late is waited for: silent on ${silent ? "another PR's head" : "no other head"}, and on the PR's for ten minutes`, async () => {
  const k = vercel(silent, 10 * MINUTE);
  const start = k.clock.ms;
  expect(await run6(k)).toEqual(["merge #6"]);
  expect(k.clock.ms - start).toBeGreaterThanOrEqual(10 * MINUTE);
  expect(k.host.told).toEqual([]);
});

test("a provider silent on the PR's head alone is waited for; the note names it, where it last reported and what settles it", async () => {
  const k = vercel();
  expect(await run6(k)).toEqual([]);
  expect(notes(k)).toContain(`The last check seen was Vercel (ci.example.invalid), on ${k.gh.headOf("main")!.slice(0, 12)}. If its provider is gone, one more push to a pull request that is ready and not a fork's settles it: once that one is silent for 15 minutes too, the train stops waiting for it.`);
});

test("main's silent pushes say nothing of what runs on PRs", async () => {
  const k = vercel();
  for (const ago of [90, 60, 30]) {
    k.commitMain({ [`${ago}.md`]: "x\n" });
    k.gh.pushedAt.set(k.gh.headOf("main")!, k.clock.ms - ago * MINUTE);
  }
  expect(await run6(k)).toEqual([]);
});

test("a hub that just started knows a provider that reports on PRs alone by their newest heads", async () => {
  const k = vercel();
  const [other, at] = [pushOf(k, 7, 30), k.clock.ms - 25 * MINUTE];
  k.gh.provider = (sha) => (sha === other ? [["Vercel", "success", at]] : []);
  expect(await k.train.withoutCi(await k.enqueue(6), "main", true)).toBe(false);
  await k.settle();
  expect(merges(k)).toEqual([]);
  expect(notes(k)).toContain(`The last check seen was Vercel (ci.example.invalid), on ${other.slice(0, 12)}.`);
});

test("a report the train has read stays read once its push has left the list, and the note names its commit", async () => {
  const k = vercel(60);
  const [other, before, at] = [pushOf(k, 7, 55), k.gh.provider!, k.clock.ms - 50 * MINUTE];
  k.gh.provider = (sha) => (sha === other ? [["Vercel", "success", at]] : before(sha));
  const change = await k.enqueue(6);
  expect(await k.train.withoutCi(change, "main", true)).toBe(false);
  burstOf(k, 100, 1);
  expect((await k.train.github.pushes(REPO)).pushes.map((p) => p.sha)).not.toContain(other);
  await k.settle();
  expect(merges(k)).toEqual([]);
  expect(notes(k)).toContain(`The last check seen was Vercel (ci.example.invalid), on ${other.slice(0, 12)}.`);
});

test("a hundred removed branches hide every push: a PR on its first silent head waits, by a report the train read before and with none known", async () => {
  const k = vercel();
  const other = pushOf(k, 7, 60);
  const at = k.clock.ms - 55 * MINUTE;
  k.gh.provider = (sha) => (sha === other ? [["Vercel", "success", at]] : []);
  const change = await k.enqueue(6);
  expect(await k.train.withoutCi(change, "main", true)).toBe(false);
  k.gh.pulls.delete(7);
  k.clock.ms += 20 * MINUTE;
  burstOf(k, 100, 1, 100);
  expect(await k.train.github.pushes(REPO)).toEqual({ pushes: [], more: true });
  expect(await k.train.withoutCi(change, "main", true)).toBe(false);
  k.train.github.reported.clear();
  expect(await k.train.withoutCi(change, "main", true)).toBe(false);
  // Pushes are told again, at the next read.
  k.clock.ms += 11 * MINUTE;
  burstOf(k, 100, 1, 99);
  expect(await k.train.withoutCi(change, "main", true)).toBe(true);
});

/** GitHub's reads that show whether CI is still to come, by what is asked for. */
const READS: [string, RegExp][] = [
  ["the pushes", /\/activity\?per_page/],
  ["the pushes to the PR's branch", /\/activity\?ref=/],
  ["the PRs", /\/pulls\?state=all/],
  ["the default branch", /^repos\/[^/]+\/[^/]+$/],
  ["the default branch's commits", /\/commits\?sha=/],
  ["a commit's check runs", /\/check-runs\?per_page/],
  ["a commit's statuses", /\/status\?per_page/],
  ["what happened to a PR", /\/issues\/\d+\/events\?/],
];
for (const [what, read] of READS) {
  test(`a PR waits while GitHub doesn't tell ${what}: refused, not found, moved, down, or an answer of another shape`, async () => {
    const k = vercel(60);
    const change = await k.enqueue(6);
    k.clock.ms += 16 * MINUTE;
    const answer = k.gh.answer.bind(k.gh);
    let [asked, wrong]: [number, GhOut | undefined] = [0, undefined];
    k.gh.answer = (args) => (wrong && args.some((a) => read.test(a)) ? (asked++, wrong) : answer(args));
    const goes = async () => {
      k.train.ciHistory.clear();
      k.train.silentHeads.clear();
      return await k.train.withoutCi(change, "main", true).catch(() => false);
    };
    for (const reported of [true, false]) {
      if (!reported) {
        k.gh.provider = () => [];
        k.train.github.reported.clear();
      }
      expect(await goes()).toBe(true);
      // Nothing that happened to a PR matters where nothing ever reported.
      if (!reported && what === "what happened to a PR") break;
      // A repo may have no push to tell, in years; nothing says then that a provider is gone.
      const none = ["the PRs", "the default branch's commits"].includes(what) || (reported && what.startsWith("the pushes")) ? ["[]"] : [];
      for (const w of [httpError(403, "Resource not accessible by integration"), httpError(404, "Not Found"), httpError(301, "Moved Permanently"), httpError(502, "Bad Gateway"), ...["{}", "null", "", ...none].map((stdout) => ({ exitCode: 0, stdout, stderr: "" }))]) {
        [asked, wrong] = [0, w];
        expect([w.stdout, await goes(), asked > 0]).toEqual([w.stdout, false, true]);
        wrong = undefined;
      }
    }
  });
}

for (const [what, names] of [["a hundred jobs", 100], ["a hundred jobs, two of one name", 99]] as const) test(`a commit whose list of checks is full at ${what} may have more: the PR waits at each look, also when that commit is a day old`, async () => {
  for (const age of [60, 25 * 60]) {
    const k = vercel(60);
    const other = pushOf(k, 7, age, { updatedAt: new Date(k.clock.ms - age * MINUTE).toISOString() });
    k.gh.provider = () => [];
    k.gh.runs = (sha) => (sha === other ? Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `job ${i % names}`, status: "completed", conclusion: "success", app: { slug: "github-actions" } })) : []);
    const change = await k.enqueue(6);
    k.clock.ms += 16 * MINUTE;
    const looks = [await k.train.withoutCi(change, "main", true), await k.train.withoutCi(change, "main", true)];
    await k.settle();
    expect([age, looks, merges(k)]).toEqual([age, [false, false], []]);
  }
});

test("the note names a required check by where an open PR's head has it, not by another check on main", async () => {
  const k = vercel();
  const [other, last, at] = [pushOf(k, 7, 300), k.gh.headOf("main")!, k.clock.ms - 290 * MINUTE];
  burstOf(k, 100, 1);
  Object.defineProperty(k.gh, "required", { get: () => ["Vercel"] });
  k.gh.provider = (sha) => (sha === other ? [["Vercel", "success", at]] : sha === last ? [["deploy", "success", at + 60 * MINUTE]] : []);
  expect(await run6(k)).toEqual([]);
  expect(notes(k)).toContain(`The last check seen was Vercel (ci.example.invalid), on ${other.slice(0, 12)}.`);
  expect(notes(k)).not.toContain("which no recent commit shows");
});

test("a PR just marked ready gets its 15 minutes again: a provider may skip drafts", async () => {
  const k = vercel(100);
  k.gh.pushedAt.set(k.gh.headOf("fleetd/T6-x")!, k.clock.ms - 60 * MINUTE);
  const change = await k.enqueue(6);
  expect(await k.train.withoutCi(change, "main", true)).toBe(true);
  k.gh.pullEvents.push([6, "ready_for_review", new Date(k.clock.ms - 5 * MINUTE).toISOString()]);
  expect(await k.train.withoutCi(change, "main", true)).toBe(false);
  k.clock.ms += 11 * MINUTE;
  expect(await k.train.withoutCi(change, "main", true)).toBe(true);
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
  await run6(k);
  expect(notes(k)).toContain(`The last check seen was build (circleci), on ${tip.slice(0, 12)}.`);
});

test("a commit status read by a branch's name is kept with its commit", async () => {
  const k = vercel();
  await k.train.github.statuses(REPO, "main");
  expect([...k.train.github.reported.get(REPO)!.values()].flatMap(({ on }) => [...on.keys()])).toEqual([k.gh.headOf("main")!]);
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

test("a provider that is gone on a repo with 100 pushes: the train's next look within ten minutes reads the head's checks alone", async () => {
  const k = vercel(60);
  const log = join(k.origin, "logs/refs/heads/fleetd/T5-x");
  const older = Array.from({ length: 97 }, (_, i) => `${i + 1}`.padStart(40, "a"));
  writeFileSync(log, older.map((sha) => `${"0".repeat(40)} ${sha} x <x@example.invalid> 0 +0000\tpush\n`).join("") + readFileSync(log, "utf8"));
  for (const [i, sha] of older.entries()) k.gh.pushedAt.set(sha, k.clock.ms - (300 - i) * MINUTE);
  k.clock.ms += 20 * MINUTE;
  const change = await k.enqueue(6);
  const calls = async () => {
    const from = k.gh.calls.length;
    expect(await k.train.withoutCi(change, "main")).toBe(true);
    return k.gh.calls.slice(from).filter((c) => c.some((a) => /\/(check-runs|status|statuses|activity)\b/.test(a))).length;
  };
  k.train.ciHistory.clear();
  // Each of the 100 commits has two reads, check runs and statuses; the PR's push list and the repo's are two more.
  expect([await calls(), await calls()]).toEqual([204, 3]);
});

const iso = (hour: number) => new Date(hour * HOUR).toISOString();
const NOW = 13;
/** A PR with its pushes, by commit, each at an hour; it opened with the first of them unless said. */
type Row = { on: Record<string, number>; opened?: number; closed?: number; updated?: number; draft?: boolean; fork?: boolean; ref?: string };
/** Where `build` reported and when, the PR's own row and the others', the pushes to other branches, and what the train read before. */
type Repo = { build: Record<string, number>; mine?: Row; prs?: Row[]; onMain?: Record<string, number>; branches?: Record<string, number>; known?: Known; more?: boolean; now?: number } & Partial<History>;
/** It is hour 13, and the PR's head `now` was pushed at 12 unless said. */
function repo({ build, mine = { on: { now: 12 } }, prs = [], onMain = { tip: 0 }, branches = {}, known, more = false, ...over }: Repo): History {
  const rows = [mine, ...prs].map((r, i) => {
    const pushes = Object.entries(r.on).map(([sha, hour]) => ({ sha, at: hour * HOUR, branch: r.ref ?? `pr${i}` })).sort((a, b) => b.at - a.at);
    const pull = {
      number: i, draft: r.draft === true, head: { ref: r.ref ?? `pr${i}`, sha: pushes[0]!.sha, repo: { full_name: r.fork ? "someone/app" : "acme/app" } },
      created_at: iso(r.opened ?? pushes.at(-1)!.at / HOUR), closed_at: r.closed === undefined ? null : iso(r.closed), updated_at: iso(r.updated ?? r.closed ?? pushes[0]!.at / HOUR),
    };
    return { pull, pushes: r.fork ? [] : pushes };
  });
  const on = (branch: string, at: Record<string, number>) => Object.entries(at).map(([sha, hour]) => ({ sha, at: hour * HOUR, branch }));
  const pushes = [...rows.flatMap((r) => r.pushes), ...on("main", onMain), ...on("spare", branches)].sort((a, b) => b.at - a.at);
  return {
    repo: "acme/app", heads: ["now"], pr: async () => rows[0]!, acts: async () => [["labeled", NOW * HOUR]], main: async () => Object.keys(onMain).reverse().slice(0, 10),
    pulls: async () => ({ pulls: rows.map((r) => r.pull), more: false }), open: async () => rows.filter((r) => !r.pull.closed_at).map((r) => r.pull.head.sha), pushes: async () => ({ pushes, more }), known: () => known,
    checks: async (sha) => ({ runs: [], statuses: build[sha] === undefined ? [] : [{ context: "build", state: "success", target_url: "https://ci.example.com/x", updated_at: iso(build[sha]) }] }),
    ...over,
  };
}
/** What happened to each PR, by its place in the row, at an hour. */
const acts = (of: Record<number, [string, number][]>): History["acts"] => async (n) => (of[n] ?? []).map(([act, hour]) => [act, hour * HOUR]);
/** The commit whose check a PR waits for, that it waits with no check known, or that nothing is waited for. */
const waited = async (r: Repo) => {
  const { waits, gone } = await otherCi(repo(r), (r.now ?? NOW) * HOUR);
  return waits?.sha ?? (gone ? "gone" : "unknown");
};
/** What the train has read: `build` of each provider, at that hour on that commit. */
const readOf = (...seen: [provider: string, sha: string, hour: number][]): Known => {
  const known: Known = new Map();
  for (const [provider, sha, hour] of seen) remember(known, sha, { runs: [], statuses: [{ context: "build", state: "success", target_url: `https://${provider}/x`, updated_at: iso(hour) }], sha });
  return known;
};
/** Vercel reported on main at hour 1, and `sha` has as many of GitHub Actions' runs as a host lists. */
const full = (on: string): History["checks"] => async (sha) => ({ runs: sha === on ? Array.from({ length: 100 }, (_, i) => check({ name: `job ${i}` })) : [], statuses: sha === "tip" && on !== "now" ? [{ context: "build", state: "success", updated_at: iso(1) }] : [] });
const burst = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`main${i}`, 11.9 + i / 10_000]));

for (const [what, got, r] of [
  // Its last report was at hour 1. Two heads silent since, of this PR or another.
  ["silent on this PR's two heads", "gone", { build: { tip: 1 }, mine: { on: { old: 10, now: 12 } } }],
  ["silent on this PR's head and another's", "gone", { build: { tip: 1 }, prs: [{ on: { a: 10 } }] }],
  ["silent on another PR's head after it reported on one", "gone", { build: { a: 1 }, prs: [{ on: { a: 0.9, b: 10 } }] }],
  ["silent on a closed PR's head", "gone", { build: { tip: 1 }, prs: [{ on: { a: 10 }, closed: 10.5 }] }],
  ["silent on this PR's head alone", "tip", { build: { tip: 1 } }],
  ["silent on two heads, one of them before its last report", "a", { build: { a: 11 }, prs: [{ on: { b: 10 } }, { on: { a: 10.9 } }] }],
  ["late: silent on this PR's head for six minutes", "tip", { build: { tip: 1 }, mine: { on: { now: 12.9 } }, prs: [{ on: { a: 10 } }, { on: { b: 11 } }] }],
  ["late: this PR opened six minutes ago with an old push", "tip", { build: { tip: 1 }, mine: { on: { now: 9 }, opened: 12.9 }, prs: [{ on: { a: 10 } }, { on: { b: 11 } }] }],
  ["one outage over a burst of pushes", "tip", { build: { tip: 1 }, prs: [{ on: { a: 11.9 } }, { on: { b: 12.1 } }] }],
  ["a commit pushed twice, and to two PRs", "tip", { build: { tip: 1 }, prs: [{ on: { now: 10 } }, { on: { now: 8 } }] }],
  // A head that had no 15 minutes of its own: replaced, or its PR closed.
  ["another head was replaced within minutes, by one closed within minutes", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10, b: 10.1 }, closed: 10.2 }] }],
  // The provider came at hour 11.
  ["a provider added after another PR's head", "tip", { build: { tip: 11 }, prs: [{ on: { a: 9 } }, { on: { b: 10 } }] }],
  // Drafts, and what was one until just now.
  ["another PR is a draft", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10 }, draft: true }] }],
  ["another PR was marked ready six minutes ago", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10 } }], acts: acts({ 1: [["ready_for_review", 12.9]] }) }],
  ["another PR got this base six minutes ago", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10 } }], acts: acts({ 1: [["base_ref_changed", 12.9]] }) }],
  ["this PR was marked ready six minutes ago", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10 } }, { on: { b: 11 } }], acts: acts({ 0: [["ready_for_review", 12.9]] }) }],
  // Ready at hour 12: that is when the other PR's own time ends, whenever each was pushed, and whatever is read first.
  ["another PR was marked ready after a third one closed", "gone", { build: { tip: 1 }, mine: { on: { now: 12.9 }, draft: true, updated: 12 }, now: 13.2, prs: [{ on: { a: 10 } }, { on: { b: 11 }, closed: 11.5 }], acts: acts({ 1: [["ready_for_review", 12]] }) }],
  ["this PR, the older one, was marked ready half an hour after the other's push", "gone", { build: { tip: 1 }, mine: { on: { now: 10 } }, prs: [{ on: { a: 12 } }], acts: acts({ 0: [["ready_for_review", 12.5]] }) }],
  ["this PR was pushed minutes after the other, and marked ready half an hour later", "gone", { build: { tip: 1 }, prs: [{ on: { a: 11.9 } }], acts: acts({ 0: [["ready_for_review", 12.5]] }) }],
  ["the other PR was pushed minutes after this one, and marked ready half an hour later", "gone", { build: { a: 1 }, mine: { on: { now: 11.9 } }, prs: [{ on: { a: 1, b: 12 } }], acts: acts({ 1: [["ready_for_review", 12.5]] }) }],
  ["a closed PR's head is a second PR's too, marked ready minutes after this PR's push", "gone", { build: { tip: 1 }, prs: [{ on: { a: 10 }, closed: 10.5 }, { on: { a: 11 } }], acts: acts({ 2: [["ready_for_review", 12.1]] }) }],
  ["both were marked ready within minutes of each other", "tip", { build: { tip: 1 }, mine: { on: { now: 10 } }, prs: [{ on: { a: 11 } }], acts: acts({ 0: [["ready_for_review", 12.5]], 1: [["ready_for_review", 12.6]] }) }],
  // Closed at 10.05 and pushed to while closed: its earlier heads were an open PR's for three minutes.
  ["this PR was reopened after two of its three pushes", "tip", { build: { tip: 2 }, mine: { on: { a: 10, b: 11, now: 12 } }, acts: acts({ 0: [["closed", 10.05], ["reopened", 12.5]] }) }],
  ["another PR was reopened after two of its three pushes", "tip", { build: { tip: 2 }, mine: { on: { now: 12.7 } }, prs: [{ on: { a: 10, b: 11, c: 12.3 } }], acts: acts({ 1: [["closed", 10.05], ["reopened", 12.5]] }) }],
  ["another PR was reopened, and silent for long since", "gone", { build: { tip: 2 }, prs: [{ on: { a: 10 } }], acts: acts({ 1: [["closed", 10.05], ["reopened", 11]] }) }],
  ["this PR's events can't all be told", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10 } }], acts: async () => undefined }],
  // What isn't a PR's head: neither silence nor a report.
  ["main's pushes are silent", "tip", { build: { tip: 1 }, onMain: { tip: 0, a: 9, b: 10, c: 11 } }],
  ["a branch with no PR and a batch's are silent", "tip", { build: { tip: 1 }, branches: { a: 10 }, prs: [{ on: { b: 11 }, ref: "fleetd/train/batch" }] }],
  ["it still reports on main alone", "gone", { build: { tip: 1, b: 12.5 }, onMain: { tip: 0, b: 12.4 }, prs: [{ on: { a: 10 } }] }],
  ["it still reports on batches alone", "gone", { build: { tip: 1, b: 12.5 }, prs: [{ on: { a: 10 } }, { on: { b: 12.4 }, ref: "fleetd/train/batch" }] }],
  ["the repo's first PR, and it only ever reported on main", "b", { build: { tip: 1, b: 11 }, onMain: { tip: 0, b: 10.9 } }],
  // A PR's commit that main took as it was: its report is the PR's, also one that came after.
  ["its last report was on a PR's head that is main's now", "a", { build: { tip: 1, a: 11.5 }, onMain: { tip: 0, a: 11.2 }, prs: [{ on: { a: 11 }, closed: 11.2 }, { on: { b: 10 } }] }],
  // Forks: their pushes aren't told.
  ["a fork's head has a newer report", "a", { build: { tip: 1, a: 11.5 }, prs: [{ on: { b: 10 } }, { on: { a: 11 }, fork: true }] }],
  ["a fork's head is silent", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10 }, fork: true }] }],
  ["this PR is a fork's, silent after two other heads", "gone", { build: { tip: 1 }, mine: { on: { now: 12 }, fork: true }, prs: [{ on: { a: 10 } }, { on: { b: 11 } }] }],
  ["this PR is a fork's that changed six minutes ago", "tip", { build: { tip: 1 }, mine: { on: { now: 12 }, updated: 12.9, fork: true }, prs: [{ on: { a: 10 } }, { on: { b: 11 } }] }],
  ["a fork's head has the newest report, and is on a branch with no PR too", "a", { build: { tip: 2, a: 11.25 }, branches: { a: 11.5 }, prs: [{ on: { b: 10 } }, { on: { a: 11 }, fork: true }] }],
  // This PR's push is three minutes old, and nothing else reported.
  ["only the tenth newest of the other heads has a report", "a", { build: { a: 11.99 }, mine: { on: { now: 12 } }, now: 12.05, prs: [{ on: { a: 11 } }, ...Array.from({ length: 9 }, (_, i) => ({ on: { [`p${i}`]: 11.9 + i / 100 } }))] }],
  ["only a fork's head has a report", "a", { build: { a: 11.99 }, now: 12.05, prs: [{ on: { a: 11 }, fork: true }] }],
  // What the train read before.
  ["a report read before, on a commit not listed now", "left", { build: { tip: 1 }, prs: [{ on: { a: 10 } }], known: readOf(["ci.example.com", "left", 10.5]) }],
  ["a report read before is its only one, and two heads are silent since", "gone", { build: {}, prs: [{ on: { a: 10 } }], known: readOf(["ci.example.com", "left", 1]) }],
  ["its thousand newer reports on PRs are kept, not main's first one", "p1000", { build: {}, prs: [{ on: { a: 10 } }], known: readOf(["ci.example.com", "tip", 1], ...Array.from({ length: 1000 }, (_, i) => ["ci.example.com", `p${i + 1}`, i < 999 ? 11.5 : 11.6] as [string, string, number])) }],
  ["main's report was first read at hour 2, and is newer on the same commit now", "gone", { build: { tip: 11 }, prs: [{ on: { a: 10 } }], known: readOf(["ci.example.com", "tip", 2], ["ci.example.com", "tip", 11]) }],
  ["another provider's check of the same name is still there", "old", { build: { tip: 1 }, prs: [{ on: { a: 10 } }], known: readOf(["other.example.com", "old", 11]) }],
  // The list of pushes is full: CI on what came before it may have reported until 45 minutes after.
  ["a full list of pushes from hour 9.5", "tip", { build: { tip: 1 }, onMain: { tip: 9.5 }, prs: [{ on: { a: 10 } }], more: true }],
  ["a full list of pushes from hour 9", "gone", { build: { tip: 1 }, onMain: { tip: 9 }, prs: [{ on: { a: 10 } }], more: true }],
  ["a hundred pushes to main hide the rest", "tip", { build: { tip: 1 }, onMain: burst, more: true, known: readOf(["ci.example.com", "tip", 1]), prs: [{ on: { a: 11.95 } }] }],
  // What the host doesn't tell.
  ["no push is told", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10 } }], pushes: async () => ({ pushes: [], more: false }) }],
  ["a report read before, and no push is told", "left", { build: {}, known: readOf(["ci.example.com", "left", 1]), pushes: async () => ({ pushes: [], more: false }) }],
  ["a report on another PR's head, and no push is told", "a", { build: { a: 10.5 }, prs: [{ on: { a: 10 } }], pushes: async () => ({ pushes: [], more: false }) }],
  ["nothing ever reported", "gone", { build: {} }],
  ["nothing ever reported, and no push is told", "gone", { build: {}, pulls: async () => ({ pulls: [], more: false }), pushes: async () => ({ pushes: [], more: false }) }],
  ["nothing ever reported, and the lists of pushes and PRs are full", "gone", { build: {}, more: true, pulls: async () => ({ pulls: [], more: true }) }],
  // A list that can't be whole. A hundred removed branches fill the list of pushes, and none is told.
  ["a hundred removed branches, and a report read before", "left", { build: {}, prs: [{ on: { a: 10 } }], known: readOf(["ci.example.com", "left", 1]), pushes: async () => ({ pushes: [], more: true }) }],
  ["a hundred removed branches, and a report on another PR's head", "a", { build: { a: 10.5 }, prs: [{ on: { a: 10 } }], pushes: async () => ({ pushes: [], more: true }) }],
  ["a hundred removed branches, and no report known", "unknown", { build: {}, pushes: async () => ({ pushes: [], more: true }) }],
  ["the list of PRs hasn't this one", "unknown", { build: {}, pulls: async () => ({ pulls: [], more: false }) }],
  ["the default branch has no commit", "unknown", { build: {}, main: async () => [] }],
  ["another head has a hundred check runs, so its report may not be listed", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10 } }], checks: full("a") }],
  ["this head has a hundred check runs", "unknown", { build: {}, checks: full("now") }],
  ["main's commit has a hundred check runs, and no other report is known", "unknown", { build: {}, checks: async (sha) => ({ ...(await full("tip")(sha)), statuses: [] }) }],
  ["the repo was renamed, so each PR's own repo has another name", "tip", { build: { tip: 1 }, mine: { on: { now: 12 }, fork: true }, prs: [{ on: { a: 10 }, fork: true }] }],
] as [string, string, Repo][]) test(`a provider is ${got === "gone" ? "not waited for" : "waited for"}: ${what}`, async () => {
  expect(await waited(r)).toBe(got);
});

/** Whole numbers below `n`, the same on every run. */
const rolls = (seed: number) => (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 16) % n;
test("over made-up orders of pushes, openings, closings, drafts and readies, a provider is gone by the plain rule, and never while it reports", async () => {
  type Act = [tick: number, act: string, sha?: string];
  // A tick is five minutes, so a head's wait is three. The provider's first report is main's, at tick 0.
  const [at, roll] = [(tick: number) => 10 * HOUR + tick * 5 * MINUTE, rolls(7)];
  let gone = 0;
  for (let world = 0; world < 4000; world++) {
    const prs: Act[][] = [[], [], [], []];
    let now = 1;
    for (let i = 6 + roll(10); i > 0; i--, now += 1 + roll(4)) {
      const pr = prs[roll(4)]!;
      const last = (...of: string[]) => pr.findLast(([, act]) => of.includes(act));
      const [head, open, draft] = [last("push")?.[2], last("opened", "closed", "reopened"), last("converted_to_draft", "ready_for_review")?.[1] === "converted_to_draft"];
      const act = ["push", "push", "open", "draft"][head ? roll(4) : 0]!;
      const sha = "abcd"[roll(4)]!;
      if (act === "push" && sha !== head) pr.push([now, "push", sha]);
      if (act === "open") pr.push([now, !open ? "opened" : open[1] === "closed" ? "reopened" : "closed"]);
      if (act === "draft") pr.push([now, draft ? "ready_for_review" : "converted_to_draft"]);
    }
    /** At each tick of a PR: its head and that one's push while it is open, whether it's a draft, and its last start. */
    const lives = prs.map((acts) => {
      let [sha, pushed, open, draft, start] = ["", 0, false, false, 0];
      return Array.from({ length: now + 1 }, (_, tick) => {
        for (const [when, act, to] of acts) if (when === tick) {
          if (act === "push") [sha, pushed] = [to!, tick];
          if (act === "opened" || act === "closed" || act === "reopened") open = act !== "closed";
          if (act === "converted_to_draft" || act === "ready_for_review") draft = act === "converted_to_draft";
          if (act === "opened" || act === "reopened" || act === "ready_for_review") start = tick;
        }
        return { sha, pushed, open, draft, start };
      });
    });
    const mine = lives[0]![now]!;
    if (!mine.open) continue;
    const rows = prs.map((acts, n) => ({ acts, n, opened: acts.find(([, act]) => act === "opened")?.[0], pushes: acts.filter(([, act]) => act === "push").map(([tick, , sha]) => ({ sha: sha!, at: at(tick), branch: `pr${n}` })).reverse() }));
    const waits = async (build: Record<string, number>) => {
      const pulls = rows.filter((r) => r.opened !== undefined).map(({ acts, n, opened, pushes }) => ({
        number: n, draft: lives[n]![now]!.draft, head: { ref: `pr${n}`, sha: pushes[0]!.sha, repo: { full_name: "acme/app" } }, created_at: new Date(at(opened!)).toISOString(),
        updated_at: new Date(at(acts.at(-1)![0])).toISOString(), closed_at: lives[n]![now]!.open ? null : new Date(at(acts.findLast(([, act]) => act === "closed")![0])).toISOString(),
      }));
      const pushes = rows.flatMap((r) => r.pushes).sort((a, b) => b.at - a.at);
      const h = repo({
        build: Object.fromEntries(Object.entries({ tip: 0, ...build }).map(([sha, tick]) => [sha, at(tick) / HOUR])), heads: [mine.sha], pr: async () => ({ pull: pulls.find((p) => p.number === 0)!, pushes: rows[0]!.pushes }),
        pulls: async () => ({ pulls, more: false }), pushes: async () => ({ pushes, more: false }), acts: async (n) => prs[n]!.map(([tick, act]) => [act, at(tick)]),
      });
      return (await otherCi(h, at(now))).waits !== undefined;
    };
    // It stopped after main's report, or after one on some PR's head.
    const reportedAt = 1 + roll(now);
    const seen = roll(2) === 0 ? undefined : lives[roll(4)]![reportedAt];
    const build = seen?.open ? { [seen.sha]: reportedAt } : {};
    const silent = lives.flatMap((life) => life.flatMap((x, tick) => {
      const [end, before] = [life[now]!, life[tick - 1]];
      const starts = tick === end.start || (tick > end.start && x.pushed !== before?.pushed);
      const stays = tick + 3 <= now && [0, 1, 2].every((k) => life[tick + k]!.open && life[tick + k]!.pushed === x.pushed);
      return starts && stays && !end.draft && !(x.sha in build) && x.pushed > (seen?.open ? reportedAt : 0) ? [{ sha: x.sha, tick }] : [];
    }));
    const isGone = !(mine.sha in build) && now - Math.max(mine.pushed, mine.start) >= 3 && silent.some((a) => silent.some((b) => a.sha !== b.sha && b.tick - a.tick >= 3));
    expect([world, await waits(build)]).toEqual([world, !isGone]);
    gone += Number(isGone);
    // One that still reports, within ten minutes on each head of a ready PR, but is late on one commit.
    const [late, healthy] = ["abcd"[roll(4)]!, {} as Record<string, number>];
    for (const life of lives) for (const [tick, x] of life.entries()) if (x.open && !x.draft && x.sha !== late && (x.pushed === tick || x.start === tick) && tick + 2 <= now) healthy[x.sha] = Math.max(healthy[x.sha] ?? 0, tick + 1 + roll(2));
    expect([world, await waits(healthy)]).toEqual([world, true]);
  }
  expect(gone).toBeGreaterThan(100);
});

test("a report with no time never makes a provider gone, nor does a read that fails", async () => {
  const gone: Repo = { build: { tip: 1 }, prs: [{ on: { a: 10 } }] };
  expect(await waited(gone)).toBe("gone");
  const { checks } = repo(gone);
  expect(await waited({ ...gone, checks: async (sha) => ({ runs: [], statuses: (await checks(sha)).statuses.map((s) => ({ ...s, updated_at: undefined })) }) })).toBe("tip");
  const fails = async () => { throw new Error("502"); };
  for (const read of ["pr", "main", "pulls", "pushes", "acts", "checks"] as const) await expect(waited({ ...gone, [read]: fails })).rejects.toThrow("502");
  await expect(waited({ ...gone, checks: async (sha) => (sha === "a" ? fails() : checks(sha)) })).rejects.toThrow("502");
});

test("each listed head is read once, in a repo where nothing reports and in one whose provider is gone", async () => {
  const own = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`p${i}`, i / 10]));
  const reads = async (build: Record<string, number>) => {
    const read: string[] = [];
    const r: Repo = { build, prs: [{ on: { a: 10 } }, { on: own }] };
    const { checks } = repo(r);
    await waited({ ...r, checks: (sha) => (read.push(sha), checks(sha)) });
    return [read.length, new Set(read).size];
  };
  // The PRs' 52 heads and main's.
  expect([await reads({}), await reads({ tip: 9 })]).toEqual([[53, 53], [53, 53]]);
});

test("a PR's head that is still silent a day after the last thing on its PR isn't read again until something happens there", async () => {
  const k = vercel();
  const [old, newer] = [pushOf(k, 5, 25 * 60, { updatedAt: new Date(k.clock.ms - 25 * HOUR).toISOString() }), pushOf(k, 7, 60)];
  k.clock.ms += 20 * MINUTE;
  const change = await k.enqueue(6);
  const reads = async (sha: string) => {
    const from = k.gh.calls.length;
    await k.train.withoutCi(change, "main", true);
    return k.gh.calls.slice(from).filter((c) => c.some((a) => a.includes(`/commits/${sha}/`))).length;
  };
  k.gh.provider = () => [];
  k.train.github.reported.clear();
  k.train.silentHeads.clear();
  k.train.ciHistory.clear();
  // Its check runs and its statuses.
  expect([await reads(old), await reads(newer), await reads(old)]).toEqual([2, 2, 0]);
  k.gh.pulls.get(5)!.updatedAt = new Date(k.clock.ms).toISOString();
  // The train's next look is only a day after that, and finds what came in between.
  k.clock.ms += 27 * HOUR;
  expect([await reads(old), await reads(old)]).toEqual([2, 0]);
});

test("a note promises that one more push settles it only where it does", async () => {
  const note = async (r: Repo) => seenText(await lastSeen(repo(r), NOW * HOUR, []), []);
  expect(await note({ build: { tip: 1 } })).toContain("one more push to a pull request that is ready and not a fork's settles it");
  // Another PR's report is newer than this PR's push; or this PR was marked ready just now.
  for (const r of [{ build: { a: 12.5 }, prs: [{ on: { a: 11 } }] }, { build: { tip: 1 }, acts: acts({ 0: [["ready_for_review", 12.9]] }) }] as Repo[]) {
    expect(await note(r)).toEndWith("If its provider is gone, the train stops waiting for it after two pull request heads pushed since, each silent for 15 minutes");
  }
  expect(await note({ build: { tip: 1 }, pushes: async () => ({ pushes: [], more: false }) })).toBe("The last check seen was build (ci.example.com), on tip");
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
  expect([...known.values()].map(({ on }) => [...on.values()].map((s) => [s.provider, s.sha, s.at! / HOUR]))).toEqual([[["a.example.com", a, 5], ["a.example.com", b, 3]], [["b.example.com", b, 6]], [["circleci", b, 7]]]);
  // A busy check's oldest reports are let go, not those read first.
  for (let i = 0; i < 1001; i++) remember(known, `${i}`.padStart(40, "0"), shown("https://b.example.com/6", iso(5)));
  expect([...known.values()].map(({ on }) => on.size)).toEqual([2, 1000, 1]);
  expect([...known.values()][1]!.on.has(b)).toBe(true);
});

test("a note says where the check reported last: on the PR, the default branch or another PR", async () => {
  const at = async (build: Record<string, number>, wanted: string[]) => (await lastSeen(repo({ build, mine: { on: { old: 1, now: 8 } }, onMain: { before: 0, tip: 2 }, prs: [{ on: { other: 3.9 } }] }), 9 * HOUR, wanted))?.sha;
  for (const wanted of [["build"], []]) {
    expect(await at({ old: 3, tip: 2, before: 1 }, wanted)).toBe("old");
    expect(await at({ old: 1, tip: 2, before: 3 }, wanted)).toBe("before");
    expect(await at({ old: 1, tip: 2, before: 3, other: 4 }, wanted)).toBe("other");
  }
});

test("a note names a check asked for by name, or says that none is known", async () => {
  const h = repo({ build: {}, onMain: { a: 0 }, checks: async (sha) => ({ runs: sha === "a" ? [check({ name: "test" })] : [], statuses: [] }) });
  expect(seenText(await lastSeen(h, 0, []), [])).toBe("The last check seen was test (github-actions), on a");
  expect(seenText(await lastSeen(h, 0, ["build"]), ["build"])).toBe("It waits for build, which no recent commit shows. The last check seen was test (github-actions), on a");
  expect(seenText(await lastSeen(repo({ build: {} }), 0, []), [])).toBe("No earlier check is known on this repo");
  // It ran on an open fork's PR alone, and main has a newer check of another name.
  const fork = repo({ build: { f: 2 }, prs: [{ on: { f: 1 }, fork: true }] });
  const wide = { ...fork, checks: async (sha: string) => (sha === "tip" ? { runs: [check({ name: "deploy", completed_at: iso(3) })], statuses: [] } : fork.checks(sha)) };
  expect(seenText(await lastSeen(wide, NOW * HOUR, ["build"]), ["build"])).toBe("The last check seen was build (ci.example.com), on f");
  // It ran on main too: the newer of the two is named.
  for (const [tip, sha] of [[1.5, "f"], [2.5, "tip"]] as const) {
    const both = repo({ build: { f: 2, tip }, prs: [{ on: { f: 1 }, fork: true }] });
    expect(seenText(await lastSeen(both, NOW * HOUR, ["build"]), ["build"])).toBe(`The last check seen was build (ci.example.com), on ${sha}`);
  }
});

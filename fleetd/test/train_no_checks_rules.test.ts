import { expect, test } from "bun:test";
import { ownCi } from "../src/hub/train/batch.ts";
import { QUALITY_PATH } from "../src/hub/train/github.ts";
import { REPO } from "./train_kit.ts";
import { setup, DOC, ORG, besideAGreenApp, check, deployOnly, job, kit, merges, orgRule, orgRun } from "./train_no_checks_kit.ts";

setup();

test("a workflow the organization requires is CI, though nothing reported yet and GitHub would let the train merge", async () => {
  const k = deployOnly();
  k.gh.moreRules = [{ type: "workflows", parameters: { workflows: [{ repository_id: 123, path: ".github/workflows/org.yml", ref: "refs/heads/main" }] } }];
  k.pr(2, "feature/doc", DOC);
  await k.enqueue(2);
  await k.settle();
  expect(merges(k)).toEqual([]);
  expect(k.change(2).state).toBe("ci_failed");
});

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

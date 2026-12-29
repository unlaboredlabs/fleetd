import { expect, test } from "bun:test";
import { REPO } from "./train_kit.ts";
import { setup, CI, DEPLOY, DOC, check, deployOnly, duringCi, job, kit, merges, onReviewAlone } from "./train_no_checks_kit.ts";

setup();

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

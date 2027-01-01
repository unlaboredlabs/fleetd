// fleetd's own repo files the merge train reads: .fleetd/train.json names checks its workflows report, its
// .fleetd/regenerate.json is one the train can run, and no workflow gates on the label or leaves a check to a PR's head.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { batchSkipped, gatedName, jobChecks, labelGated } from "../src/hub/train/next.ts";
import { needsPrLabels } from "../src/hub/train/pr_workflows.ts";
import { parse, PATH } from "../src/hub/train/repo_checks.ts";

const ROOT = join(import.meta.dir, "../..");
const WORKFLOWS = join(ROOT, ".github/workflows");
type Job = { name?: string; if?: string; "runs-on"?: string; uses?: string; strategy?: { matrix?: { shard?: number[] } }; needs?: string[]; steps?: { run: string }[] };
type Workflow = { name?: string; on?: Record<string, { paths?: unknown } | null>; jobs: Record<string, Job> };
const workflow = (name: string) => Bun.YAML.parse(readFileSync(join(WORKFLOWS, name), "utf8")) as Workflow;
const settings = parse(readFileSync(join(ROOT, PATH), "utf8"));

test("desktop and QA require success from every scheduled part and a positive decision to skip", () => {
  const { jobs } = workflow("ci.yml");
  for (const [gate, parts] of [["desktop", "desktop-parts"], ["qa", "screens"]] as const) {
    const job = jobs[gate]!;
    expect(job.needs).toEqual(["scope", parts]);
    expect(job.if).toContain("always()");
    const check = (scope: string, run: string, result: string) =>
      spawnSync("bash", ["-e", "-c", job.steps![0]!.run], { env: { SCOPE: scope, RUN: run, RESULT: result } }).status;
    expect(check("success", "true", "success")).toBe(0);
    expect(check("success", "false", "skipped")).toBe(0);
    for (const status of ["failure", "cancelled", "skipped", ""]) {
      expect(check(status, "false", "skipped")).toBe(1);
      expect(check("success", "true", status)).toBe(1);
    }
    expect(check("success", "", "skipped")).toBe(1);
  }
});

test("the backend gate accepts skipped jobs only after scope ruled them out", () => {
  const gate = workflow("ci.yml").jobs.fleetd!;
  expect(gate.needs).toEqual(["scope", "fleetd-build", "fleetd-engine", "fleetd-tests"]);
  const check = (scope: string, fleetd: string, engine: string, build: string, teams: string, tests: string) =>
    spawnSync("bash", ["-e", "-c", gate.steps![0]!.run], {
      env: { SCOPE: scope, FLEETD: fleetd, ENGINE: engine, BUILD: build, TEAMS: teams, TESTS: tests },
    }).status;
  expect(check("success", "false", "false", "skipped", "skipped", "skipped")).toBe(0);
  expect(check("success", "false", "true", "skipped", "success", "skipped")).toBe(0);
  expect(check("success", "true", "true", "success", "success", "success")).toBe(0);
  for (const status of ["failure", "cancelled", "skipped", ""]) {
    expect(check(status, "false", "false", "skipped", "skipped", "skipped")).toBe(1);
    expect(check("success", "true", "true", status, "success", "success")).toBe(1);
    expect(check("success", "true", "true", "success", status, "success")).toBe(1);
    expect(check("success", "true", "true", "success", "success", status)).toBe(1);
  }
  expect(check("success", "", "", "skipped", "skipped", "skipped")).toBe(1);
});

test("the train's fast checks are Linux jobs of ci.yml, including the perf budgets and every Linux QA gate", () => {
  // ci.yml runs on every PR's push: a scope step or job, never a paths filter, so each check always reports.
  expect(workflow("ci.yml").on?.pull_request?.paths).toBeUndefined();
  const jobs = Object.entries(workflow("ci.yml").jobs);
  const qa = workflow("ci.yml").jobs.qa!;
  expect(qa["runs-on"]).toBe("ubuntu-latest");
  const shards = qa.strategy!.matrix!.shard!.map((i) => qa.name!.replace("${{ matrix.shard }}", String(i)));
  expect(shards).toHaveLength(4);
  for (const shard of shards) expect(settings.fastChecks).toContain(shard);
  expect(settings.fastChecks).toContain("fleetd");
  expect(settings.fastChecks).toContain("mobile");
  // A PR that breaks the desktop's perf budgets never merges: they run on PRs, and the train waits for them.
  expect(settings.fastChecks).toContain("desktop-budgets");
  for (const check of settings.fastChecks) {
    if (shards.includes(check)) continue;
    const job = jobs.find(([id, j]) => (j.name ?? id) === check)?.[1];
    // desktop-budgets pins the Ubuntu image its baselines were measured on.
    expect(job ? String(job["runs-on"]) : `${PATH} names ${check}, which no job of ci.yml is`).toMatch(/^ubuntu-/);
    expect(job?.if ?? "").not.toContain("pull_request");
  }
});

test("no workflow gates on the label or leaves a check to each PR's own head, and every fast check is a job's", () => {
  const files = readdirSync(WORKFLOWS)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((f): [string, string] => [`.github/workflows/${f}`, readFileSync(join(WORKFLOWS, f), "utf8")]);
  expect(labelGated(files)).toEqual([]);
  expect(needsPrLabels(files, [{ path: "fleetd/src/main.ts" }], { base: "main", head: "fleetd/change" })).toBe(false);
  expect(batchSkipped(files)).toEqual([]);
  const jobs = jobChecks(files);
  for (const name of settings.fastChecks) expect(jobs.some((j) => gatedName(j, name)) ? name : `${name}: ${jobs.join(", ")}`).toBe(name);
});

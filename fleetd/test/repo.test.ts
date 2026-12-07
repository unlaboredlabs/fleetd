// fleetd's own repo files the merge train reads: .fleetd/train.json names checks its workflows report, its
// .fleetd/regenerate.json is one the train can run, and no workflow gates on the label or leaves a check to a PR's head.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { batchSkipped, gatedName, jobChecks, labelGated } from "../src/hub/train/next.ts";
import { parse, PATH } from "../src/hub/train/repo_checks.ts";

const ROOT = join(import.meta.dir, "../..");
const WORKFLOWS = join(ROOT, ".github/workflows");
type Job = { name?: string; if?: string; "runs-on"?: string; uses?: string; strategy?: { matrix?: { include?: string } } };
type Workflow = { name?: string; on?: Record<string, { paths?: unknown } | null>; jobs: Record<string, Job> };
const workflow = (name: string) => Bun.YAML.parse(readFileSync(join(WORKFLOWS, name), "utf8")) as Workflow;
const settings = parse(readFileSync(join(ROOT, PATH), "utf8"));

/** desktop-qa.yml's `qa` check names on `os`: its name with each matrix entry (a fromJSON of literal entries) put in. */
function qaShards(os: string): string[] {
  const qa = workflow("desktop-qa.yml").jobs.qa!;
  expect(qa["runs-on"]).toBe("${{ matrix.os }}");
  return [...(qa.strategy?.matrix?.include ?? "").matchAll(/\{[^{}]*\}/g)]
    .map((m) => JSON.parse(m[0]) as Record<string, unknown>)
    .filter((entry) => entry.os === os)
    .map((entry) => Object.entries(entry).reduce((name, [k, v]) => name.replaceAll(`\${{ matrix.${k} }}`, String(v)), qa.name!));
}

test("the train's fast checks are Linux jobs of ci.yml, the perf budgets among them, and every Linux QA shard", () => {
  // ci.yml runs on every PR's push: a scope step or job, never a paths filter, so each check always reports.
  expect(workflow("ci.yml").on?.pull_request?.paths).toBeUndefined();
  const jobs = Object.entries(workflow("ci.yml").jobs);
  const shards = qaShards("ubuntu-latest");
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
    .filter((f) => f.endsWith(".yml"))
    .sort()
    .map((f): [string, string] => [`.github/workflows/${f}`, readFileSync(join(WORKFLOWS, f), "utf8")]);
  expect(labelGated(files)).toEqual([]);
  expect(batchSkipped(files)).toEqual([]);
  const jobs = jobChecks(files);
  for (const name of settings.fastChecks) expect(jobs.some((j) => gatedName(j, name)) ? name : `${name}: ${jobs.join(", ")}`).toBe(name);
});

// fleetd's own repo files the merge train reads: .fleetd/train.json names checks its workflows report, its
// .fleetd/regenerate.json is one the train can run, and no workflow gates on the label or leaves a check to a PR's head.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JOBS, SCREENS } from "../scripts/reuse/jobs.ts";
import { MOST } from "../scripts/reuse/plan.ts";
import { batchSkipped, gatedName, jobChecks, labelGated } from "../src/hub/train/next.ts";
import { needsPrLabels } from "../src/hub/train/pr_workflows.ts";
import { parse, PATH } from "../src/hub/train/repo_checks.ts";

const ROOT = join(import.meta.dir, "../..");
const WORKFLOWS = join(ROOT, ".github/workflows");
type Job = { name?: string; if?: string; "runs-on"?: string; uses?: string; strategy?: { matrix?: Record<string, unknown> & { shard?: number[]; include?: string } }; needs?: string[]; steps?: { id?: string; if?: string; run: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, unknown> }[] };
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

test("fleetd's check passes only when the build, the binary and every planned test job did, or had nothing to do", () => {
  const gate = workflow("ci.yml").jobs.fleetd!;
  expect(gate.needs).toEqual(["scope", "fleetd-build", "fleetd-binary", "fleetd-tests"]);
  const check = (env: Partial<Record<"SCOPE" | "BUILD" | "BINARY" | "TESTS", string>>) =>
    spawnSync("bash", ["-e", "-c", gate.steps![0]!.run], {
      env: { SCOPE: "success", BUILD: "true:success", BINARY: "true:success", TESTS: '[{"part":1,"names":"a"}]:success', ...env },
    }).status;
  expect(check({})).toBe(0);
  expect(check({ TESTS: "[]:skipped" })).toBe(0);
  expect(check({ BUILD: "false:skipped" })).toBe(0);
  expect(check({ BUILD: "false:skipped", BINARY: "false:skipped", TESTS: "[]:skipped" })).toBe(0);
  for (const status of ["failure", "cancelled", "skipped", ""]) {
    expect(check({ SCOPE: status })).toBe(1);
    for (const job of ["BUILD", "BINARY"] as const) expect(check({ [job]: `true:${status}` })).toBe(1);
    expect(check({ TESTS: `[{"part":1,"names":"a"}]:${status}` })).toBe(1);
  }
  expect(check({ BUILD: "false:failure" })).toBe(1);
  expect(check({ TESTS: ":skipped" })).toBe(1);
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

/** The one job that waits for the event: a push to main runs the screens in desktop-qa.yml. */
const MAINS_SCREENS = "${{ (github.event_name == 'pull_request' || inputs.fresh) && 'screens-1 screens-2 screens-3 screens-4' || '' }}";

test("Scope alone starts each job whose result is kept, and main keeps what every one of them passed", () => {
  const { jobs } = workflow("ci.yml");
  // Every job of them in every run, by its bare name: whether one's files changed is the plan's to say, from all it depends on
  // (closure.ts). A list of paths here beside that left some out.
  const planned = Object.values(jobs).flatMap((job) => (job.steps ?? []).flatMap((step) => (step.env?.JOBS === undefined ? [] : String(step.env.JOBS).replace(MAINS_SCREENS, "screens-1 screens-2 screens-3 screens-4").trim().split(/\s+/))));
  expect(planned.toSorted()).toEqual(Object.keys(JOBS).sort());
  // The screens alone wait for the event: a push to main runs them in desktop-qa.yml.
  const parts: Record<string, string> = { desktop: "desktop-parts", "desktop-budgets": "desktop-budgets-parts" };
  for (const each of Object.keys(JOBS)) {
    const screens = each.startsWith("screens-");
    const id = screens ? "screens-" : each;
    const job = screens ? "screens" : (parts[id] ?? id);
    expect(jobs[job]!.if, id).toMatch(new RegExp(`^contains\\(needs\\.(?:scope|desktop-budgets-plan)\\.outputs\\.jobs, '"${id}${screens ? "" : '"'}'\\)$`));
    expect(jobs["fleetd-keep"]!.needs, id).toContain(job);
    // The screens' workflow first asks whether to run.
    const steps = screens ? workflow("desktop-qa.yml").jobs.qa!.steps!.filter((step) => step.id !== "passed") : jobs[job]!.steps;
    expect(steps!.slice(0, 2).map((step) => [step.uses, step.with?.job]), id).toEqual([[expect.stringMatching(/^actions\/checkout@/), undefined], ["./.github/actions/only", screens ? "screens-${{ fromJSON('[0,1,2,3,4,1,2,3,4]')[matrix.shard] }}" : id]]);
  }
});

test("each of main's screen checks is there on every commit, and skips nothing with reuse off", () => {
  const { qa } = workflow("desktop-qa.yml").jobs;
  // One GitHub skips as a whole, or that waits for another, has no name the train could read (engine/src/train/verify.ts).
  expect(Object.keys(workflow("desktop-qa.yml").jobs)).toEqual(["qa"]);
  expect([qa!.if, qa!.needs]).toEqual([undefined, undefined]);
  // What the plan says alone decides, so a new runner image or a kept failure runs them, and TEST_REUSE=off does.
  const [, passed, ...rest] = qa!.steps!;
  expect([passed!.id, passed!.uses, passed!.with]).toEqual(["passed", "./.github/actions/passed", { job: "screens-${{ matrix.shard }}", reuse: "${{ vars.TEST_REUSE }}" }]);
  for (const step of rest) expect(step.if).toContain("steps.passed.outputs.start != 'false'");
});

test("the screens' parts a plan starts are the shards that run, halved where a pull request changes the desktop app alone", () => {
  const step = workflow("ci.yml").jobs.scope!.steps!.find((step) => step.id === "shards")!;
  const shards = (jobs: string, split: string) => {
    const { status, stdout } = spawnSync("bash", ["-e", "-c", step.run], { env: { PATH: process.env.PATH, START: jobs, SPLIT: split, GITHUB_OUTPUT: "/dev/null" }, encoding: "utf8" });
    return status === 0 ? stdout.trim() : "failed";
  };
  expect(shards('["site","screens-2","screens-4"]', "false")).toBe("shards=[2,4]");
  expect(shards('["screens-2","screens-4"]', "true")).toBe("shards=[2,4,6,8]");
  expect(shards('["site"]', "true")).toBe("shards=[]");
  // Never half of them by default.
  expect(shards("", "true")).toBe("failed");
});

test("of eight shards two are always the halves of one of four, and each screen is in one", () => {
  const dir = mkdtempSync(join(tmpdir(), "screens-"));
  // In place of Playwright: lists forty tests, or those of --test-list's file.
  writeFileSync(join(dir, "pnpm"), `#!/usr/bin/env bash
if [ "\${@: -2:1}" = --test-list ]; then tests=$(cat "\${@: -1}"); else tests=$(for i in $(seq 40); do echo "[screens] › screens.spec.ts:$i:1 › screen $i"; done); fi
echo "$tests"
echo "Total: $(wc -l <<<"$tests") tests in 1 file"
`, { mode: 0o755 });
  const shard = (which: string) => {
    const { status, stderr } = spawnSync("node", [join(ROOT, ".github/desktop-screens.mjs"), which], { env: { PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir }, encoding: "utf8" });
    if (status !== 0) throw new Error(stderr);
    return readFileSync(join(dir, "screens.txt"), "utf8").trim().split("\n").sort();
  };
  const quarters = SCREENS.map((part) => shard(`${part}/4`));
  expect(new Set(quarters.flat()).size).toBe(40);
  expect(quarters.flat()).toHaveLength(40);
  expect(SCREENS.map((part) => [...shard(`${part}/8`), ...shard(`${part + 4}/8`)].sort())).toEqual(quarters);
  expect(() => shard("1/3")).toThrow("No split in 3");
  rmSync(dir, { recursive: true });
});

test("a job of ci.yml reads only the results of jobs it waits for: another's are empty", () => {
  const { jobs } = workflow("ci.yml");
  const unheard = Object.entries(jobs).flatMap(([id, job]) =>
    [...new Set([...JSON.stringify(job).matchAll(/\bneeds\.([\w-]+)/g)].map((m) => m[1]!))].filter((other) => ![job.needs ?? []].flat().includes(other)).map((other) => `${id} reads ${other}`),
  );
  expect(unheard).toEqual([]);
});

test("each action from outside that CI's jobs use is named by its commit, as their results are kept under that name", () => {
  const seen = new Set<string>();
  const open = (file: string): string[] => {
    if (seen.has(file)) return [];
    seen.add(file);
    return [...readFileSync(join(ROOT, file), "utf8").matchAll(/^\s*(?:- )?uses: (\S+)/gm)].flatMap(([, uses]) => {
      if (uses!.startsWith("./.github/actions/")) return open(`${uses!.slice(2)}/action.yml`);
      return uses!.startsWith("./") || /@[0-9a-f]{40}$/.test(uses!) ? [] : [`${file}: ${uses}`];
    });
  };
  expect([".github/workflows/ci.yml", ".github/workflows/desktop-qa.yml"].flatMap(open)).toEqual([]);
  expect(seen.size).toBeGreaterThan(3);
});

/** The checks a run of `file` reports, of a matrix an expression makes the last list, which is main's. */
function checks(file: string): string[] {
  return Object.entries(workflow(file).jobs).flatMap(([id, job]) => {
    const { include, ...lists } = job.strategy?.matrix ?? {};
    // The one matrix a job's output makes: the test files' parts.
    if (include !== undefined) expect(include).toBe("${{ fromJSON(needs.scope.outputs.tests) }}");
    const all = Object.entries(include === undefined ? lists : { part: Array.from({ length: MOST }, (_, i) => i + 1) }).map(([key, values]) => {
      const list = Array.isArray(values) ? values : JSON.parse(String(values).match(/\[[^[\]]*\](?='\))/g)!.at(-1)!);
      return [key, list as unknown[]] as const;
    });
    const name = job.name ?? (all.length > 0 ? `${id} (${all.map(([key]) => `\${{ matrix.${key} }}`).join(", ")})` : id);
    const names = all.reduce((out, [key, values]) => out.flatMap((each) => values.map((v) => each.replace(`\${{ matrix.${key} }}`, String(v)))), [name.replace("${{ inputs.split && 8 || 4 }}", "4")]);
    return job.uses ? names.flatMap((each) => [each, ...checks(job.uses!.split("/").at(-1)!).map((inner) => `${each} / ${inner}`)]) : names;
  });
}

test("a red check of the night's run without reuse blames no merge: the train knows each by name", () => {
  expect(workflow("fresh.yml").jobs.fresh!.uses).toBe("./.github/workflows/ci.yml");
  const names = checks("ci.yml");
  expect(names).toContain("fleetd tests (9)");
  expect(names).toContain("desktop-parts (all)");
  expect(names).toContain("screens / qa (ubuntu-latest, 4/4)");
  expect(names.map((name) => `fresh / ${name}`).filter((name) => !settings.afterMerge.includes(name))).toEqual([]);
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

test("an action of ours reads no variable or secret itself: GitHub gives it only what its caller passes", () => {
  const folder = join(WORKFLOWS, "../actions");
  const files = readdirSync(folder).map((name) => join(folder, name, "action.yml")).filter((path) => existsSync(path));
  expect(files.length).toBeGreaterThan(3);
  expect(files.filter((path) => /\$\{\{[^}]*\b(?:vars|secrets)\./.test(readFileSync(path, "utf8")))).toEqual([]);
});

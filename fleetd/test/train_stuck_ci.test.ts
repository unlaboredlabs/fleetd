// The train never sits on a PR whose CI won't come (fleetd-cloud #1037, 2026-11-27): the pin bump's head had only its
// own manual CI run, red, beside a pull_request run waiting for an approval; CI's time started over at each workspace
// restart; and the train kept waiting on it after the PR was closed.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { TrainOptions } from "../src/hub/train/service.ts";
import { job as trainJob, Kit, REPO } from "./train_kit.ts";

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});
setDefaultTimeout(30_000);

const BEFORE = "2026-10-17T09:00:00Z";

/** A Kit whose waits run `hook` with the clock after each, as the train's CI wait sleeps. */
const kit = (hook?: (k: Kit) => void) => {
  const box: { k?: Kit } = {};
  const sleep: TrainOptions["sleep"] = async (ms) => {
    box.k!.clock.ms += ms;
    hook?.(box.k!);
    await Bun.sleep(0);
  };
  const k = new Kit({ sleep });
  box.k = k;
  kits.push(k);
  return k;
};

/** A job `id` of workflow run `run`, done with `conclusion`, or running while it is undefined. */
const job = (id: number, run: number, name: string, conclusion?: string) => trainJob(id, run, name, conclusion, BEFORE);

test("a red manual run of the workflow whose pull_request run never started is the PR's CI: it goes back at once", async () => {
  const k = kit();
  // The pin bump pushes with the workflow's token: CI's pull_request run (1) waits for an approval with no job, and the
  // bump starts CI itself (run 2, the same workflow 7), which fails.
  k.gh.runs = () => [job(5, 2, "pin", "success"), job(10, 2, "check", "failure")];
  k.gh.runEvents.push([1, "pull_request", 7], [2, "workflow_dispatch", 7]);
  k.pr(7, "fleetd/pin-bump", { "package.json": "{}\n" });
  await k.enqueue(7);
  const began = k.clock.ms;
  await k.settle();
  const change = k.change(7);
  expect(change.state).toBe("ci_failed");
  expect(change.lastError).toContain("CI failed on");
  expect(change.lastError).toContain("check (failure)");
  // Not after CI's time ran out on a head with "no checks".
  expect(k.clock.ms - began).toBeLessThan(k.train.options.ciTimeoutMs);
});

/** One approved head, still red after the train's own retry. */
async function parked(required = ["build", "test"], moreRules: unknown[] = [], runs = [job(5, 2, "build", "success"), job(10, 2, "test", "failure")]) {
  const k = kit();
  k.gh.required = required;
  k.gh.moreRules = moreRules;
  k.pr(7, "fleetd/retry", { "a.md": "a\n" });
  k.host.tasks.get("T7")!.state = "running";
  k.gh.runs = () => runs;
  await k.enqueue(7);
  await k.settle();
  expect(k.change(7).state).toBe("ci_failed");
  expect(k.host.sends).toHaveLength(1);
  k.host.tasks.get("T7")!.state = "done";
  return k;
}

test("a green rerun on the same head goes back to ready and merges without a push or another fix request", async () => {
  const k = await parked();
  const { headSha, reviews } = k.change(7);
  k.gh.runs = () => [job(5, 2, "build", "success"), job(2010, 2, "test", "success")];
  await k.train.refresh(REPO);
  expect(k.change(7)).toMatchObject({ state: "ready", headSha, reviews });
  expect(k.change(7).lastError).toBeUndefined();
  await k.settle();
  expect(k.change(7)).toMatchObject({ state: "merged", headSha });
  expect(k.host.sends).toHaveLength(1);
});

test("a red, running, missing or cancelled required job and a hold each keep a rerun parked", async () => {
  const k = await parked();
  k.host.tasks.get("T7")!.state = "running";
  const build = job(5, 2, "build", "success");
  const passed = job(2010, 2, "test", "success");
  for (const runs of [
    [passed, job(2011, 2, "build", "failure")],
    [build, job(2012, 2, "test")],
    [passed],
    [passed, { ...build, head_sha: "b".repeat(40) }],
    [build, job(2013, 2, "test", "cancelled")],
  ]) {
    k.gh.runs = () => runs;
    await k.train.refresh(REPO);
    expect(k.change(7).state).toBe("ci_failed");
  }
  expect(k.gh.reruns).toContain(2013);
  k.gh.runs = () => [build, passed];
  k.gh.pulls.get(7)!.labels = ["hold"];
  await k.train.refresh(REPO);
  expect((await k.enqueue(7)).state).toBe("ci_failed");
  expect(k.host.sends).toHaveLength(1);
  k.gh.pulls.get(7)!.labels = [];
  await k.train.refresh(REPO);
  expect(k.change(7).state).toBe("ready");
});

test("a green rerun still waits for the required scan on enqueue", async () => {
  const k = await parked(["build"], [{ type: "code_scanning", parameters: {
    code_scanning_tools: [{ tool: "CodeQL", alerts_threshold: "errors", security_alerts_threshold: "high_or_higher" }],
  } }]);
  const passed = [job(5, 2, "build", "success"), job(2010, 2, "test", "success")];
  k.gh.runs = () => passed;
  expect((await k.enqueue(7)).state).toBe("ci_failed");
  k.gh.runs = () => [...passed, { ...job(6, 2, "CodeQL", "success"), app: { slug: "github-advanced-security" } }];
  expect((await k.enqueue(7)).state).toBe("ready");
});

test("only a confirmed repeat failure continues the idle writer once", async () => {
  const k = await parked(["build"]);
  const red = k.gh.runs;
  k.gh.runs = () => [job(5, 2, "build", "success"), job(2010, 2, "test")];
  await k.train.refresh(REPO);
  expect(k.host.sends).toHaveLength(1);
  k.gh.runs = red;
  await k.train.refresh(REPO);
  await k.train.refresh(REPO);
  expect(k.host.sends).toHaveLength(2);
  expect(k.train.records.wait(k.change(7).changeId, "back")?.state).toBe("woken");
});

test("an older green job with the same name cannot stand in for the missing workflow", async () => {
  const other = [job(5, 1, "build", "success"), job(6, 1, "test", "success")];
  const k = await parked(["build"], [], [...other, job(10, 2, "test", "failure")]);
  // The hub before the upgrade left no CI wait. During a rerun GitHub omits the job until it starts.
  k.train.records.endWait(k.change(7).changeId, "ci");
  k.gh.runs = () => other;
  const empty = { status: "queued", conclusion: "", latest_check_runs_count: 0 };
  const green = { status: "completed", conclusion: "success", latest_check_runs_count: 2 };
  for (const conclusion of ["", "failure", "cancelled", "timed_out"]) {
    k.gh.suites = [empty, green, { ...green, status: conclusion ? "completed" : "in_progress", conclusion }];
    await k.train.refresh(REPO);
    expect((await k.enqueue(7)).state).toBe("ci_failed");
  }
  expect(k.host.sends).toHaveLength(1);
  k.gh.runs = () => [...other, job(2010, 3, "test", "success")];
  k.gh.suites = [empty, green, green];
  expect((await k.enqueue(7)).state).toBe("ready");
});

test("a clipped failure message still waits for the entire matrix", async () => {
  const jobs = (offset: number, verdict: string) => [job(5, 2, "build", "success"), ...Array.from({ length: 42 }, (_, i) =>
    job(10 + offset + i, 2, `integration test (ubuntu-latest, node-22, ${i}/42)`, verdict))];
  const k = await parked(["build"], [], jobs(0, "failure"));
  expect(k.change(7).lastError?.endsWith("…")).toBe(true);
  k.train.records.endWait(k.change(7).changeId, "ci");
  k.gh.runs = () => jobs(2000, "success");
  await k.train.refresh(REPO);
  expect(k.change(7).state).toBe("ready");
});

test("the writer only hears about jobs still failing while the train keeps both failures", async () => {
  const shown = [job(5, 1, "build", "success"), job(6, 1, "lint", "failure")];
  const k = await parked(["build"], [], [...shown, job(10, 2, "test", "failure")]);
  const original = k.change(7).lastError;
  k.gh.runs = () => [...shown, job(2010, 2, "test", "success")];
  await k.train.refresh(REPO);
  expect(k.host.sends).toHaveLength(2);
  expect(k.host.sends[1]![1]).toContain("lint (failure)");
  expect(k.host.sends[1]![1]).not.toContain("test (failure)");
  expect(k.change(7).lastError).toBe(original);
});

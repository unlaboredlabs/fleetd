// What a base's rules wait for on a head beyond its required checks (the hub's service.ts `ruledRuns`): an
// organization's required workflow, a code scan, Code Quality's analysis. No check names them, and the App may be
// allowed past them, so the train itself waits until each has passed.
import type { CheckRun } from "fleetd/hub/train/checks";
import { workflowRun } from "fleetd/hub/train/checks";
import { type Checks, checks } from "fleetd/hub/train/rules";
import { hostOf } from "fleetd/shared/git_host";
import type { Service } from "../area.ts";
import { type CiRules, GithubUnavailable, type HeadRun, QUALITY_PATH, type TrainGithub } from "./host.ts";
import { warnHourly } from "./warn.ts";

/** The check Code Quality shows on a PR, by GitHub's docs, alone or before ` / <its job>`. */
const QUALITY_CHECK = "CodeQL - Code Quality";

export function skippedChecks(runs: CheckRun[]): Checks {
  return { kind: "red", runs: runs.map((r) => ({ ...r, name: `${r.name} (skipped)` })) };
}

/** The checks among `runs` the rules' runs come with, judged, and what of the rules hasn't passed on `sha`. Rules GitHub didn't give are waited for. */
export async function ruledRuns(github: TrainGithub, service: Service, team: string, repo: string, base: string, sha: string, runs: CheckRun[], direct = false): Promise<{ read: Checks; missing: string[] }> {
  const passed = (r: { status?: string | null; conclusion?: string | null }) =>
    r.status === "completed" && (r.conclusion === "success" || (!direct && (r.conclusion === "skipped" || r.conclusion === "neutral")));
  let rules: CiRules;
  let started: HeadRun[] = [];
  try {
    rules = await github.ciRules(service, team, repo, base);
    if (!rules.waits) return { read: { kind: "none" }, missing: [] };
    if (rules.runs.length > 0 || rules.quality) started = await github.headRuns(service, team, repo, sha);
  } catch (error) {
    if (error instanceof GithubUnavailable) throw error;
    const why = (error as Error).message;
    warnHourly(service, `${team} rules of ${repo} ${base}`, why, `train: what the rules of ${repo} ${base} wait for was not read: ${why}`);
    return { read: { kind: "none" }, missing: [`what the rules of ${base} wait for (${hostOf(repo).name} didn't say)`] };
  }
  const found: CheckRun[] = [];
  const skipped: CheckRun[] = [];
  const missing: string[] = [];
  for (const tool of rules.scans) {
    const scan = runs.filter((r) => r.name === tool && r.app?.slug === "github-advanced-security");
    found.push(...scan);
    const skips = scan.filter((r) => r.conclusion === "skipped");
    if (direct && skips.length) skipped.push(...skips);
    else if (scan.length === 0 || !scan.every(passed)) missing.push(`${tool} (a required scan)`);
  }
  // Each workflow's newest run for each event it started on.
  const wait = (its: HeadRun[], workflows: number, name: string) => {
    const newest = its.filter((r) => !its.some((o) => o.workflow_id === r.workflow_id && o.event === r.event && o.id > r.id));
    for (const r of newest) {
      if (r.conclusion === "skipped") skipped.push({ id: r.id, name, status: "completed", conclusion: "skipped" });
    }
    found.push(...runs.filter((r) => newest.some((n) => n.id === workflowRun(r))));
    if (new Set(newest.map((r) => r.workflow_id)).size < workflows || !newest.every(passed)) missing.push(name);
  };
  for (const path of new Set(rules.runs.map((w) => w.path))) {
    // GitHub starts a rule's workflow as one of its own, apart from the repo's own of that path. A run doesn't name the
    // repo its file is from: two repos' workflows of one path are two to wait for.
    const its = started.filter((r) => r.path === path && r.workflow_url?.includes("/required_workflows/"));
    wait(its, new Set(rules.runs.filter((w) => w.path === path).map((w) => w.repository_id)).size, `${path} (a required workflow)`);
  }
  if (rules.quality) {
    const quality = runs.filter((r) => r.name.startsWith(QUALITY_CHECK));
    found.push(...quality);
    skipped.push(...quality.filter((r) => r.conclusion === "skipped"));
    if (!quality.every(passed)) missing.push(QUALITY_CHECK);
    wait(started.filter((r) => r.path === QUALITY_PATH), 1, "Code Quality (a required analysis)");
  }
  // A rule that waits for something in a shape fleetd doesn't know.
  if (rules.runs.length === 0 && rules.scans.length === 0 && !rules.quality) missing.push(`a run the rules of ${base} require`);
  return { read: direct && skipped.length ? skippedChecks(skipped) : checks(found), missing };
}

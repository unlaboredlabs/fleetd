// A direct landing has no PR merge to enforce GitHub's checks. Apply the same rule while the train
// waits and again on the exact landing commit immediately before asking GitHub to move the base.
import { type CheckRun, type CommitStatus, workflowRun } from "fleetd/hub/train/checks";
import { type Checks, Fast, statusRuns } from "fleetd/hub/train/rules";
import { TRAIN_CONTEXT } from "fleetd/hub/train/text";
import type { Service } from "../area.ts";
import type { RequiredChecks, TrainGithub } from "./host.ts";
import { ruledRuns } from "./ruled.ts";
import { latestFor } from "./records.ts";

export const NO_CI_WAIT = "no_ci";

/** Only a retry of the same job replaces its result. A status and a run of the same name both count. */
export function reportsOf(runs: CheckRun[], statuses: CommitStatus[]): CheckRun[] {
  const latest = new Map<string, CheckRun>();
  for (const r of runs) {
    if (r.name === TRAIN_CONTEXT) continue;
    const workflow = workflowRun(r);
    const key = workflow === undefined ? String(r.id) : JSON.stringify([r.app?.slug, workflow, r.name]);
    if ((latest.get(key)?.id ?? -1) < r.id) latest.set(key, r);
  }
  // GitHub's combined status returns only the latest result for each context.
  return [...latest.values(), ...statusRuns(statuses, new Fast([], { fastChecks: [], afterMerge: [] }))];
}

/** Without named requirements, every job that started must pass and at least one must have run. */
export function directChecks(sha: string, required: RequiredChecks, reports: CheckRun[]): Checks {
  const names = required.names.filter((name) => name !== TRAIN_CONTEXT);
  if (reports.some((r) => r.head_sha && r.head_sha.toLowerCase() !== sha)) return { kind: "pending" };
  const skipped = reports.filter((r) => r.conclusion === "skipped");
  const stops = skipped.filter((r) => names.includes(r.name) || skipped.length === reports.length);
  if (stops.length) return { kind: "red", runs: stops.map((r) => ({ ...r, name: `${r.name} (skipped)` })) };
  if (!required.complete) return { kind: "pending" };
  if (!reports.length && !names.length) return { kind: "none" };
  const needed = reports.filter((r) => names.length ? names.includes(r.name) : r.conclusion !== "skipped");
  const failed = needed.filter((r) => r.status === "completed" && !r.asked_again && r.conclusion !== "success");
  if (failed.length) return { kind: "red", runs: failed };
  if (names.some((name) => !needed.some((r) => r.name === name)) || needed.some((r) => r.status !== "completed" || r.asked_again)) return { kind: "pending" };
  return { kind: "green" };
}

/** A missing report is safe only when the train just established that no CI applies to this very head. */
export async function passed(host: TrainGithub, service: Service, team: string, repo: string, n: number, base: string, sha: string): Promise<boolean> {
  const [required, shown] = await Promise.all([host.required(service, team, repo, base, true), host.checks(service, team, repo, sha, base, true)]);
  const reports = reportsOf(shown.runs, shown.statuses);
  const result = directChecks(sha, required, reports);
  if (result.kind === "pending" || result.kind === "red") return false;
  const ruled = await ruledRuns(host, service, team, repo, base, sha, reports, true);
  if (ruled.missing.length || ruled.read.kind === "red" || ruled.read.kind === "pending") return false;
  if (result.kind === "green") return true;
  return service.db.transaction(team, async (tx) => {
    const change = await latestFor(tx, repo, n);
    return change?.state === "merging" && change.headSha === sha &&
      (await tx`select 1 from train_waits where change_id = ${change.changeId} and kind = ${NO_CI_WAIT} and head = ${sha}`).length > 0;
  });
}

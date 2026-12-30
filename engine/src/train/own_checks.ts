// A direct landing has no PR merge to enforce GitHub's checks. Apply the same rule while the train
// waits and again on the exact landing commit immediately before asking GitHub to move the base.
import type { CheckRun, CommitStatus } from "fleetd/hub/train/checks";
import { batchSkipped, jobChecks, type Workflows } from "fleetd/hub/train/next_rules";
import { ALL_SKIPPED_WAIT_MS } from "fleetd/hub/train/notes";
import { type Checks, Fast, statusRuns } from "fleetd/hub/train/rules";
import { TRAIN_CONTEXT } from "fleetd/hub/train/text";
import type { Service } from "../area.ts";
import type { RequiredChecks, TrainGithub } from "./host.ts";
import { ruledRuns, skippedChecks } from "./ruled.ts";
import { latestFor } from "./records.ts";
import { fastOf, judge, type Judged } from "./settings.ts";
import { undefinedAt } from "./tree.ts";

export const NO_CI_WAIT = "no_ci";

/** GitHub lists the latest attempts. Even within one workflow different jobs can have the same name.
 * Only the train's commit status is ours to ignore, never a check run of that name. */
export function reportsOf(runs: CheckRun[], statuses: CommitStatus[]): CheckRun[] {
  return [...runs, ...statusRuns(statuses, new Fast([], { fastChecks: [], afterMerge: [] }))];
}

const requiredNames = (required: RequiredChecks) =>
  required.names.filter((name) => name !== TRAIN_CONTEXT || required.sources?.some((s) => s.name === name));

/** Without named requirements, every job that started must pass and at least one must have run. */
export function directChecks(sha: string, required: RequiredChecks, reports: CheckRun[]): Checks {
  const names = requiredNames(required);
  if (reports.some((r) => r.head_sha && r.head_sha.toLowerCase() !== sha)) return { kind: "pending" };
  const needed = reports.filter((r) => {
    if (!names.length) return r.conclusion !== "skipped";
    const pins = required.sources?.filter((s) => s.name === r.name);
    return pins?.length ? pins.some((s) => s.appId === r.app?.id) : names.includes(r.name);
  });
  const skipped = needed.filter((r) => r.conclusion === "skipped");
  if (skipped.length) return skippedChecks(skipped);
  if (!required.complete) return { kind: "pending" };
  if (!reports.length && !names.length) return { kind: "none" };
  const failed = needed.filter((r) => r.status === "completed" && !r.asked_again && r.conclusion !== "success");
  if (failed.length) return { kind: "red", runs: failed };
  if (!needed.length || names.some((name) => !needed.some((r) => r.name === name)) ||
      required.sources?.some((s) => !needed.some((r) => r.name === s.name && r.app?.id === s.appId)) ||
      needed.some((r) => r.status !== "completed" || r.asked_again)) return { kind: "pending" };
  return { kind: "green" };
}

/** A host without timestamps gets the same grace from the first observation of each new set of skips. */
async function lastSkip(service: Service, team: string, repo: string, changeId: string, sha: string, reports: CheckRun[]): Promise<number> {
  const times = reports.map((r) => Date.parse(r.completed_at ?? r.started_at ?? ""));
  if (times.every(Number.isFinite)) return Math.max(...times);
  const key = [sha, ...reports.map((r) => r.id).sort()].join(":");
  const [row] = await service.db.transaction(team, (tx) => tx<{ since_ms: string }[]>`
    insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${changeId}, 'all_skipped', ${repo}, ${key}, ${service.clock.now()}, 'waiting')
    on conflict (team_id, change_id, kind) do update set head = excluded.head,
      since_ms = case when train_waits.head = excluded.head then train_waits.since_ms else excluded.since_ms end returning since_ms`);
  return Number(row!.since_ms);
}

/** Both reads enforce the repo's fast checks as well as GitHub's rules. The last read refreshes the base. */
export async function directCi(host: TrainGithub, service: Service, team: string, repo: string, base: string, sha: string, workflows: Pick<Workflows, "batch" | "jobs"> | undefined, changeId?: string): Promise<Judged> {
  const fresh = changeId === undefined;
  const { fast, required, settings } = await fastOf(host, service, team, repo, base, fresh);
  const { runs, statuses } = await host.checks(service, team, repo, sha, base, true);
  const reports = reportsOf(runs, statuses);
  const decide = (gone: string[]) => judge(reports, [], fast, required, settings, gone, workflows?.batch, true);
  let ci = decide([]);
  if (ci.unreported.length) {
    const gone = await undefinedAt(host, service, team, repo, workflows?.jobs, sha, ci.unreported);
    if (gone.length) ci = decide(gone);
  }
  const strict = directChecks(sha, required, reports);
  // A required skip is final, even beside a cancelled or failed job that the train would retry.
  const ruled = await ruledRuns(host, service, team, repo, base, sha, reports, true);
  if (ruled.read.kind === "red" && ruled.read.runs.some((r) => r.conclusion === "skipped")) return { ...ci, read: ruled.read };
  if (strict.kind === "red") return { ...ci, read: strict };
  // GitHub identifies the creator of a commit status, not its App. A login cannot prove an App pin.
  for (const { name, appId } of required.sources ?? []) {
    if (runs.some((r) => r.name === name && r.app?.id === appId)) continue;
    if (statuses.some((s) => s.context === name && s.state !== "pending")) {
      const why = `${name} (GitHub does not identify the App behind this status. Use a check run from App ${appId}.)`;
      return { ...ci, read: { kind: "red", runs: [{ id: 0, status: "completed", conclusion: "failure", name: why }] } };
    }
  }
  if (ci.read.kind === "red") return ci;
  if (ruled.read.kind === "red") return { ...ci, read: ruled.read };
  if (ruled.missing.length || ruled.read.kind === "pending") {
    return { ...ci, read: { kind: "pending" }, unreported: [...ci.unreported, ...ruled.missing] };
  }
  if (!reports.length) {
    if (!fresh && !required.sources?.some((s) => s.name === TRAIN_CONTEXT)) return ci; // goneChecks decides whether CI applies.
    if (fast?.set.length) return { ...ci, read: { kind: "pending" } };
  }
  if (ci.read.kind === "pending") return ci;
  if (changeId && required.complete && !requiredNames(required).length && reports.every((r) => r.conclusion === "skipped")) {
    const since = await lastSkip(service, team, repo, changeId, sha, reports);
    if (service.clock.now() - since >= ALL_SKIPPED_WAIT_MS) return { ...ci, read: skippedChecks(reports) };
  }
  if (strict.kind === "green" && ci.read.kind !== "green") return { ...ci, read: { kind: "pending" } };
  return { ...ci, read: strict };
}

/** A missing report is safe only when the train just established that no CI applies to this very head. */
export async function passed(host: TrainGithub, service: Service, team: string, repo: string, n: number, base: string, sha: string): Promise<boolean> {
  const files = await host.workflowFiles(service, team, repo, base);
  const { read } = await directCi(host, service, team, repo, base, sha, { batch: batchSkipped(files), jobs: jobChecks(files) });
  if (read.kind !== "none") return read.kind === "green";
  return service.db.transaction(team, async (tx) => {
    const change = await latestFor(tx, repo, n);
    return change?.state === "merging" && change.headSha === sha &&
      (await tx`select 1 from train_waits where change_id = ${change.changeId} and kind = ${NO_CI_WAIT} and head = ${sha}`).length > 0;
  });
}

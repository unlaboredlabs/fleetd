// What the merge train does differently where a git host can't work as GitHub does: which of its ways a repo gets, by
// the facts of its host (shared/git_host.ts), never by the host's name. Pure, so the cloud's train follows the same
// rules. On GitHub each answers what the train always did.
import { hostOf } from "../../shared/git_host.ts";
import { type CheckRun, workflowRun } from "./checks.ts";

/** Why `repo`'s PRs never merge in a batch, as the person reads it; undefined where the host can test PRs together. */
export function noBatches(repo: string): string | undefined {
  const { can, name } = hostOf(repo);
  return can.batches ? undefined : `${name} has no way to test PRs together, so they merge one by one`;
}

/** Whether git in the bot's checkout brings a PR's branch up to date, as the host can't. */
export const rebasesWithGit = (repo: string): boolean => !hostOf(repo).can.updateBranch;

/** Whether whole diffs, and the patch ids a review's credit hangs on, come from git in the bot's checkout. */
export const diffsWithGit = (repo: string): boolean => hostOf(repo).can.diff === "git";

/** Whether every merge of `repo` names the base commit it goes on, tested there before the merge or not. */
export const namesBase = (repo: string): boolean => hostOf(repo).can.checkedBase;

/** Whether a refused merge is read back before anything else: the host may have done it all the same. */
export const readsMergeBack = namesBase;

/**
 * Running a red check again. `job`: the check's job alone, GitHub's way. `run`: the whole workflow run behind it.
 * `ask`: the reporter is asked for that check again. Undefined: it can't be traced, so its failure stands.
 */
export type RerunAs = { kind: "job" } | { kind: "run"; run: number } | { kind: "ask"; check: number };
export function rerunAs(repo: string, check: CheckRun): RerunAs | undefined {
  const how = hostOf(repo).can.rerun;
  if (how === "job") return { kind: "job" };
  if (how === "ask") return { kind: "ask", check: check.id };
  const run = workflowRun(check);
  return run === undefined ? undefined : { kind: "run", run };
}

/** Whether a check's job runs again on its own there. */
export const rerunsJobs = (repo: string): boolean => hostOf(repo).can.rerun === "job";

/** What a result of `check` must be newer than once it is asked for again at `now`: the run re-run, or the request. */
export function rerunFloor(repo: string, check: CheckRun, now: number): number {
  const as = rerunAs(repo, check);
  return as?.kind === "run" ? as.run : Math.max(now, check.id);
}

/** Whether `check` is a result of its re-run, past `floor` (`rerunFloor`): an earlier one never counts. */
export function pastRerun(repo: string, check: CheckRun, floor: number): boolean {
  const at = hostOf(repo).can.rerun === "run" ? workflowRun(check) : check.id;
  return at !== undefined && at > floor;
}

/**
 * The checks `runs` on `sha` with every one asked for again (`asked`, its name and `rerunFloor`) still running until a
 * result of the re-run shows, listed or not.
 */
export function awaitReruns(repo: string, sha: string, runs: CheckRun[], asked: ReadonlyMap<string, number>): CheckRun[] {
  if (asked.size === 0) return runs;
  const running = { status: "in_progress", conclusion: null, completed_at: null, asked_again: true as const };
  const out = runs.map((r) => {
    const floor = asked.get(r.name);
    if (floor === undefined || pastRerun(repo, r, floor)) return r;
    // Without its run: that one finished, and the train would take the check for one the host left pending.
    const { run_id: _run, html_url: _url, ...rest } = r;
    return { ...rest, ...running };
  });
  for (const [name, id] of asked) if (!runs.some((r) => r.name === name)) out.push({ id, name, head_sha: sha, ...running });
  return out;
}

/** Whether an approval counts only when it is known to be another person's than who ordered the work. */
export const provesApproval = (repo: string): boolean => hostOf(repo).can.approval === "proven";

/**
 * Whether a PR whose base requires an approval waits for one, by the host's answer on its reviews: `undefined` none,
 * `unsupported` the host can't say. Where PRs open as fleetd's app the person who ordered the work could approve them,
 * so there only an approval known to be another person's lets one go on.
 */
export function holdsForApproval(repo: string, decision: string | undefined | "unsupported"): boolean {
  if (provesApproval(repo)) return decision !== "APPROVED";
  return decision === "unsupported" || decision === "REVIEW_REQUIRED" || decision === "CHANGES_REQUESTED";
}

/**
 * Why a PR waits while rules of its base can't be read or can't be met (`unread`, each in the host's words); undefined
 * where the host itself still refuses a merge they forbid.
 */
export function holdsForRules(repo: string, unread: readonly string[]): string | undefined {
  return provesApproval(repo) && unread.length > 0 ? unread[0] : undefined;
}

/**
 * The status of a refused merge that landed all the same, but not as checked: another head, base or parent. Never read
 * back as merged and never tried again: the repo's line stops, and the lead hears it.
 */
export const UNEXPECTED_LANDING = 412;

/** Whether the refusal `message` is of a PR stacked on another that has to merge first. */
export const parentFirst = (message: string): boolean => /^Merge parent #\d+ first\b/i.test(message);

/** Whether the refusal `message` is of a merge that waits for a check still to report there, in its client's words. */
export const awaitsHostChecks = (repo: string, message: string): boolean =>
  namesBase(repo) && /^(\w+ checks have not passed|Waiting for (?!independent review))/.test(message);

/** A refused merge, in the host's words. */
export const mergeRefused = (repo: string, status: number, message: string): string =>
  `${hostOf(repo).name} refused the merge (HTTP ${status}): ${message}`;

/** What is asked of a merge: the PR's checked head, and the base branch it goes into. */
export type AskedMerge = { sha: string; base?: string };
/** Where the PR stands, read after a merge the host didn't confirm. */
export type ReadAfter = { merged: boolean; merge_commit_sha?: string | null; head: { sha: string }; base: { ref: string } };

/**
 * What a merge that was refused, or got no clear answer, came to by its PR read afterwards (`readsMergeBack`): merged as
 * asked all the same; landed, but not as checked (`UNEXPECTED_LANDING`); or undefined, not known to have merged, so what
 * the host said stands and nothing is tried again before the PR is read anew.
 */
export function landedAs(repo: string, asked: AskedMerge, pull: ReadAfter): { kind: "merged"; sha: string } | { kind: "refused"; status: number; message: string } | undefined {
  if (!pull.merged) return undefined;
  const at = pull.merge_commit_sha?.toLowerCase();
  const head = pull.head.sha.toLowerCase();
  if (head === asked.sha.toLowerCase() && (asked.base === undefined || pull.base.ref === asked.base)) return at ? { kind: "merged", sha: at } : undefined;
  const message = `${hostOf(repo).name} unexpected landing: ${head.slice(0, 8)} merged into ${pull.base.ref}${at ? ` as ${at.slice(0, 8)}` : ""}, not the checked ${asked.sha.slice(0, 8)}${asked.base === undefined ? "" : ` into ${asked.base}`}`;
  return { kind: "refused", status: UNEXPECTED_LANDING, message };
}

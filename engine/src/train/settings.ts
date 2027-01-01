// A repo's own train settings (the hub's hub/train/repo_checks.ts): `.fleetd/train.json` on the base branch a PR
// merges into, read at most every 10 minutes per base (./files.ts). No file is empty settings, so the train waits for
// the checks the base requires, else every check; a file that can't be used or read is undefined, and every check
// counts. A previous read can still name checks to wait for.
//
// What the file changes, and what it can't: the checks the train waits for on a head (`fastChecks`) and the failing
// checks outside them that don't stop a merge (`afterMerge`), through the hub's own `Fast` and `gated`. A check the
// base requires stays in the set whatever the file says, the train's own status is never waited for, and the review
// gate never reads the file. A team's file is read for its own repos, as its own App, into its own rows.
import type { CheckRun, CommitStatus } from "fleetd/hub/train/checks";
import { type Checks, checks, Fast, gated, mustReport, requiredChecks, statusRuns } from "fleetd/hub/train/rules";
import { type BatchSkip, gatedName, provenRuns } from "fleetd/hub/train/next_rules";
import { parse, PATH, type TrainSettings } from "fleetd/hub/train/settings";
import { TRAIN_CONTEXT } from "fleetd/hub/train/text";
import type { Service } from "../area.ts";
import { type FileSpec, repoFile } from "./files.ts";
import type { RequiredChecks, TrainGithub } from "./host.ts";

const EMPTY: TrainSettings = { fastChecks: [], afterMerge: [] };

/** `.fleetd/train.json`, with the hub's lines (its repo_checks.ts). */
const TRAIN_JSON: FileSpec<TrainSettings> = {
  path: PATH,
  parse,
  async keep(tx, repo, base, value) {
    await tx`insert into train_base_configs (repo, base, settings) values (${repo}, ${base}, ${JSON.stringify(value ?? EMPTY)})
      on conflict (team_id, repo, base) do update set settings = excluded.settings`;
  },
  unusable: (repo, base, why) => `train: ${PATH} is not used on ${repo} ${base}; every check counts: ${why}`,
  unread: (repo, base, why) => `train: ${PATH} not read on ${repo} ${base}: ${why}`,
};

/**
 * The repo's settings at `base`: empty without a file, undefined while it can't be read or used. Throws
 * `GithubUnavailable` while GitHub doesn't answer: the step is tried again with the jobs' backoff, rather than judge a
 * head by every check while the file may add one that hasn't reported yet. `fresh` reads the file now.
 */
export async function settingsOf(github: TrainGithub, service: Service, team: string, repo: string, base: string, fresh = false): Promise<TrainSettings | undefined> {
  const read = await repoFile(github, service, team, repo, base, TRAIN_JSON, fresh);
  return read?.kind === "none" ? EMPTY : read?.kind === "used" ? read.value : undefined;
}

/**
 * The fast set of a head into `base` (the hub's `Train.fast`): the base's required checks and the repo's file;
 * `fast` undefined while either can't be read in full, and only a complete read can narrow the set.
 */
export async function fastOf(github: TrainGithub, service: Service, team: string, repo: string, base: string, fresh = false): Promise<{ fast: Fast | undefined; required: RequiredChecks; settings: TrainSettings | undefined }> {
  const required = fresh ? await github.required(service, team, repo, base, true) : await github.required(service, team, repo, base);
  const settings = await settingsOf(github, service, team, repo, base, fresh);
  if (settings) return { fast: required.complete ? new Fast(required.names, settings) : undefined, required, settings };
  // Old settings may add checks to wait for, never excuse a failing check or allow a merge without CI.
  const [saved] = await service.db.transaction(team, (tx) => tx<{ settings: string | null }[]>`
    select settings from train_base_configs where repo = ${repo.toLowerCase()} and base = ${base}`);
  return { fast: undefined, required: { ...required, complete: false }, settings: saved?.settings ? parse(saved.settings) : undefined };
}

/** A head's checks judged by its fast set (the hub's `ciWait`, one read of it). */
export type Judged = {
  read: Checks;
  /** The runs it was judged on: its check runs, else its commit statuses as runs. */
  own: CheckRun[];
  /** Every check run and commit status that reported on the head, whatever the base's rules say. */
  reported: CheckRun[];
  /** Of `own`, the unfinished ones it waits for: its fast set's, not every check on the head. */
  waiting: CheckRun[];
  /** The checks it waits for that haven't reported on the head (including required rules without a check name). */
  unreported: string[];
  /** Named checks waited for that haven't reported green on the head, excluding synthetic rule descriptions. */
  absent: string[];
  /** Of those, the ones the repo's file added that haven't run while every check on the head finished. */
  neverRan: string[];
  /**
   * Checks the base requires that the head's own tree no longer defines (of `gone`), once every other check on the
   * head finished: they can't run there, and GitHub won't merge without them (the hub's `removed`).
   */
  removed: string[];
};

/**
 * One read of a head's checks as the hub judges it: the runs of its fast set (a failed one outside it too, unless the
 * file leaves it for after the merge), and once those are green every check of the set reported and passed. Every
 * check counts while the set can't be read. `skips`, the checks the repo's workflows skip on the train's batch PR, are
 * decided on a PR's own head (the hub's `watchCi` for a PR alone, and `ownCiRed`): waited for, failed or not, and a
 * skip of one proves nothing while a job it needs didn't pass (`provenRuns`). `settings`, the repo's file, names
 * checks to wait for while the base's required ones can't be read; then any commit status on the head may be a
 * required one too, and no check the head's tree dropped (`gone`) is let go.
 */
export function judge(runs: CheckRun[], statuses: CommitStatus[], fast: Fast | undefined, required: RequiredChecks, settings: TrainSettings | undefined, gone: string[] = [], skips: BatchSkip[] = [], direct = false): Judged {
  const checkRuns = provenRuns(direct ? runs : runs.filter((r) => r.name !== TRAIN_CONTEXT), skips);
  const reported = [...checkRuns, ...statusRuns(statuses, new Fast([], EMPTY))];
  // A head no check run reports on is judged by its commit statuses (CI another provider reports).
  const own = checkRuns.length > 0 && required.complete ? checkRuns : [...checkRuns, ...statusRuns(statuses, fast ?? new Fast([], EMPTY))];
  const judged = gated(own, fast);
  for (const r of own) if (skips.some((b) => gatedName(b.name, r.name)) && !judged.some((j) => j.name === r.name)) judged.push(r);
  let read = checks(judged);
  // Runs on the head, none of them the set's or failed: green so far, as the hub reads it.
  if (read.kind === "none" && own.length > 0) read = { kind: "green" };
  const missing = (names: string[]) => names.filter((n) => n !== TRAIN_CONTEXT && !checkRuns.some((r) => r.name === n) && !statuses.some((s) => s.context === n && s.state === "success"));
  let unreported: string[] = [];
  let absent: string[] = [];
  let neverRan: string[] = [];
  let removed: string[] = [];
  if (read.kind === "green") {
    let waits = mustReport(fast, required.names, settings);
    for (const { name } of skips) {
      waits ??= [];
      if (!waits.includes(name) && !checkRuns.some((r) => gatedName(name, r.name))) waits.push(name);
    }
    // What the head's tree no longer defines isn't waited for, unless the base requires it (./tree.ts): a check the
    // batch skips too (the hub's `watchCi` adds those first, and drops the gone after).
    waits = waits?.filter((n) => !required.complete || required.names.includes(n) || !gone.includes(n));
    if (waits) {
      read = requiredChecks(checkRuns, statuses, waits);
      if (read.kind === "pending") {
        unreported = missing(waits);
        absent = unreported;
        const finished = checkRuns.length > 0 && checkRuns.every((r) => r.status === "completed");
        if (finished) neverRan = unreported.filter((n) => !required.names.includes(n) && !statuses.some((s) => s.context === n));
        if (finished) removed = gone.filter((n) => required.names.includes(n) && unreported.includes(n));
      }
    }
  } else if (read.kind === "none" || read.kind === "pending") {
    absent = missing(required.names);
  }
  return { read, own, reported, waiting: judged.filter((r) => r.status !== "completed"), unreported, absent, neverRan, removed };
}

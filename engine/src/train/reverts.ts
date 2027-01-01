// A PR that would undo work already on its base (the hub's hub/train/reverts.ts and service.ts `undoesBase`). A
// writer that moves its commit onto a freshly fetched main while its files are still an older tree's commits those
// older files. Two exact steps find that, so ordinary edits, renames and new files never match:
// - a file the PR changes is put back when its blob in the PR equals the file's blob after one of its last `DEPTH`
//   earlier changes on the base, from no later than the PR's merge base, while the base's current blob differs;
// - such a commit counts only when the PR puts back at least half the files it changed.
// Such a PR goes back to its writer before review, unless its title or body says it reverts named commits or PRs.
// The review gate (./reviews.ts) asks `undoesBase` when it admits a head.
//
// The hub reads GitHub with `gh api`; here the same reads go through the team's App (./github.ts `revertsGithub`),
// with no transaction open. The rules and
// the words are the hub's own.
import { isOwn } from "fleetd/shared/git_host";
import { get as ownChange } from "./own.ts";
import type { Change } from "fleetd/contracts";
import type { ChangedFile, Comparison } from "fleetd/hub/train/host_types";
import { deliberate, details, restores, type Version } from "fleetd/hub/train/reverts";
import { failure, type Service } from "../area.ts";
import { anyReverts } from "./any_host.ts";
import { warnHourly } from "./warn.ts";

/** What the check asks of GitHub, as the team's App. */
export type RevertsGithub = {
  /** The PR's base, title and body. */
  pull(service: Service, team: string, repo: string, number: number): Promise<{ base: { ref: string }; title: string; body: string }>;
  /** `base...head`: the files the PR changes, and where from. */
  compare(service: Service, team: string, repo: string, base: string, head: string): Promise<Comparison>;
  /** Each of `paths`' newest change on commit `at` and the `DEPTH` before it, newest first (GraphQL `history`). */
  history(service: Service, team: string, repo: string, at: string, paths: string[]): Promise<Version[][]>;
  /** The files commit `sha` changed. */
  commitFiles(service: Service, team: string, repo: string, sha: string): Promise<ChangedFile[]>;
};

/**
 * Whether the Change's head puts files back to older versions of its base's: a short why (the hub's words, for the
 * Change's note and the author's message, "it <why>") and the details. Undefined when it doesn't, when the PR says it
 * reverts them, or when GitHub can't say: the check is skipped then, as the hub skips it, with a warning at most hourly.
 */
export async function undoesBase(service: Service, team: string, change: Pick<Change, "changeId" | "repo" | "prNumber" | "headSha">, github: RevertsGithub = anyReverts()): Promise<[string, string] | undefined> {
  try {
    const pull = isOwn(change.prNumber)
      ? await service.db.transaction(team, async (tx) => {
          const row = await ownChange(tx, change.repo, change.prNumber);
          if (!row) throw new Error("Missing change record");
          return { title: row.title, body: row.body, base: { ref: row.base } };
        })
      : await github.pull(service, team, change.repo, change.prNumber);
    if (deliberate(`${pull.title}\n${pull.body}`)) return undefined;
    const host = {
      compare: (repo: string, base: string, head: string) => github.compare(service, team, repo, base, head),
      history: (repo: string, at: string, paths: string[]) => github.history(service, team, repo, at, paths),
      commitFiles: (repo: string, sha: string) => github.commitFiles(service, team, repo, sha),
    };
    const found = await restores(host, change.repo, pull.base.ref, change.headSha);
    if (found.length === 0) return undefined;
    const commits = new Set(found.flatMap((r) => r.undone.map((v) => v.commit)));
    const base = pull.base.ref;
    const why = `would undo ${commits.size} ${commits.size === 1 ? "commit" : "commits"} of ${base}: rebuild it on origin/${base}`;
    return [why, details(found, base)];
  } catch (error) {
    warnHourly(service, `${team} train: undone work not checked for ${change.changeId}`, failure(error), `train: undone work not checked for ${change.changeId}: ${failure(error)}`);
    return undefined;
  }
}

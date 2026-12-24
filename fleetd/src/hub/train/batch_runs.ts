// The CI runs of a batch the train gave up: cancelled, so the next batch gets the CI machines at once. Each batch PR the
// train opens is a `train_waits` row of kind `batch_runs`, gone once the batch merged or its runs are stopped. The train
// looks at the rows (`stopRuns`) wherever it gives a batch up, before its PRs go into CI again, and once every pass, so
// a restart or GitHub not answering leaves none behind. Only runs on the batch's own head and branch are touched, and
// nothing here fails a pass: what GitHub refuses is logged and left.
//
// GitHub alone: no other host tests PRs together (host_rules.ts `noBatches`), so none has a batch to stop.
import { GhError, type Pull, type ShaRun } from "./host_types.ts";
import { hostApi, supported } from "./host_api.ts";
import type { Train } from "./service.ts";

const RUNS_WAIT = "batch_runs";
/** GitHub may list a new head's runs a moment after its PR opens: a batch given up sooner is looked at again until then. */
const LISTED_MS = 60_000;
/** How long the train tries again while GitHub doesn't answer; the runs then end by themselves. */
const TRY_MS = 10 * 60_000;
const TRYING = "trying";

type Batch = { pr: number; sha: string };

/** The train opened batch PR `pr` at `sha`. */
export function batchMade(t: Train, repo: string, pr: number, sha: string): void {
  const head = `${pr}@${sha}`;
  t.records.startRepoWait(`batch:${repo.toLowerCase()}:${head}`, repo, RUNS_WAIT, head, t.nowMs());
}

/**
 * The runs of the batch `pull` still to stop: unfinished, on its branch, and started before it closed. One started by
 * the closing itself (`on: pull_request: types: [closed]`) takes down what the batch's CI put up.
 */
const leftover = (runs: ShaRun[], pull: Pull) =>
  runs.filter((r) => r.status !== "completed" && r.head_branch === pull.head.ref && !(pull.closed_at && r.created_at && Date.parse(r.created_at) >= Date.parse(pull.closed_at)));

/** Cancels the queued and running CI runs of each batch of `repo` the train made, but the `live` ones and any that merged. */
export async function stopRuns(t: Train, repo: string, live: Batch[] = []): Promise<void> {
  for (const row of t.records.repoWaits(repo, RUNS_WAIT)) {
    const [n, sha = ""] = row.head.split("@");
    const pr = Number(n);
    if (live.some((b) => b.pr === pr)) continue;
    const now = t.nowMs();
    const since = now - row.sinceMs;
    const trying = row.state === TRYING;
    // Two batches on one commit have its runs in common: they are the live one's.
    if (!live.some((b) => b.sha === sha)) {
      try {
        const pull = await hostApi(t, repo).pull(repo, pr);
        // One that merged keeps its results.
        if (!pull.merged) {
          const runs = leftover(await hostApi(t, repo).shaRuns(repo, sha), pull);
          await Promise.all(runs.map(async (r) => supported(await hostApi(t, repo).cancelRun(repo, r.id), "cancel a workflow run")));
          if (runs.length > 0) console.info(`train: batch #${pr} of ${repo} given up, its CI runs cancelled: ${runs.map((r) => r.id).join(", ")}`);
          if (!trying && since < LISTED_MS) continue;
        }
      } catch (error) {
        const message = (error as Error).message;
        t.warnHourly([`train: CI runs of a batch of ${repo} not cancelled`], message, `train: the CI runs of batch #${pr} of ${repo} not cancelled: ${message}`);
        if (error instanceof GhError && error.kind === "unavailable" && (!trying || since < TRY_MS)) {
          if (!trying) {
            t.records.setWait(row.id, RUNS_WAIT, row.head, TRYING);
            t.records.restartWait(row.id, RUNS_WAIT, row.head, now);
          }
          continue;
        }
      }
    }
    t.records.endWait(row.id, RUNS_WAIT);
  }
}

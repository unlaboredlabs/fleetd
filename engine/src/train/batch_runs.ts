// The CI runs of a batch the train gave up: cancelled, so the next batch gets the CI machines at once. Each batch PR the
// train opens is a `train_waits` row of kind `batch_runs`, written before its members are in CI and gone once the batch
// merged or its runs are stopped. Every step ends by looking at the rows (`stopRuns`), so it doesn't matter which of the
// many ways a batch ends in it went, or whether the step that gave it up stopped half way. Only runs on the batch's own
// head and branch are touched, and nothing here fails a step or holds it up: what GitHub refuses is logged and left.
//
// GitHub alone: no other host tests PRs together (fleetd/hub/train/host_rules `noBatches`), so none has a batch to stop.
import { batchHeads } from "fleetd/hub/train/text";
import { BATCH_BRANCH } from "./batch_text.ts";
import type { Service, Tx } from "../area.ts";
import { supported } from "../github/unsupported.ts";
import { GithubUnavailable, type HeadRun, type Pull, type TrainGithub } from "./host.ts";
import { LeaseLost } from "./lease.ts";
import * as records from "./records.ts";
import { warnHourly } from "./warn.ts";

const RUNS_WAIT = "batch_runs";
/** The `train_waits` kind naming a lead batch (`<pr>@<head>`) that ran out of time while a follower still runs (`merge.ts`). */
export const LEAD_RAN_OUT_WAIT = "lead_ran_out";
/** GitHub may list a new head's runs a moment after its PR opens: a batch given up sooner is looked at again until then. */
const LISTED_MS = 60_000;
/** How long the train tries again while GitHub doesn't answer; the runs then end by themselves. */
const TRY_MS = 10 * 60_000;

type Write = <T>(work: (at: { readonly tx: Tx }) => Promise<T>) => Promise<T>;
const rowKey = (repo: string, key: string) => `batch:${repo.toLowerCase()}:${key}`;
const shaOf = (key: string) => key.split("@")[1] ?? "";

/** The train keeps the number while a batch is running. The marker also
 * identifies it just after creation and after the train has deleted its rows. */
export async function activeBatch(tx: Tx, repo: string, number: number): Promise<boolean> {
  return (await tx`select 1 from train_waits where repo = ${repo.toLowerCase()} and kind = ${RUNS_WAIT}
    and head like ${`${number}@%`} limit 1`).length > 0;
}

export const markedBatch = (branch?: string, body?: string | null) =>
  !!branch?.endsWith(BATCH_BRANCH) && batchHeads(body ?? "").length > 0;

/** The train opened the batch PR `key` (`<pr>@<head>`). */
export async function batchMade(tx: Tx, repo: string, key: string, nowMs: number): Promise<void> {
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${rowKey(repo, key)}, ${RUNS_WAIT}, ${repo.toLowerCase()}, ${key}, ${nowMs}, 'waiting') on conflict do nothing`;
}

/**
 * The runs of the closed batch `pull` still to stop: unfinished, on its branch, and started before it closed. One
 * started by the closing itself (`on: pull_request: types: [closed]`) takes down what the batch's CI put up.
 */
const leftover = (runs: HeadRun[], pull: Pull) =>
  runs.filter((r) => r.status !== "completed" && r.head_branch === pull.head.ref && !(pull.closed_at && r.created_at && Date.parse(r.created_at) >= Date.parse(pull.closed_at)));

/** Cancels the queued and running CI runs of each batch of `repo` the train made and gave up; the step's own lease is held. */
export async function stopRuns(github: TrainGithub, service: Service, team: string, write: Write, repo: string): Promise<void> {
  const ended = await write(async ({ tx }) => {
    const rows = await tx<{ change_id: string; head: string; since_ms: string; state: string }[]>`select change_id, head, since_ms, state from train_waits where kind = ${RUNS_WAIT} and repo = ${repo.toLowerCase()}`;
    if (rows.length === 0) return [];
    // A batch is live while a Change in CI or merging names it, unless it already ran out of time for a follower.
    const inFlight = new Set((await records.inTrain(tx, repo, ["ci", "merging"])).map((c) => c.changeId));
    const named = await tx<{ change_id: string; head: string }[]>`select change_id, head from train_waits where kind = 'batch' and lower(repo) = ${repo.toLowerCase()} and state = 'waiting'`;
    const ranOut = new Set((await tx<{ head: string }[]>`select head from train_waits where kind = ${LEAD_RAN_OUT_WAIT} and lower(repo) = ${repo.toLowerCase()}`).map((r) => r.head));
    const live = named.filter((n) => inFlight.has(n.change_id) && !ranOut.has(n.head)).map((n) => n.head);
    const over = rows.filter((r) => !live.includes(r.head));
    // Two batches on one commit have its runs in common: they are the live one's.
    const shared = over.filter((r) => live.some((key) => shaOf(key) === shaOf(r.head)));
    for (const r of shared) await tx`delete from train_waits where change_id = ${r.change_id} and kind = ${RUNS_WAIT}`;
    return over.filter((r) => !shared.includes(r));
  });
  for (const row of ended) {
    const sha = shaOf(row.head);
    const now = service.clock.now();
    const since = now - Number(row.since_ms);
    const trying = row.state === "trying";
    try {
      const pull = await github.pull(service, team, repo, Number(row.head.split("@")[0]));
      // One that merged keeps its results.
      if (!pull.merged) {
        const runs = leftover(await github.headRuns(service, team, repo, sha), pull);
        await Promise.all(runs.map(async (r) => supported(await github.cancelRun(service, team, repo, r.id), "cancel a workflow run")));
        if (runs.length > 0) console.info(`train: batch #${pull.number} of ${repo} given up, its CI runs cancelled: ${runs.map((r) => r.id).join(", ")}`);
        if (!trying && since < LISTED_MS) continue;
      }
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      warnHourly(service, `runs of a batch of ${repo}`, "not cancelled", `train: the CI runs of ${repo}'s batch ${row.head} not cancelled: ${(error as Error).message}`);
      if (error instanceof GithubUnavailable && (!trying || since < TRY_MS)) {
        if (!trying) await write(({ tx }) => tx`update train_waits set state = 'trying', since_ms = ${now} where change_id = ${row.change_id} and kind = ${RUNS_WAIT}`);
        continue;
      }
    }
    await write(({ tx }) => tx`delete from train_waits where change_id = ${row.change_id} and kind = ${RUNS_WAIT}`);
  }
}

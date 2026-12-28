// A merge on a host that leaves the base to the train (fleetd/hub/train/host_rules `readsMergeBack`), from the moment it
// is asked for until what landed is known (the hub's train/landing.ts, which the package doesn't export). What was asked
// is a `train_waits` row written before the request goes out, so any instance, after a restart too, settles it by what
// landed and never asks twice. One that landed not as checked (another head, base or parent, `UNEXPECTED_LANDING`) is
// never counted as merged and never tried again: its repo's line stops until its lead has looked and enqueued that PR
// again, or it leaves the train. GitHub's merges have no such rows.
import type { Change, ChangeState } from "fleetd/contracts";
import { prNote } from "fleetd/hub/train/events";
import { readsMergeBack } from "fleetd/hub/train/host_rules";
import type { CheckedBase } from "fleetd/hub/train/host_types";
import { LINE_STOPPED } from "fleetd/hub/train/notes";
import { errorText, WAIT_LANDING, WAIT_MERGE } from "fleetd/hub/train/states";
import type { Service, Tx } from "../area.ts";
import { update } from "./changes.ts";
import type { TrainGithub } from "./host.ts";
import * as records from "./records.ts";
import { wake } from "./wake.ts";
import { warnHourly } from "./warn.ts";

/** Where a Change stands once its PR may have merged with no answer the train could use. */
export const AFTER: ChangeState[] = ["queued", "reviewing", "ready", "needs_rebase", "ci_failed"];
/** How long after a merge got no clear answer its PR must still read open for the merge not to have gone through. */
export const MERGE_SETTLE_MS = 60_000;

/** `open`: its PR was read as open long enough after (`stillOpen`), so the line goes on. */
type Asked = CheckedBase & { open: boolean };
type Wait = { sinceMs: number; asked: Asked };

/** The merge asked for the Change with no clear answer; none once its PR was seen open at another head since. */
async function asked(tx: Tx, change: Change): Promise<Wait | undefined> {
  const [row] = await tx<{ since_ms: string; state: string }[]>`
    select since_ms, state from train_waits where change_id = ${change.changeId} and kind = ${WAIT_MERGE} and head = ${change.headSha}`;
  return row && { sinceMs: Number(row.since_ms), asked: JSON.parse(row.state) as Asked };
}

const keep = (tx: Tx, change: Change, asked: Asked) => tx`update train_waits set state = ${JSON.stringify(asked)}
  where change_id = ${change.changeId} and kind = ${WAIT_MERGE} and head = ${change.headSha}`;

/** Whether the Change landed not as checked, and its lead hasn't enqueued it again. */
export const strayed = async (tx: Tx, changeId: string): Promise<boolean> =>
  (await tx`select 1 from train_waits where change_id = ${changeId} and kind = ${WAIT_LANDING}`).length > 0;

/** Its lead has looked and enqueued it again: its repo's line goes on. */
export const looked = async (tx: Tx, changeId: string): Promise<boolean> =>
  (await tx`delete from train_waits where change_id = ${changeId} and kind = ${WAIT_LANDING} returning 1`).length > 0;

/**
 * Why nothing of `repo` merges now, as each Change in its line says it; undefined while its line goes on. `merging`: as
 * the one Change whose turn it is to merge asks it, so another's merge has ended, its answer known or not.
 */
export async function lineStopped(tx: Tx, repo: string, merging = false): Promise<string | undefined> {
  if (!readsMergeBack(repo)) return undefined;
  for (const c of await records.inTrain(tx, repo, ["ci_failed"])) {
    if (await strayed(tx, c.changeId)) return `${LINE_STOPPED}${c.changeId} (#${c.prNumber}) landed, but not as checked, and its lead has to look at it first`;
  }
  const [unread] = await unsettled(tx, repo, merging ? ["merging", ...AFTER] : AFTER);
  return unread && `${LINE_STOPPED}${unread.changeId} (#${unread.prNumber}) may have merged, and the train couldn't read yet whether as checked`;
}

/** The repo's Changes in `states` the line waits for, to know if the merge asked for each went through. */
export async function unsettled(tx: Tx, repo: string, states: ChangeState[] = AFTER): Promise<Change[]> {
  const out: Change[] = [];
  for (const c of await records.inTrain(tx, repo, states)) if ((await asked(tx, c))?.asked.open === false) out.push(c);
  return out;
}

/**
 * The merge of the Change is asked for now, on the base it was checked on. Kept until the host's answer is known, after
 * a restart too, so a PR found merged later still counts only by what landed (`proven`).
 */
export async function asking(tx: Tx, change: Change, base: CheckedBase, nowMs: number): Promise<void> {
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
    values (${change.changeId}, ${WAIT_MERGE}, ${change.repo}, ${change.headSha}, ${nowMs}, ${JSON.stringify({ ref: base.ref, sha: base.sha, open: false } satisfies Asked)})
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state`;
}

/** The host has answered it: the merge landed, or didn't. */
export const answered = async (tx: Tx, change: Change): Promise<void> =>
  void (await tx`delete from train_waits where change_id = ${change.changeId} and kind = ${WAIT_MERGE}`);

/**
 * The Change's PR was read at `readAt` and isn't merged. Past `MERGE_SETTLE_MS` the merge asked for didn't go through,
 * and the line goes on (true); what was asked is kept, so one that lands later still counts only by what landed.
 */
export async function stillOpen(tx: Tx, change: Change, readAt: number): Promise<boolean> {
  const was = await asked(tx, change);
  if (!was || was.asked.open) return true;
  if (readAt - was.sinceMs < MERGE_SETTLE_MS) return false;
  await keep(tx, change, { ...was.asked, open: true });
  return true;
}

/**
 * What the Change's merged PR is. `none`: the train had asked for no merge at this head, so someone else merged it.
 * `landed`: the train's own merge, as checked. `stray`: it landed, but not as checked, as `message` says. `unread`: it
 * can't be told yet, or it strayed and its lead hasn't looked: it counts as nothing, and nothing else of its repo merges.
 */
export type Proven = { kind: "none" } | { kind: "unread" } | { kind: "landed"; sha: string } | { kind: "stray"; message: string };

/** Asks the Change's host what landed, with no transaction open. GitHub, whose merges are its own to guard, is asked nothing. */
export async function proven(github: TrainGithub, service: Service, team: string, change: Change): Promise<Proven> {
  const { changeId, repo, prNumber, headSha } = change;
  if (!readsMergeBack(repo)) return { kind: "none" };
  const [was, stray] = await service.db.transaction(team, async (tx) => [await asked(tx, change), await strayed(tx, changeId)] as const);
  if (stray) return { kind: "unread" };
  if (!was) return { kind: "none" };
  let landing;
  let why = "it names no landing";
  try {
    landing = await github.landed?.(service, team, repo, prNumber, headSha, { ref: was.asked.ref, sha: was.asked.sha });
  } catch (error) {
    why = (error as Error).message;
  }
  if (!landing) {
    await service.db.transaction(team, (tx) => keep(tx, change, { ...was.asked, open: false }));
    warnHourly(service, `${team} landing of ${changeId}`, why, `train: whether ${changeId} landed as checked not read: ${why}`);
    return { kind: "unread" };
  }
  return landing.kind === "merged" ? { kind: "landed", sha: landing.sha } : { kind: "stray", message: landing.message };
}

/** The Change landed not as checked, as `message` says it: its repo's line stops, and its lead hears, once. */
export async function stray(at: { tx: Tx; service: Service }, change: Change, message: string): Promise<void> {
  const { tx, service } = at;
  console.warn(`train: ${change.changeId}: ${message}`);
  const first = await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
    values (${change.changeId}, ${WAIT_LANDING}, ${change.repo}, ${change.headSha}, ${service.clock.now()}, 'told') on conflict (team_id, change_id, kind) do nothing returning 1`;
  await answered(tx, change);
  await update(tx, service.clock, change.changeId, ["merging", ...AFTER], (c) => ({ ...c, state: "ci_failed", lastError: errorText(message) }));
  if (first.length === 0) return;
  const text =
    `${message}. The train doesn't count it as merged, and merges nothing else of ${change.repo} until you have looked at what landed: ` +
    "check its commit on the base, and have it reverted if it shouldn't stand. Then call `change_enqueue` for this PR, and the line goes on. Tell the human, this once";
  await wake(tx, service.clock, change.projectRef, prNote(change.changeId, change.prUrl, text), change);
}

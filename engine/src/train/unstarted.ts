// A PR held for a fix whose agent isn't at work: queued, or waiting in line for its computer. It has the message and
// gets it once it starts, so nothing looks wrong, and nobody works on the PR meanwhile. Its
// lead hears so once, when it has lasted UNSTARTED_MS, with what it can do.
import type { Change, Task } from "fleetd/contracts";
import { prNote } from "fleetd/hub/train/events";
import { oneLine } from "fleetd/shared/text";
import { numberOf, type Tx } from "../area.ts";
import { startingOf } from "../tasks/calls/list.ts";
import type { Pull } from "./host.ts";
import { currentWriter } from "./records.ts";

/** How long the agent that should fix a PR may take to start before its lead hears. */
export const UNSTARTED_MS = 5 * 60_000;
/** The kind of the row that counts it: the agent in `head`, `waiting` then `told` in `state`. */
export const UNSTARTED = "writer_unstarted";

const NEEDS: Partial<Record<Change["state"], string>> = { reviewing: "its review found must-fixes", needs_rebase: "it needs a rebase", ci_failed: "its CI or merge failed" };

/** One look at a PR held for a fix (`blocked`): what its lead hears now, if anything. */
export async function unstarted(tx: Tx, change: Change, now: number, pull: Pull | undefined, blocked: boolean): Promise<string | undefined> {
  // Not read this time: the next look says.
  if (blocked && !pull) return;
  const held = pull?.draft || pull?.labels?.some((label) => label.name.toLowerCase() === "hold");
  const id = blocked && !held ? await currentWriter(tx, change) : undefined;
  const [row] = id === undefined ? [] : await tx<{ data: Task }[]>`select data from tasks where n = ${numberOf("T", id) ?? null}`;
  const task = row?.data;
  const why = task?.state === "queued" ? `It is queued: ${task.queuedReason ?? "it waits for a slot"}.` : task && (await startingOf(tx, [task], now)).get(task.taskId);
  if (!task || !why) {
    await tx`delete from train_waits where change_id = ${change.changeId} and kind = ${UNSTARTED}`;
    return;
  }
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${change.changeId}, ${UNSTARTED}, ${change.repo}, ${task.taskId}, ${now}, 'waiting')
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state where train_waits.head <> excluded.head`;
  const [due] = await tx<{ since: string }[]>`update train_waits set state = 'told' where change_id = ${change.changeId} and kind = ${UNSTARTED} and state = 'waiting' and since_ms <= ${now - UNSTARTED_MS} returning since_ms as since`;
  if (!due) return;
  const mins = Math.round((now - Number(due.since)) / 60_000);
  // The reason last: a note is cut at 600 characters.
  return prNote(change.changeId, change.prUrl, `nobody works on it: ${NEEDS[change.state] ?? "it needs a fix"}, and ${task.taskId} "${oneLine(task.title, 60)}", which has the message, hasn't started in ${mins} min. ` +
    `It goes on by itself once it starts. To go on sooner, start another agent with \`spawn_agent\` and this PR as \`pr\`: what the train says about the PR goes to that one from then on. ${why}`);
}

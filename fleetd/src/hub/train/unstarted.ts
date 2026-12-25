// A PR back for a fix whose agent isn't at work: queued, or waiting for its computer to start it. It has the message and
// gets it once it starts, so nothing looks wrong, and nobody works on the PR meanwhile. Its lead hears so once, when it
// has lasted UNSTARTED_MS, with what it can do.
import type { Change } from "../../shared/contracts.ts";
import { oneLine, prNote } from "./events.ts";
import { held, type Pull } from "./github.ts";
import type { Train } from "./service.ts";

/** How long the agent that should fix a PR may take to start before its lead hears. */
export const UNSTARTED_MS = 5 * 60_000;
/** The kind of the wait that counts it: the agent in `head`, `waiting` then `told` in `state`. */
export const WRITER_UNSTARTED = "writer_unstarted";

const NEEDS: Partial<Record<Change["state"], string>> = { reviewing: "its review found must-fixes", needs_rebase: "it needs a rebase", ci_failed: "its CI or merge failed" };

/** One look at a PR, `blocked` when it is held for a fix. */
export async function observeUnstarted(train: Train, changeId: string, pull: Pull, blocked: boolean): Promise<void> {
  const { records } = train;
  const stored = blocked && !pull.draft && !held(pull) ? records.get(changeId) : undefined;
  const change = stored && train.withWriter(stored);
  const start = change?.taskId ? train.host.notStarted?.(change.taskId) : undefined;
  if (!change?.taskId || !start) return records.endWait(changeId, WRITER_UNSTARTED);
  const now = train.nowMs();
  records.startWait(change, WRITER_UNSTARTED, change.taskId, now, "waiting");
  const wait = records.wait(changeId, WRITER_UNSTARTED);
  if (wait?.state !== "waiting" || now - wait.sinceMs < UNSTARTED_MS) return;
  records.setWait(changeId, WRITER_UNSTARTED, change.taskId, "told");
  // The reason last: a note is cut at 600 characters.
  const text = `nobody works on it: ${NEEDS[change.state] ?? "it needs a fix"}, and ${change.taskId} "${oneLine(start.title, 60)}", which has the message, hasn't started in ` +
    `${Math.round((now - wait.sinceMs) / 60_000)} min. It goes on by itself once it starts. To go on sooner, start another agent with \`spawn_agent\` and this PR as \`pr\`: ` +
    `what the train says about the PR goes to that one from then on. ${start.why}`;
  await train.wakeLead(change.projectRef, prNote(changeId, change.prUrl, text), change.workstreamId);
}

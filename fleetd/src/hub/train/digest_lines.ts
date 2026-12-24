// The lead digest's "Merge train" lines from plain data, with no train behind them (digest.ts reads the train's
// records for them): each train's head and queue, what merged since the lead's last wake, and what is parked with its
// author.
import type { Change, TrainState } from "../../shared/contracts.ts";
import { parseMs } from "../store/time.ts";
import { WAITING_FOR_RUNNERS } from "./next_rules.ts";
import { approvalNote, NEEDS_YOU_PREFIX, ROUND_LIMIT_PREFIX, BACK_IDLE_MS, BLOCKED_PREFIX, HELD, LEFT_OUT, PASSED_WAITING, peopleNote, timedOut, WHO_MERGES_SETTING } from "./notes.ts";
import { DRAFT, isDraft } from "./states.ts";

export type TrainFacts = {
  trains: TrainState[];
  changes: Change[];
  /** Now, for how long a parked Change has gone with no push; absent, no such line. */
  nowMs?: number;
  /** When each parked Change went back to its author, by its id (back.ts); else its last update. */
  backSince?: Record<string, number>;
  /** Its writer task's state in words ("is running", "ended, waiting on nothing"). */
  writer?: (taskId: string) => string | undefined;
  /** People merge the bot's PRs (its Who merges), so the train merges one only by its risk rules. */
  peopleMerge?: boolean;
};

/** The section's first line on a bot whose people merge its PRs. */
export const PEOPLE_MERGE_LINE =
  `- People merge this bot's PRs (${WHO_MERGES_SETTING}: name it when the human asks why one waits): the train reviews each and keeps it up to date, and merges one itself only when every file matches the bot's merges-itself rules. Once one is the human's to merge, fleetd tells them in the chat, with a button that merges it: don't repeat it, and never say such a PR is queued to merge.`;


const PARKED = ["needs_rebase", "ci_failed"];

function oneLine(text: string, max: number): string {
  const flat = text.split(/\s+/).filter(Boolean).join(" ");
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}

const shortSha = (sha: string | undefined) => (sha !== undefined ? ` as ${sha.slice(0, 12)}` : "");
const pr = (c: Change) => `${c.repo}#${c.prNumber}`;
const by = (c: Change) => (c.taskId !== undefined ? `, by ${c.taskId}` : "");

/** `Date.parse(updatedAt) > since`; an unreadable time compares false. */
function updatedAfter(c: Change, sinceMs: number | undefined): boolean {
  if (sinceMs === undefined) return true;
  const at = parseMs(c.updatedAt);
  return at !== undefined && at > sinceMs;
}

function stateOf(changes: Change[], train: TrainState): string {
  const byId = new Map(changes.map((c) => [c.changeId, c]));
  const queue = train.queue.map((id) => {
    const c = byId.get(id);
    if (!c) return id;
    if (isDraft(c)) return `${id} ${DRAFT}`;
    // A ready PR that waits on a person says so.
    if (c.state === "ready" && c.lastError === approvalNote(c.repo)) return `${id} waiting for a person's approval`;
    if (c.state === "ready" && c.lastError === peopleNote(c.repo)) return `${id} reviewed, for a person to merge`;
    if (c.state === "ready" && c.lastError === HELD) return `${id} held by its \`hold\` label`;
    // A ready PR the batch left out says why.
    if (c.state === "ready" && c.lastError?.startsWith(LEFT_OUT)) return `${id} ready (${oneLine(c.lastError, 100)})`;
    return `${id} ${c.state}`;
  });
  const parts: string[] = [];
  if (train.head !== undefined) {
    const c = byId.get(train.head);
    let state = "";
    if (c) {
      const waiting = c.state === "ci" && c.lastError?.startsWith(WAITING_FOR_RUNNERS) ? `: ${c.lastError}` : "";
      // A batch that passed and holds for the one behind it isn't in CI any more.
      state = c.state === "ci" && c.lastError?.startsWith(PASSED_WAITING) ? ` (${c.lastError})` : ` (${c.state})${waiting}`;
    }
    parts.push(`now ${train.head}${state}`);
  }
  parts.push(queue.length === 0 ? "queue empty" : `queue ${queue.slice(0, 8).join(", ")}${queue.length > 8 ? ` +${queue.length - 8}` : ""}`);
  return parts.join("; ");
}

/** A sent-back Change with no push for `BACK_IDLE_MS`: for how long, and its writer's state. */
function idle(facts: TrainFacts, c: Change): string {
  if (facts.nowMs === undefined) return "";
  const since = facts.backSince?.[c.changeId] ?? parseMs(c.updatedAt);
  if (since === undefined || facts.nowMs - since < BACK_IDLE_MS) return "";
  const writer = c.taskId === undefined ? "it has no writer task" : `its writer ${c.taskId} ${facts.writer?.(c.taskId) ?? "is unknown"}`;
  return `. No push for ${Math.round((facts.nowMs - since) / 60_000)} min; ${writer}`;
}

/** The lead digest's "Merge train" lines. `since` is the lead's last wake. */
export function leadTrainLines(facts: TrainFacts, since?: string): string[] {
  // Date.parse of an unreadable `since` is NaN: nothing is "after" it.
  const sinceMs = since === undefined ? undefined : (parseMs(since) ?? Number.MAX_SAFE_INTEGER);
  const lines = facts.trains.map((t) => `- ${t.repo}: ${stateOf(facts.changes, t)}`);
  const when = since !== undefined ? " since your last wake" : "";
  for (const c of facts.changes.filter((c) => c.state === "merged" && updatedAfter(c, sinceMs))) {
    lines.push(`- ${c.changeId} merged${when}: ${pr(c)}${shortSha(c.mergedSha)}${c.taskId !== undefined ? ` (by ${c.taskId})` : ""}`);
  }
  for (const c of facts.changes.filter((c) => PARKED.includes(c.state))) {
    const then = timedOut(c)
      ? "No push needed; the train puts it back in the queue once its checks finish green"
      : "Back with its author; the train retries its next push";
    lines.push(`- ${c.changeId} ${c.state}: ${pr(c)}${by(c)}; ${oneLine(c.lastError ?? "", 160)}. ${then}${timedOut(c) ? "" : idle(facts, c)}`);
  }
  // These holds are out of the queue. Surface them even when the wake was interrupted by a restart.
  for (const c of facts.changes.filter(c => c.state === "reviewing")) {
    if (c.lastError?.startsWith(NEEDS_YOU_PREFIX)) lines.push(`- ${pr(c)}: use review_read and answer review_plan. ${oneLine(c.lastError, 200)}`);
    if (c.lastError?.startsWith(ROUND_LIMIT_PREFIX)) lines.push(`- ${pr(c)}: review_choose can grant one more round. ${oneLine(c.lastError, 200)}`);
  }
  // Held by its review's blocking findings, its queue entry says only "reviewing": one left with no push says more.
  for (const c of facts.changes.filter((c) => c.state === "reviewing" && c.lastError?.startsWith(BLOCKED_PREFIX))) {
    const left = idle(facts, c);
    if (left !== "") lines.push(`- ${c.changeId} reviewing: ${pr(c)}${by(c)}; ${oneLine(c.lastError ?? "", 160)}${left}`);
  }
  // Where people merge, the lead always reads so: before the bot's first PR is on a train, and when its repo's train is
  // another bot's (a repo they share), as much as when a train of its own lists its queue.
  return facts.peopleMerge ? [PEOPLE_MERGE_LINE, ...lines] : lines;
}

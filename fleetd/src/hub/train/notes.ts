// The train's waits and the notes it keeps on a Change (service.ts runs the train), and what the lead does next
// about one.
import type { Change, PrHeldFor } from "../../shared/contracts.ts";
import { hostOf } from "../../shared/git_host.ts";
import { peopleHold } from "../reviews/people_rules.ts";
import { provesApproval } from "./host_rules.ts";

/** Batch PRs in CI at once: the one that lands next, and one behind it. */
export const PIPELINE_DEPTH = 2;
export const REVIEW_WAIT_MS = 15 * 60_000;
export const CHECKS_START_WAIT_MS = 15 * 60_000;
export const CI_RUNNING_TIMEOUT_MS = 45 * 60_000;
export const CI_QUEUE_CEILING_MS = 2 * 60 * 60_000;
export const BLOCKED_WAKE_MS = 30 * 60_000;
/** How long a PR back with its writer goes with no push before the lead's digest flags it (back.ts). */
export const BACK_IDLE_MS = 30 * 60_000;
export const NEVER_RAN_WAIT_MS = 5 * 60_000;

/** Where a bot says people merge its PRs, as the lead names it to the human. */
export const WHO_MERGES_SETTING = "its setting Who merges, under Settings › Bots › the bot › Rules & access";

/** The `lastError` of a Change whose PR was closed on GitHub without merging. */
export const CLOSED = "was closed";
/** The start of `lastError` on a Change whose CI timed out rather than went red. */
export const CI_TIMED_OUT = "CI timed out";
/** The `lastError` of a Change that left the train with its project (`dropRemovedChanges`). */
export const REMOVED_PROJECT = "its bot was removed from fleetd";
export const CI_WATCHED = "the train keeps watching its checks: once they finish green it goes back in the queue, with no push needed";
/** What its author does about a head whose checks never ran or never reported: GitHub runs them on a new push. */
export const PUSH_AGAIN = "push to it again (an empty commit will do) to start its CI";
export const CI_PR_LEFT = "its PR was closed or merged on GitHub while the train waited on its CI";
export const CI_SUPERSEDED = "a push to the PR replaced the head its CI ran on; the train takes the new head";
export const CI_CANCELLED = "its CI timed out, then was cancelled, and re-running it didn't finish it";
export const RESOLVED =
  "enqueued again while its review's findings blocked it: the reviewers recheck all open claims";
export const CI_FINISHED_LATE = "CI finished after the timeout; back in the queue";
/** A head whose CI timed out, found to be one no CI runs on (D642): nothing was ever going to report. */
export const NO_CI_REQUEUED = "no CI runs on it, so nothing was ever going to report: back in the queue, it merges on its review alone";
/** A PR no CI ran on, whose repo gained some before it merged on its review alone. */
export const GAINED_CI = "its repo now has CI that runs on it, so it goes again and waits for those checks";
/** What a PR in CI did, to the batches stacked behind it, when it got the `hold` label. */
export const GOT_HOLD = "got the `hold` label";
/** The reviews' note on a Change its findings block (reviews/service.rs `BLOCKED`). */
export const BLOCKED_PREFIX = "waiting for a new head: ";

/** A Change held until people's reviews of it are read, on a host that may not hold a merge for them itself. */
export const peopleUnread = (repo: string) => `${peopleHold(repo)}not read yet`;

/** Whether a Change in review is back with its writer for what was found, by the reviews or by people on its host; one whose people's reviews aren't read yet has nothing to fix. */
export const beingFixed = (c: Change): boolean =>
  c.state === "reviewing" && c.lastError !== peopleUnread(c.repo) && (c.lastError?.startsWith(BLOCKED_PREFIX) === true || c.lastError?.startsWith(peopleHold(c.repo)) === true);

/** A Change in `ci_failed` because its CI timed out, not because a check went red. */
export const timedOut = (change: Change) => change.state === "ci_failed" && (change.lastError?.startsWith(CI_TIMED_OUT) ?? false);

/**
 * What the lead does next about a Change: almost always nothing, since the train and reviews move it on.
 * `peopleMerge`: whether people merge its bot's PRs now (its Who merges); absent, the Change's own note says. A note
 * from before the bot switched to fleetd merges is never read as people merging still.
 */
export function changeNext(change: Change, peopleMerge?: boolean): string {
  if (change.state === "reviewing" && change.lastError?.startsWith(NEEDS_YOU_PREFIX)) return `${change.lastError} Read review_read and answer with review_plan.`;
  switch (change.state) {
    case "merged":
      return "nothing; it is merged.";
    case "ci_failed":
    case "needs_rebase":
      if (change.state === "ci_failed" && timedOut(change)) return `nothing: its CI timed out, and ${CI_WATCHED}.`;
      return `nothing unless its author is gone: the train told ${change.taskId ?? "you"} what to fix, and it retries the new head by itself.`;
    case "refused":
    case "abandoned":
      if (change.state === "abandoned" && change.lastError === CLOSED) return "nothing; the PR was closed without merging and left the train.";
      return "fix what it says and enqueue the PR again, or drop it.";
    default:
      if (peopleMerge ?? change.lastError === peopleNote(change.repo))
        return `nothing: people merge this bot's PRs (${WHO_MERGES_SETTING}), and the train merges this one only if every file matches its merges-itself rules. It reviews it and keeps it up to date either way, and once it is ready fleetd tells the human in the chat, with a button that merges it. Never merge it yourself.`;
      if (change.lastError === peopleNote(change.repo)) return `nothing: ${FLEETD_MERGES_NOW}`;
      return "don't merge it yourself or post the fleetd/train status; the train merges it and the outcome arrives in a wake.";
  }
}

/** The `hold` label as the train makes it on a repo that has none. */
export const HOLD_LABEL_COLOR = "d93f0b";
export const HOLD_LABEL_ABOUT = "fleetd's merge train leaves this PR alone until the label is off";

/** `change_enqueue` with `hold`: what is asked of one PR's `hold` label, or what is wrong with the call. */
export function holdAsked(call: Record<string, unknown>): { hold: boolean; requestedBy?: string } | { wrong: string; fix: string } | undefined {
  const { hold, requestedBy } = call;
  if (hold == null) {
    return requestedBy == null ? undefined : { wrong: "requestedBy goes with `hold: false`.", fix: "Pass hold: false to take a hold off, or leave requestedBy out to queue the PR." };
  }
  if (typeof hold !== "boolean") return { wrong: "hold: expected true or false", fix: "Pass hold: true or hold: false." };
  if (requestedBy != null && (typeof requestedBy !== "string" || !/^m[1-9]\d*$/.test(requestedBy))) return { wrong: "requestedBy: expected m<n>", fix: RELEASE_FIX };
  if (call.taskId != null || call.workstreamId != null || call.after != null) return { wrong: "A hold takes only prUrl, hold and requestedBy.", fix: "Queue the PR in a call of its own." };
  if (!hold && requestedBy == null) return { wrong: "Only a person's own message takes a hold off.", fix: RELEASE_FIX };
  return { hold, ...(requestedBy == null ? {} : { requestedBy: requestedBy as string }) };
}

/** What the lead does when it may not take a hold off. */
export const RELEASE_FIX = "Pass requestedBy: the id of the person's own message in this chat that says to merge this PR. If none says so, ask them.";

/** What the lead does next once a PR's hold is on or off. `change` is the PR's place on the train, if it has one. */
export function holdNext(hold: boolean, change: Change | undefined, peopleMerge?: boolean): string {
  if (!hold) return change ? `the hold is off and the PR is back with the train, which reviews and checks it as any other. ${changeNext(change, peopleMerge)}` : "the hold is off. This PR isn't on the merge train: enqueue it once its work is done.";
  if (change?.state === "merging") return "the hold is on, but the train was already merging this PR, so it may still land. Tell the person that plainly now.";
  return "the hold is on: the train doesn't merge this PR, and the others go on. When a person says to merge it, call this again with hold: false and their message's id as requestedBy.";
}

/** What the lead hears of a bot whose Who merges is fleetd now, for PRs it was told a person merges. */
export const FLEETD_MERGES_NOW =
  "fleetd merges this bot's PRs now (its Who merges changed): the train merges each once it is reviewed and green, a PR it held for a person included, at its next pass. Don't merge them yourself.";

/** What the lead hears of a bot whose Who merges is people now. */
export const PEOPLE_MERGE_NOW =
  "people merge this bot's PRs now: the train reviews each and keeps it up to date, and merges one itself only when every file matches the bot's merges-itself rules. Once one is the human's to merge, fleetd tells them in the chat, with a button that merges it: don't repeat it. Never merge them yourself.";

/** A ready Change's `lastError` while people merge its bot's PRs (its Who merges). */
export const PEOPLE = "held: it waits for a person to merge it on GitHub, by its bot's Who merges and risk rules; a merge there is recorded";
/** `note`, one of these texts, with the name of `repo`'s own host where it isn't on GitHub. */
export const onHost = (note: string, repo: string): string => note.replaceAll("GitHub", hostOf(repo).name);
export const peopleNote = (repo: string): string => onHost(PEOPLE, repo);
/**
 * In "Test, then merge", a PR or batch whose base moved after its CI passed (a person's merge, a push): its tested tree
 * isn't what would land, so it goes again, rebased or rebuilt and tested, as no failed try, whatever the base's rules
 * require.
 */
export const BASE_MOVED = "its base moved after its CI passed, so it is rebased and tested again before it merges, on ";
/** A ready Change's `lastError` while its PR has the `hold` label. */
export const HELD = "held: the PR has the `hold` label; the train takes it once the label is gone";
/** The start of a ready Change's `lastError` while the batch forming left it out, followed by why. */
export const LEFT_OUT = "not in this batch: ";
/** A ready Change's `lastError` while its base requires an approving review it doesn't have. */
export const APPROVAL = "held: waiting for a person's approval on GitHub; the train merges it once it is approved";
/** `APPROVAL` for a PR of `repo`; where its PRs open as fleetd's app, whose approval counts too (host_rules.ts). */
export const approvalNote = (repo: string): string =>
  provesApproval(repo)
    ? `held: waiting for a person's approval on ${hostOf(repo).name}, known to be from someone other than who ordered the work`
    : APPROVAL;
/** The start of a ready Change's `lastError` while rules of its base can't be met or read (`holdsForRules`), then which. */
export const RULES_HELD = "held by its base's rules: ";
/** The start of a ready Change's `lastError` while its repo's line is stopped (landing.ts), then by what. */
export const LINE_STOPPED = "held: the line is stopped: ";
/** A reviewing Change's `lastError` while its review stopped at the round limit and waits on `review_choose`. */
export const ROUND_LIMIT_PREFIX = "held: round limit: ";
/** Legacy alias kept for callers checking older persisted notes. */
export const NEEDS_YOU_PREFIX = "held: needs you: ";
/**
 * Who a Change the train leaves alone waits for: a person to merge it (its bot's Who merges), its `hold` label to
 * come off, an approval its base requires, or a round-limit hold; undefined for any other. Such a
 * Change takes no place in the merge line the apps show, and the PRs behind it count without it.
 */
export function heldFor(c: Change): PrHeldFor | undefined {
  if (c.state === "reviewing" && (c.lastError?.startsWith(ROUND_LIMIT_PREFIX) || c.lastError?.startsWith(NEEDS_YOU_PREFIX))) return "review";
  if (c.state !== "ready") return undefined;
  if (c.lastError === peopleNote(c.repo)) return "person";
  if (c.lastError === HELD) return "hold";
  if (c.lastError === approvalNote(c.repo)) return "approval";
  return undefined;
}

/** Whether a person pressed Merge on the Change as it stands: a rebase keeps its patch, new work changes it. */
export const askedToMerge = (c: Change): boolean => c.mergeAsked !== undefined && c.mergeAsked.patchId === c.patchId;

export const waitsForPerson = (c: Change): boolean => heldFor(c) !== undefined;

/** The start of a `ci` Change's `lastError` while its batch passed CI and waits for the batch behind it to land with it. */
export const PASSED_WAITING = "passed, waiting up to ";
/** The start of a `ci` Change's `lastError` while its CI ran out of time and the batch behind it can still land both. */
export const RAN_OUT_WAITING = "out of time in CI: ";
/** The note on a batch that passed while it waits up to `waitMs` for batch #`behind`. */
export const passedWaiting = (waitMs: number, behind: number): string => `${PASSED_WAITING}${Math.max(Math.ceil(waitMs / 60_000), 1)} min for batch #${behind} behind it`;

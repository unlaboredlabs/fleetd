// A Change's states, the text a record keeps of it and its JSON, the train's waits and rows (records.ts stores them):
// what other areas and another repository read without the database.
import { hostOf, parsePrUrl as parseHostPrUrl } from "../../shared/git_host.ts";
import type { Change, ChangeState, ProjectRef } from "../../shared/contracts.ts";

/** States a Change waits in, in its train's queue. */
export const QUEUED_STATES: ChangeState[] = ["queued", "reviewing", "ready"];
/** States of the Change the train is working on. */
export const HEAD_STATES: ChangeState[] = ["rebasing", "ci", "merging"];
/** No way back from these; a new enqueue of the PR makes a new Change. */
export const TERMINAL_STATES: ChangeState[] = ["merged", "refused", "abandoned"];
export const ALL_STATES: ChangeState[] = [
  "queued",
  "reviewing",
  "ready",
  "rebasing",
  "ci",
  "merging",
  "merged",
  "needs_rebase",
  "ci_failed",
  "refused",
  "abandoned",
];

/** The `lastError` of a draft PR's Change: recorded, but at the back of the line until its PR is marked ready. */
export const DRAFT = "draft, waiting to be marked ready";
export const isDraft = (change: Change) => change.lastError === DRAFT;

export const parseState = (s: string): ChangeState | undefined => (ALL_STATES as string[]).includes(s) ? (s as ChangeState) : undefined;

/** `lastError` as stored: at most 2000 characters, 1999 and "…" when cut. */
export function errorText(text: string): string {
  const chars = [...text];
  return chars.length > 2000 ? `${chars.slice(0, 1999).join("")}…` : text;
}

/** A GitHub PR URL's repo and number: `https://github.com/<owner>/<name>/pull/<n>`. */
export function parsePrUrl(url: string): { repo: string; number: number } | undefined {
  const pr = parseHostPrUrl(url);
  return pr && hostOf(pr.repo).id === "github" ? pr : undefined;
}

/** A commit the train merged onto `base`, whose checks outside the fast set it watches there. */
/** A merged commit the train watches; `untested`: it landed on a base other than the one the train checked, a tree no CI
 * ran on. */
export type Watch = { repo: string; sha: string; base: string; projectRef: ProjectRef; prUrl: string; sinceMs: number; untested: boolean };

/**
 * The kinds of `train_waits`: no check started on a Change's head yet, its review's findings hold it, its regeneration,
 * a person it waits on, told of at the patch id in its `head`, its writer told it is back with them (back.ts), and its
 * writer told of its own red head while it is ready (`tellOwnRed`), and since when the train waits on CI at a head, so
 * a workspace restart doesn't start CI's time over.
 */
export const WAIT_UNSTARTED = "unstarted";
export const WAIT_BLOCKED = "blocked";
export const WAIT_REGEN = "regen";
export const WAIT_PERSON = "person";
/** A `WAIT_PERSON` wait's state once its person was told the change is theirs to merge; others name what else it waits for. */
export const READY_TO_MERGE = "told";
export const WAIT_BACK = "back";
export const WAIT_OWN_RED = "own_red";
/** Since its latest note that has its writer fix what its review found (notes.ts `beingFixed`): a note leaves `updatedAt` as it is. */
export const WAIT_FIXING = "fixing";
export const WAIT_CI = "ci";
/** Rules of its base that hold it (person.ts `ruled`), at its head. */
export const WAIT_RULES = "rules";
/** Git has to bring its branch up to date and can't now, with no machine online with the repo (regen.ts), at its head. */
export const WAIT_REBASE = "rebase";
/** Its head holds its base as it was then (base_in.ts): `in` until it goes to CI with it, once; then `used`. */
export const WAIT_BASE_IN = "base_in";
/** Maximum time from bringing a branch up to date to merging it in "Merge, then verify". */
export const BASE_IN_MS = 30 * 60_000;
/** Its merge landed, but not as checked (`UNEXPECTED_LANDING`): its repo's line stops until its lead enqueues it again. */
export const WAIT_LANDING = "landing";
/** The merge asked for it at its head, until its answer is known: the base it was checked on (landing.ts `asking`). */
export const WAIT_MERGE = "merge";
/** Its check on screens at a patch id (reviews/screens.ts). */
export const WAIT_SCREENS = "screens";
/** A ready Change held by the `hold` label, until its lead is asked at 2 hours (held.ts). */
export const WAIT_HOLD = "hold";
/** A wait's state before it came to anything. */
export const WAITING = "waiting";

/** One of the train's waits on a Change, kept across restarts (`train_waits`): its head, since when there, its state. */
export type Wait = { head: string; sinceMs: number; state: string };

/** What the watch did about a check's run on a merged commit (`putWatchCheck`): its name, run id, what, and when. */
export type WatchCheck = { name: string; runId: number; did: string; atMs: number };

export type TrainRow = {
  repo: string;
  projectRef: ProjectRef;
  /** Merges outside the train after this are reported; it moves past each one reported. */
  watchSinceMs: number;
};

export type ListFilter = { projectRef?: ProjectRef; repo?: string; state?: ChangeState; limit: number };

/** A Change in the Rust struct's field order, its optional fields left out when absent, as serde writes it. */
export function encode(c: Change): string {
  const out: Record<string, unknown> = {
    changeId: c.changeId,
    projectRef: { machineId: c.projectRef.machineId, projectId: c.projectRef.projectId },
    repo: c.repo,
    prNumber: c.prNumber,
    prUrl: c.prUrl,
    branch: c.branch,
  };
  if (c.taskId !== undefined) out.taskId = c.taskId;
  out.workstreamId = c.workstreamId;
  out.headSha = c.headSha;
  if (c.patchId !== undefined) out.patchId = c.patchId;
  out.state = c.state;
  out.reviews = c.reviews;
  if (c.position !== undefined) out.position = c.position;
  if (c.lastError !== undefined) out.lastError = c.lastError;
  if (c.mergedSha !== undefined) out.mergedSha = c.mergedSha;
  if (c.mergeRule !== undefined) out.mergeRule = c.mergeRule;
  if (c.mergeAsked !== undefined) out.mergeAsked = c.mergeAsked;
  if (c.byHand === true) out.byHand = true;
  if (c.urgent === true) out.urgent = true;
  if (c.after !== undefined && c.after.length > 0) out.after = c.after;
  out.createdAt = c.createdAt;
  out.updatedAt = c.updatedAt;
  return JSON.stringify(out);
}

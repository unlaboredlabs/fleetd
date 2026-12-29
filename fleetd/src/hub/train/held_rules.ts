// Pure rules for the 2-hour held-change lead wake: shared by the self-hosted train and fleetd-cloud.
import { REVIEW_MARK } from "../reviews/people_rules.ts";
import { prNote } from "./events.ts";
import type { Wait } from "./states.ts";
import { TRAIN_MARK } from "./text.ts";

/** How long a `ready` Change may sit with the `hold` label before its lead is asked about it. */
export const HOLD_ASK_MS = 2 * 60 * 60_000;

const SCREENS_MARK = "<!-- fleetd:screens -->";

/** A comment on a PR as renewal detection reads it. */
export type HeldComment = { readonly atMs: number; readonly body: string };

/** True for comments posted by fleetd itself (train, review, screens), which never count as renewing a hold. */
export const isAutomatedHoldComment = (body: string): boolean =>
  body.includes(TRAIN_MARK) || body.includes(REVIEW_MARK) || body.includes(SCREENS_MARK);

/** Whether `text` names PR `#<prNumber>` (or its URL). */
export function mentionsPr(text: string, prNumber: number, prUrl?: string): boolean {
  if (prUrl && text.toLowerCase().includes(prUrl.toLowerCase())) return true;
  return new RegExp(`(?:^|[^\\w/])#${prNumber}(?![0-9])`).test(text);
}

/**
 * The newest timestamp strictly after `sinceMs` where the lead renewed a hold, via a non-automated PR comment or a
 * lead chat note naming the PR; undefined when none exists.
 */
export function renewedAt(comments: readonly HeldComment[] | undefined, sinceMs: number, noteAtMs?: number): number | undefined {
  let newest: number | undefined;
  if (comments) {
    for (const c of comments) {
      if (!Number.isFinite(c.atMs) || c.atMs <= sinceMs || isAutomatedHoldComment(c.body)) continue;
      newest = newest === undefined ? c.atMs : Math.max(newest, c.atMs);
    }
  }
  if (noteAtMs !== undefined && Number.isFinite(noteAtMs) && noteAtMs > sinceMs) {
    newest = newest === undefined ? noteAtMs : Math.max(newest, noteAtMs);
  }
  return newest;
}

/** An open Change as stack selection reads it. */
export type HeldCandidate = {
  readonly changeId: string;
  readonly repo?: string;
  readonly prUrl: string;
  readonly branch?: string;
  readonly base?: string;
  readonly after?: readonly string[];
  readonly held: boolean;
};

/** One lowest held Change in its stack, with how many other open Changes depend on it directly or transitively. */
export type LowestHeld = { readonly changeId: string; readonly waiting: number };

const normUrl = (url: string): string => url.trim().replace(/\/+$/, "").toLowerCase();

/**
 * Picks each held Change that does not sit above another open held Change (via `after` PR URLs or a same-repo stacked
 * base branch), and counts how many other open Changes wait on it.
 */
export function selectLowestHeld(changes: readonly HeldCandidate[]): LowestHeld[] {
  const byUrl = new Map<string, string>();
  const byBranch = new Map<string, string>();
  for (const c of changes) {
    byUrl.set(normUrl(c.prUrl), c.changeId);
    if (c.branch) byBranch.set(`${(c.repo ?? "").toLowerCase()}\0${c.branch}`, c.changeId);
  }
  const parents = new Map<string, Set<string>>();
  const children = new Map<string, Set<string>>();
  const link = (child: string, parent: string) => {
    if (child === parent) return;
    let ps = parents.get(child);
    if (!ps) {
      ps = new Set();
      parents.set(child, ps);
    }
    ps.add(parent);
    let cs = children.get(parent);
    if (!cs) {
      cs = new Set();
      children.set(parent, cs);
    }
    cs.add(child);
  };
  for (const c of changes) {
    for (const dep of c.after ?? []) {
      const parent = byUrl.get(normUrl(dep));
      if (parent !== undefined) link(c.changeId, parent);
    }
    if (c.base) {
      const parent = byBranch.get(`${(c.repo ?? "").toLowerCase()}\0${c.base}`);
      if (parent !== undefined) link(c.changeId, parent);
    }
  }
  const heldSet = new Set(changes.filter((c) => c.held).map((c) => c.changeId));
  const hasHeldAncestor = (id: string): boolean => {
    const seen = new Set<string>([id]);
    const queue = [id];
    while (queue.length > 0) {
      const cur = queue.pop()!;
      for (const p of parents.get(cur) ?? []) {
        if (seen.has(p)) continue;
        if (heldSet.has(p)) return true;
        seen.add(p);
        queue.push(p);
      }
    }
    return false;
  };
  const waitingCount = (id: string): number => {
    const seen = new Set<string>([id]);
    const queue = [id];
    while (queue.length > 0) {
      const cur = queue.pop()!;
      for (const ch of children.get(cur) ?? []) {
        if (seen.has(ch)) continue;
        seen.add(ch);
        queue.push(ch);
      }
    }
    return seen.size - 1;
  };
  return changes
    .filter((c) => c.held && !hasHeldAncestor(c.changeId))
    .map((c) => ({ changeId: c.changeId, waiting: waitingCount(c.changeId) }));
}

/** Plain duration for a held-change wake: "2h", "2h 15m", "1d 2h", "2d". */
export function heldDuration(ms: number): string {
  const mins = Math.max(1, Math.floor(ms / 60_000));
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return remHours === 0 ? `${days}d` : `${days}d ${remHours}h`;
  }
  if (hours > 0) return remMins === 0 ? `${hours}h` : `${hours}h ${remMins}m`;
  return `${mins}m`;
}

/** One plain line sent to a held Change's lead at 2 hours (and 2 hours after a renewal). */
export function heldWakeText(input: {
  readonly changeId: string;
  readonly prUrl: string;
  readonly heldMs: number;
  readonly heldBy?: string;
  readonly waiting?: number;
}): string {
  const by = input.heldBy?.trim() ? ` (by ${input.heldBy.trim()})` : "";
  const w =
    input.waiting && input.waiting > 0
      ? `; ${input.waiting} ${input.waiting === 1 ? "change waits" : "changes wait"} on it`
      : "";
  return prNote(
    input.changeId,
    input.prUrl,
    `held for ${heldDuration(input.heldMs)}${by}${w}. Merge it if a person has said to (\`change_enqueue\` with hold: false), close it, or keep it and say why and what ends it.`,
  );
}

/** Whether a persisted `WAIT_HOLD` row needs a renewal check before `decideHoldWake`. */
export const holdNeedsRenewalCheck = (wait: Wait | undefined, nowMs: number): boolean =>
  wait?.state === "asked" && nowMs - wait.sinceMs >= HOLD_ASK_MS;

export type HoldWakeDecision =
  | { readonly kind: "none" }
  | { readonly kind: "start"; readonly head: string; readonly sinceMs: number; readonly state: "waiting" }
  | { readonly kind: "renew"; readonly sinceMs: number }
  | { readonly kind: "ask"; readonly heldMs: number; readonly nextSinceMs: number };

/**
 * Pure state machine for the 2-hour held-change lead wake:
 * - `wait.head` stores the original hold-start timestamp (`String(startMs)`), so total held duration survives renewals.
 * - `wait.state === "waiting"`: waiting for `wait.sinceMs + HOLD_ASK_MS` to ask once.
 * - `wait.state === "asked"`: already asked at `wait.sinceMs`; stays silent unless renewed (`renewedMs > wait.sinceMs`),
 *   in which case the next question comes `HOLD_ASK_MS` after `renewedMs`.
 */
export function decideHoldWake(wait: Wait | undefined, nowMs: number, renewedMs?: number): HoldWakeDecision {
  if (wait === undefined) return { kind: "start", head: String(nowMs), sinceMs: nowMs, state: "waiting" };
  const startMs = Number(wait.head) || wait.sinceMs;
  if (wait.state === "waiting") {
    if (nowMs - wait.sinceMs < HOLD_ASK_MS) return { kind: "none" };
    return { kind: "ask", heldMs: Math.max(nowMs - startMs, HOLD_ASK_MS), nextSinceMs: nowMs };
  }
  if (wait.state === "asked") {
    if (nowMs - wait.sinceMs < HOLD_ASK_MS) return { kind: "none" };
    if (renewedMs === undefined || renewedMs <= wait.sinceMs) return { kind: "none" };
    if (nowMs - renewedMs < HOLD_ASK_MS) return { kind: "renew", sinceMs: renewedMs };
    return { kind: "ask", heldMs: Math.max(nowMs - startMs, HOLD_ASK_MS), nextSinceMs: nowMs };
  }
  return { kind: "none" };
}

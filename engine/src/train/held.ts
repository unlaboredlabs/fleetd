// The 2-hour lead wake for `ready` Changes held by the `hold` label (the hub's hub/train/held.ts): pure rules live in
// `fleetd/hub/train/held_rules`. Runs from `steps()` (./merge.ts) so held PRs are checked even while another PR is in
// CI, and uses a conditional `train_waits` update (`RETURNING 1`) so two racing hosts or a restart never ask twice.
import type { Change, ProjectRef } from "fleetd/contracts";
import { decideHoldWake, type HeldCandidate, type HeldComment, heldWakeText, holdNeedsRenewalCheck, mentionsPr, renewedAt, selectLowestHeld } from "fleetd/hub/train/held_rules";
import { heldFor } from "fleetd/hub/train/notes";
import { WAIT_HOLD, type Wait } from "fleetd/hub/train/states";
import { perInstance, type Service, type Tx } from "../area.ts";
import { type TrainDeps, update } from "./changes.ts";
import { GithubUnavailable, type Pull } from "./host.ts";
import * as records from "./records.ts";
import { wake } from "./wake.ts";

const NOTE_PAGE = 200;
const MAX_NOTE_PAGES = 10;
const CLOCK_SLACK_MS = 60_000;
const HOLD_LABEL = "hold";
/** Minimum interval between GitHub comment/note renewal polls once an asked hold is past 2 hours. */
const RENEWAL_POLL_MS = 60_000;

/** Per-instance throttle for renewal checks (`team\0changeId` -> last checked ms). */
const checkedAt = perInstance(() => new Map<string, number>());

/** All unlanded Changes of the team, through `changes_unlanded`. */
export async function unlandedChanges(tx: Tx): Promise<Change[]> {
  const rows = await tx<{ data: Change }[]>`
    select data from changes
    where state not in ('merged', 'refused', 'abandoned')
    order by repo, train_order, n`;
  return rows.map((row) => row.data);
}

/**
 * Newest timestamp (`> sinceMs`) of a non-history, non-streaming lead chat message in project `r` whose text satisfies
 * `matches`. Pages backward along `chat_messages_live_tail` and stops once messages predate `sinceMs`.
 */
export async function latestLeadNote(
  tx: Tx,
  r: ProjectRef,
  sinceMs: number,
  matches: (text: string) => boolean,
): Promise<number | undefined> {
  let before: number | undefined;
  let newest: number | undefined;
  for (let page = 0; page < MAX_NOTE_PAGES; page++) {
    const rows = before === undefined
      ? await tx<{ seq: string; created_ms: string; text: string | null }[]>`
          select seq, created_ms, data ->> 'text' as text from chat_messages
          where machine_id = ${r.machineId} and project_id = ${r.projectId}
            and data ->> 'author' = 'lead'
            and data -> 'history' is null
            and data -> 'item' is null
            and coalesce(data ->> 'state', 'final') <> 'streaming'
          order by seq desc limit ${NOTE_PAGE}`
      : await tx<{ seq: string; created_ms: string; text: string | null }[]>`
          select seq, created_ms, data ->> 'text' as text from chat_messages
          where machine_id = ${r.machineId} and project_id = ${r.projectId}
            and seq < ${before}
            and data ->> 'author' = 'lead'
            and data -> 'history' is null
            and data -> 'item' is null
            and coalesce(data ->> 'state', 'final') <> 'streaming'
          order by seq desc limit ${NOTE_PAGE}`;
    if (rows.length === 0) break;
    let reachedOlder = false;
    for (const row of rows) {
      const at = Number(row.created_ms);
      if (at > sinceMs && row.text !== null && matches(row.text)) {
        if (newest === undefined || at > newest) newest = at;
      }
      if (at <= sinceMs - CLOCK_SLACK_MS) reachedOlder = true;
    }
    if (reachedOlder || rows.length < NOTE_PAGE) break;
    before = Number(rows[rows.length - 1]!.seq);
  }
  return newest;
}

/** Known patch base refs for `changes` in one read, keyed by `changeId`. */
async function patchBases(tx: Tx, changes: readonly Change[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const ids = changes.map((c) => c.changeId);
  if (ids.length === 0) return out;
  const rows = await tx<{ change_id: string; head_sha: string; patch_id: string; base_ref: string | null }[]>`
    select change_id, head_sha, patch_id, base_ref from review_patch_ids
    where change_id = any(${tx.array(ids, "text")})`;
  const byId = new Map(changes.map((c) => [c.changeId, c]));
  for (const r of rows) {
    const c = byId.get(r.change_id);
    if (c && r.base_ref !== null && r.head_sha === c.headSha && (c.patchId === undefined || r.patch_id === c.patchId)) {
      out.set(r.change_id, r.base_ref);
    }
  }
  return out;
}

const isHeldPull = (pull: Pull) => pull.labels?.some((l) => l.name === HOLD_LABEL) ?? false;

/** Short write callback matching `merge.ts`'s `Write` (runs inside the team's transaction). */
export type HeldWrite = <T>(work: (at: { tx: Tx }) => Promise<T>) => Promise<T>;

/**
 * Checks every `ready` Change held by the `hold` label (`heldFor(c) === "hold"`) in `repo` and wakes its lead once at
 * 2 hours (and 2 hours after a renewing PR comment or lead chat note). Inside a stack, asks only for the lowest held
 * PR and names how many open Changes wait on it.
 */
export async function checkHeldWaits(deps: TrainDeps, service: Service, team: string, write: HeldWrite, repo: string): Promise<void> {
  const repoKey = repo.toLowerCase();
  const { clock } = service;
  const now = clock.now();
  const checks = checkedAt(service);
  const keyOf = (id: string) => `${team}\u0000${id}`;

  const toCheck = await write(async ({ tx }) => {
    const all = await unlandedChanges(tx);
    // Where people merge, its lead merges nothing, so it isn't asked: the label comes off when they say so.
    const byPeople = new Map<string, boolean>();
    const whoMerges = deps.host.whoMerges;
    for (const { projectRef: r } of all.filter((c) => heldFor(c) === "hold")) {
      const k = `${r.machineId}\u0000${r.projectId}`;
      if (whoMerges && !byPeople.has(k)) byPeople.set(k, (await whoMerges(tx, r)).merges === "people");
    }
    const asked = (c: Change) => heldFor(c) === "hold" && !byPeople.get(`${c.projectRef.machineId}\u0000${c.projectRef.projectId}`);
    const heldInRepo = new Set(all.filter((c) => c.repo.toLowerCase() === repoKey && asked(c)).map((c) => c.changeId));
    const waitRows = await tx<{ change_id: string; head: string; since_ms: string; state: string }[]>`
      select change_id, head, since_ms, state from train_waits where repo = ${repoKey} and kind = ${WAIT_HOLD}`;
    const waits = new Map<string, Wait>();
    const stale: string[] = [];
    for (const r of waitRows) {
      if (!heldInRepo.has(r.change_id)) {
        stale.push(r.change_id);
        checks.delete(keyOf(r.change_id));
      } else {
        waits.set(r.change_id, { head: r.head, sinceMs: Number(r.since_ms), state: r.state });
      }
    }
    if (stale.length > 0) {
      await tx`delete from train_waits where repo = ${repoKey} and kind = ${WAIT_HOLD} and change_id = any(${tx.array(stale, "text")})`;
    }
    if (heldInRepo.size === 0) return [];
    const bases = await patchBases(tx, all);
    const candidates: HeldCandidate[] = all.map((c) => ({
      changeId: c.changeId,
      repo: c.repo,
      prUrl: c.prUrl,
      branch: c.branch,
      base: bases.get(c.changeId),
      after: c.after,
      held: asked(c),
    }));
    const lowest = new Map(selectLowestHeld(candidates).map((x) => [x.changeId, x.waiting]));
    const pending: { change: Change; wait: Wait; waiting: number }[] = [];
    for (const c of all) {
      if (c.repo.toLowerCase() !== repoKey || !asked(c)) continue;
      const wait = waits.get(c.changeId);
      const waiting = lowest.get(c.changeId);
      if (waiting === undefined) {
        // Stacked above another open held PR: record when this hold started, but only ask for the lowest one.
        if (wait === undefined) {
          await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
            values (${c.changeId}, ${WAIT_HOLD}, ${repoKey}, ${String(now)}, ${now}, 'waiting')
            on conflict (team_id, change_id, kind) do nothing`;
        }
        continue;
      }
      if (wait === undefined) {
        await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
          values (${c.changeId}, ${WAIT_HOLD}, ${repoKey}, ${String(now)}, ${now}, 'waiting')
          on conflict (team_id, change_id, kind) do nothing`;
        continue;
      }
      if (holdNeedsRenewalCheck(wait, now) || decideHoldWake(wait, now).kind === "ask") {
        pending.push({ change: c, wait, waiting });
      }
    }
    return pending;
  });

  for (const { change, wait, waiting } of toCheck) {
    const k = keyOf(change.changeId);
    let renewedMs: number | undefined;
    if (holdNeedsRenewalCheck(wait, now)) {
      const last = checks.get(k);
      if (last !== undefined && now - last < RENEWAL_POLL_MS) continue;
      checks.set(k, now);
      let comments: HeldComment[] | undefined;
      try {
        comments = await deps.github.issueComments(service, team, change.repo, change.prNumber, wait.sinceMs);
      } catch (error) {
        if (error instanceof GithubUnavailable) throw error;
      }
      const noteAtMs = await write(({ tx }) => latestLeadNote(tx, change.projectRef, wait.sinceMs, (text) => mentionsPr(text, change.prNumber, change.prUrl)));
      renewedMs = renewedAt(comments, wait.sinceMs, noteAtMs);
    }
    const decision = decideHoldWake(wait, now, renewedMs);
    if (decision.kind === "none") continue;
    if (decision.kind === "renew") {
      await write(({ tx }) =>
        tx`update train_waits set state = 'waiting', since_ms = ${decision.sinceMs}
           where change_id = ${change.changeId} and kind = ${WAIT_HOLD} and state = ${wait.state} and since_ms = ${wait.sinceMs}`);
      checks.delete(k);
      continue;
    }
    if (decision.kind !== "ask") continue;
    // Confirm the PR is still open and still has the `hold` label right before waking the lead.
    let pull: Pull;
    try {
      pull = await deps.github.pull(service, team, change.repo, change.prNumber);
    } catch (error) {
      if (error instanceof GithubUnavailable) throw error;
      continue;
    }
    if (pull.merged || pull.state !== "open" || pull.draft || !isHeldPull(pull)) {
      if (!isHeldPull(pull)) {
        await write(async ({ tx }) => {
          if (!pull.merged && pull.state === "open" && !pull.draft) {
            const cur = await records.get(tx, change.changeId, true);
            if (cur && cur.state === "ready" && cur.headSha === change.headSha && heldFor(cur) === "hold") {
              await update(tx, clock, change.changeId, ["ready"], (c) => {
                const { lastError: _, ...rest } = c;
                return rest;
              });
            }
          }
          await tx`delete from train_waits where change_id = ${change.changeId} and kind = ${WAIT_HOLD}`;
        });
        checks.delete(k);
      }
      continue;
    }
    let heldBy: string | undefined;
    try {
      heldBy = await deps.github.holdActor(service, team, change.repo, change.prNumber);
    } catch (error) {
      if (error instanceof GithubUnavailable) throw error;
    }
    // Conditional update (`RETURNING 1`) guarantees two racing hosts or a restart never wake the lead twice.
    await write(async ({ tx }) => {
      const cur = await records.get(tx, change.changeId, true);
      if (!cur || cur.state !== "ready" || cur.headSha !== change.headSha || heldFor(cur) !== "hold") return;
      const won = await tx`update train_waits set state = 'asked', since_ms = ${decision.nextSinceMs}
        where change_id = ${change.changeId} and kind = ${WAIT_HOLD} and state = ${wait.state} and since_ms = ${wait.sinceMs}
        returning 1`;
      if (won.length === 0) return;
      await wake(tx, clock, cur.projectRef, heldWakeText({ changeId: cur.changeId, prUrl: cur.prUrl, heldMs: decision.heldMs, heldBy, waiting }), cur);
    });
    checks.delete(k);
  }
}

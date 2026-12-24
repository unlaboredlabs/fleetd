// The 2-hour lead wake for `ready` Changes held by the `hold` label: pure rules live in held_rules.ts.
import type { Change } from "../../shared/contracts.ts";
import { decideHoldWake, type HeldCandidate, type HeldComment, heldWakeText, holdNeedsRenewalCheck, renewedAt, selectLowestHeld } from "./held_rules.ts";
import { hostApi } from "./host_api.ts";
import { HOLD_LABEL } from "./host_types.ts";
import { heldFor } from "./notes.ts";
import { WAIT_HOLD, WAITING } from "./records.ts";
import type { Train } from "./service.ts";

/**
 * Tracks how long each `ready` Change with the `hold` label (`heldFor(c) === "hold"`) has sat held, and wakes its lead
 * once at 2 hours (and 2 hours after a renewing comment or chat note). For a hold inside a stack, only the lowest held
 * Change is asked, naming how many open Changes wait on it.
 */
export async function heldPass(t: Train, repo: string): Promise<void> {
  const repoKey = repo.toLowerCase();
  const all = t.records.unlandedAll();
  const now = t.nowMs();
  // Where people merge, a person's hold is theirs to end: its lead is never asked to merge it.
  const asked = (c: Change): boolean => {
    if (heldFor(c) !== "hold") return false;
    try {
      return t.host.whoMerges?.(c.projectRef)?.merges !== "people";
    } catch {
      return true;
    }
  };
  for (const c of all) {
    if (c.repo.toLowerCase() !== repoKey) continue;
    if (!asked(c)) {
      t.records.endWait(c.changeId, WAIT_HOLD);
      t.holdChecks.delete(c.changeId);
    }
  }
  const candidates: HeldCandidate[] = all.map((c) => ({
    changeId: c.changeId,
    repo: c.repo,
    prUrl: c.prUrl,
    branch: c.branch,
    base: t.peekPull(c.repo, c.prNumber)?.base.ref ?? t.patchBases.get(c.changeId)?.base,
    after: c.after,
    held: asked(c),
  }));
  const lowest = new Map(selectLowestHeld(candidates).map((x) => [x.changeId, x.waiting]));
  for (const c of all) {
    if (c.repo.toLowerCase() !== repoKey || !asked(c)) continue;
    const waiting = lowest.get(c.changeId);
    const wait = t.records.wait(c.changeId, WAIT_HOLD);
    if (waiting === undefined) {
      // Stacked above another open held PR: record when this hold started, but only ask for the lowest one.
      if (wait === undefined) t.records.startWait(c, WAIT_HOLD, String(now), now, WAITING);
      continue;
    }
    let renewedMs: number | undefined;
    if (holdNeedsRenewalCheck(wait, now)) {
      const last = t.holdChecks.get(c.changeId);
      if (last !== undefined && now - last < t.options.readyEveryMs) continue;
      t.holdChecks.set(c.changeId, now);
      let comments: HeldComment[] | undefined;
      try {
        comments = await hostApi(t, c.repo).pullComments?.(c.repo, c.prNumber, wait!.sinceMs);
      } catch {}
      let noteAtMs: number | undefined;
      try {
        noteAtMs = t.host.leadNoteAfter?.(c.projectRef, c.prNumber, c.prUrl, wait!.sinceMs);
      } catch {}
      renewedMs = renewedAt(comments, wait!.sinceMs, noteAtMs);
    }
    const decision = decideHoldWake(wait, now, renewedMs);
    if (decision.kind === "start") {
      t.records.startWait(c, WAIT_HOLD, decision.head, decision.sinceMs, decision.state);
    } else if (decision.kind === "renew") {
      t.records.setWait(c.changeId, WAIT_HOLD, wait!.head, WAITING);
      t.records.restartWait(c.changeId, WAIT_HOLD, wait!.head, decision.sinceMs);
      t.holdChecks.delete(c.changeId);
    } else if (decision.kind === "ask") {
      let heldBy: string | undefined;
      try {
        heldBy = await hostApi(t, c.repo).labelActor?.(c.repo, c.prNumber, HOLD_LABEL);
      } catch {}
      // Persist before waking so a crash or restart never asks twice.
      t.records.setWait(c.changeId, WAIT_HOLD, wait!.head, "asked");
      t.records.restartWait(c.changeId, WAIT_HOLD, wait!.head, decision.nextSinceMs);
      t.holdChecks.delete(c.changeId);
      await t.wakeLead(
        c.projectRef,
        heldWakeText({ changeId: c.changeId, prUrl: c.prUrl, heldMs: decision.heldMs, heldBy, waiting }),
        c.workstreamId,
      );
    }
  }
}

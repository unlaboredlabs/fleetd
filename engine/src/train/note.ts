// What a Change waits for, in its `lastError`, and which side of its review that puts its time on: with its reviewers, or
// back with its writer. Kept apart from ./changes.ts for the message queue, which ends a wait here (./delivery.ts).
import type { Change, ProjectRef } from "fleetd/contracts";
import { peopleHold } from "fleetd/hub/reviews/people_rules";
import { isoMs } from "fleetd/hub/store/time";
import { beingFixed, heldFor } from "fleetd/hub/train/notes";
import type { Clock } from "fleetd/shared/clock";
import { append, type Tx } from "../area.ts";
import { retell } from "../chat/messages.ts";
import * as records from "./records.ts";

export async function emit(tx: Tx, clock: Clock, r: ProjectRef, type: string, summary: string, data: unknown): Promise<void> {
  await append(tx, clock, { at: isoMs(clock.now()), type: type as never, machineId: r.machineId, projectId: r.projectId, summary, data });
}

/** A Change held until people's reviews of it are read, on a host that may not hold a merge for them itself. */
export const peopleUnread = (repo: string) => `${peopleHold(repo)}not read yet`;

/** Back with its writer for what was found (the hub's rule); one whose people's reviews aren't read yet has nothing to fix. */
const isFixing = (c: Change) => beingFixed(c) && c.lastError !== peopleUnread(c.repo);

/** Which side of its review a Change's time is on, told by its events: back with its writer, or being reviewed. */
export const reviewSide = (c: Change) => (records.IN_REVIEW.includes(c.state) ? { fixing: isFixing(c) } : {});

/** Whether a ready Change enters held by its `hold` label, told by its `change.state` event. */
export const holdSide = (c: Change) => (c.state === "ready" && heldFor(c) === "hold" ? { heldFor: "hold" as const } : {});

/**
 * Tells the time projector (../status/time/project.ts) that a Change still in review went back to its writer for what
 * was found, or was taken up again. A state it moves to says so in its own event.
 */
export async function sideChanged(tx: Tx, clock: Clock, was: Change, now: Change): Promise<void> {
  if (was.state !== now.state || isFixing(was) === isFixing(now)) return;
  const fixing = isFixing(now);
  await emit(tx, clock, now.projectRef, "change.fixing", `${now.changeId} ${fixing ? "back with its writer" : "being reviewed again"}: ${now.repo}#${now.prNumber}`, {
    changeId: now.changeId, workstreamId: now.workstreamId, repo: now.repo, prNumber: now.prNumber, fixing,
  });
}

/**
 * Tells the time projector (../status/time/project.ts) that a ready Change's hold changed without leaving `ready`.
 * A state it moves to says so in its own event (`holdSide`).
 */
export async function holdChanged(tx: Tx, clock: Clock, was: Change, now: Change): Promise<void> {
  if (was.state !== now.state || now.state !== "ready") return;
  const wasHeld = heldFor(was);
  const nowHeld = heldFor(now);
  if (wasHeld === nowHeld) return;
  await sayHeld(tx, clock, now, nowHeld);
}

/** Who a ready Change waits for changed, or that a person can or can't merge it now: a page already open reads it again on this, and its bot's chat state says what is theirs to merge. */
export async function sayHeld(tx: Tx, clock: Clock, c: Change, held: ReturnType<typeof heldFor>): Promise<void> {
  await emit(tx, clock, c.projectRef, "change.held", `${c.changeId} ${held ? `held (${held})` : "released"}: ${c.repo}#${c.prNumber}`, {
    changeId: c.changeId, workstreamId: c.workstreamId, repo: c.repo, prNumber: c.prNumber, ...(held ? { heldFor: held } : {}),
  });
  await retell(tx, clock, c.projectRef);
}

/** Sets the Change's `lastError` and nothing else; its time in review or ready follows it. */
export async function note(tx: Tx, clock: Clock, changeId: string, text: string): Promise<void> {
  const was = await records.get(tx, changeId, true);
  if (!was) return;
  const updated = { ...was, lastError: await records.note(tx, changeId, text) };
  await sideChanged(tx, clock, was, updated);
  await holdChanged(tx, clock, was, updated);
}

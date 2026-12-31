// A ready PR on the train by its label (the hub's train/label.ts and its train's `labelReady` and `closeLabelled`): a
// PR no task opened (Renovate's, Dependabot's, a workflow's) that carries `fleetd-train` opens its own
// order in the bot whose train has the repo, its brief made from the PR, and goes on the train as a writer's does:
// reviewed against that brief, CI-gated, merged as the bot's Who merges says. The order closes when its Change ends
// (`closeLabelled`, from ./changes.ts `update`). A fork's PR never goes, label or not. A person's stop of its order is
// final: the label comes off with one comment, and the lead hears of it once.
//
// The texts are the hub's own, so an order a workspace opened on its hub before it moved here is still read as a label's.
import { prUrl as pullUrl } from "fleetd/shared/git_host";
import type { Brief, Change, ProjectRef } from "fleetd/contracts";
import { prRefused } from "fleetd/hub/train/events";
import { LABEL_DONE_WHEN, labelBrief, stoppedComment, TRAIN_LABEL } from "fleetd/hub/train/label";
import { TERMINAL_STATES } from "fleetd/hub/train/states";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { isClosed } from "fleetd/hub/leads/stored";
import type { Service, Tx } from "../area.ts";
import { brief, closeOrder, open, workstreamGet } from "../orders/workstreams.ts";
import { enqueue, type TrainDeps } from "./changes.ts";
import { TRAIN_BY } from "./fix_orders.ts";
import type { Pull } from "./host.ts";
import * as records from "./records.ts";
import { wake } from "./wake.ts";
import { warnHourly } from "./warn.ts";

export const UNDO_DONE = "The change that undoes the original lands after review and checks.";

/**
 * The reasons a Change whose PR was closed leaves the train with: the ready line's step writes `its PR was closed`
 * (./merge.ts), the review pass `was closed` for one in review or parked (./reviews.ts `leave`), as the hub's does.
 */
const CLOSED = ["was closed", "its PR was closed"];

export const trainLabelled = (pull: Pick<Pull, "labels">) => (pull.labels ?? []).some((l) => l.name.toLowerCase() === TRAIN_LABEL);

/** Whether a brief is a labelled PR's order's (`labelBrief`). */
export const isLabelBrief = (b: Brief | undefined | null) => b?.doneWhen?.length === 1 && b.doneWhen[0] === LABEL_DONE_WHEN;

/**
 * The PR's order, opened with its brief at once and no intent wake (the hub's `Workstreams.openBriefed`): once per
 * `requestId` while that order is open; after it closed (its PR closed, then reopened), a new one. A stopped one is
 * final: it is answered, `stopped`, and no order opens.
 */
export async function openBriefed(tx: Tx, clock: Clock, r: ProjectRef, text: string, requestId: string, set: Brief): Promise<{ workstreamId: string; stopped?: true }> {
  for (let n = 1; ; n++) {
    const { workstreamId } = await open(tx, clock, { projectRef: r, text, clientRequestId: n === 1 ? requestId : `${requestId}#${n}`, channel: "train", by: TRAIN_BY });
    const w = await workstreamGet(tx, workstreamId, true);
    if (w?.state === "stopped") return { workstreamId, stopped: true };
    if (w && isClosed(w.state)) continue;
    await brief(tx, clock, r, workstreamId, set);
    return { workstreamId };
  }
}

/**
 * Whether the labelled PR's last Change, at `head`, left the train as its PR closed, and none is on it now: reopened at
 * the same head, it goes on the train again, under a new order (the hub's `closeLabelled`, which forgets the head).
 */
export async function reopened(tx: Tx, repo: string, n: number, head: string): Promise<boolean> {
  if (await records.openFor(tx, repo, n)) return false;
  const last = await records.latestFor(tx, repo, n);
  return last?.headSha === head && last.state === "abandoned" && CLOSED.includes(last.lastError ?? "");
}

/** Whether a labelled PR at `head` was offered already: on the train, or was at this head, unless it was reopened. */
export async function labelKnown(tx: Tx, repo: string, n: number, head: string): Promise<boolean> {
  if (await records.openFor(tx, repo, n)) return true;
  return (await records.latestFor(tx, repo, n))?.headSha === head && !(await reopened(tx, repo, n, head));
}

/**
 * A ready PR no task opened, labelled `fleetd-train`, onto the train of `r`'s bot under its own order (the hub's
 * `labelReady`). False when GitHub didn't answer, so a later read offers it again; a refusal goes to the lead.
 */
export async function labelReady(deps: TrainDeps, service: Service, team: string, r: ProjectRef, repo: string, pull: Pull): Promise<boolean> {
  const { db, clock } = service;
  const prUrl = pullUrl(repo, pull.number);
  const text = `${pull.title?.trim() || prUrl}\n\nA ready pull request labelled ${TRAIN_LABEL}: ${prUrl}`;
  const opened = await db.transaction(team, (tx) => openBriefed(tx, clock, r, text, `train-label:${repo}#${pull.number}`, labelBrief({ title: pull.title ?? "", body: pull.body ?? "" }, prUrl)));
  if (opened.stopped) {
    // The label first: once it is off, no later read finds the PR, so the comment and the lead's line go once.
    try {
      await deps.github.removeLabel(service, team, repo, pull.number, TRAIN_LABEL);
    } catch (error) {
      warnHourly(service, `${team} ${prUrl} label`, (error as Error).message, `train: ${TRAIN_LABEL} not taken off ${prUrl}: ${(error as Error).message}`);
      return false;
    }
    await deps.github.comment(service, team, repo, pull.number, stoppedComment(opened.workstreamId), undefined).catch((error: unknown) => {
      console.warn(`train: ${prUrl}'s stopped-order comment not posted: ${(error as Error).message}`);
    });
    const why = `Its order ${opened.workstreamId} was stopped, so it stays off the train; its label was taken off.`;
    await db.transaction(team, (tx) => wake(tx, clock, r, prRefused(prUrl, `its ${TRAIN_LABEL} label`, why, "nothing: a new PR with the label goes on the train in an order of its own")));
    return true;
  }
  try {
    const change = await enqueue(deps, service, team, r, { prUrl, workstreamId: opened.workstreamId });
    console.info(`train: a PR labelled ${TRAIN_LABEL} goes on the train under ${opened.workstreamId}: ${change.changeId} ${prUrl}`);
    return true;
  } catch (error) {
    // GitHub didn't answer ("failed"), or anything else went wrong: nothing is wrong with the PR, and a later read
    // offers it again, under the same order.
    if (!(error instanceof ToolError) || error.code === "failed") {
      warnHourly(service, `${team} ${prUrl}`, (error as Error).message, `train: ${prUrl} not offered: ${(error as Error).message}`);
      return false;
    }
    await db.transaction(team, async (tx) => {
      // An order opened for a PR the train then refused is left open by nothing: it closes now, saying why.
      if (!(await records.openFor(tx, repo, pull.number))) await closeQuietly(tx, clock, r, opened.workstreamId, `${prUrl} didn't go on the train: ${error.message}`);
      await wake(tx, clock, r, prRefused(prUrl, `its ${TRAIN_LABEL} label`, error.message, error.fix));
    });
    return true;
  }
}

/** A labelled PR's order closes once its Change ends: merged, or its PR closed (./changes.ts `update`). */
export async function closeLabelled(tx: Tx, clock: Clock, change: Change): Promise<void> {
  if (!TERMINAL_STATES.includes(change.state)) return;
  const w = await workstreamGet(tx, change.workstreamId);
  if (!w || w.state !== "open" || (!isLabelBrief(w.brief) && w.brief?.doneWhen?.[0] !== UNDO_DONE)) return;
  const why = change.state === "merged" ? `${change.prUrl} merged` : `${change.prUrl} left the train (${change.state}${change.lastError ? `: ${change.lastError}` : ""})`;
  await closeQuietly(tx, clock, w.projectRef, w.workstreamId, why);
}

/** Closes the order in a savepoint: one that can't close (another PR of it still on the train) stays open, logged. */
async function closeQuietly(tx: Tx, clock: Clock, r: ProjectRef, workstreamId: string, why: string): Promise<void> {
  await tx`savepoint label_close`;
  try {
    await closeOrder(tx, clock, r, workstreamId, why, TRAIN_BY);
    await tx`release savepoint label_close`;
  } catch (error) {
    await tx`rollback to savepoint label_close`;
    console.warn(`train: ${workstreamId}, a labelled PR's order, not closed: ${(error as Error).message}`);
  }
}

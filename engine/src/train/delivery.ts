import type { Change } from "fleetd/contracts";
import { BLOCKED_PREFIX, NEEDS_YOU_PREFIX, ROUND_LIMIT_PREFIX } from "fleetd/hub/train/notes";
import type { Clock } from "fleetd/shared/clock";
import type { Tx } from "../area.ts";
import { note } from "./note.ts";
import * as records from "./records.ts";

export type Delivery = {
  author: string;
  patchId: string;
  keys: string[];
  queued?: { request: string; keys: string[] };
  failure?: string;
};

export async function delivery(tx: Tx, change: Change): Promise<Delivery | undefined> {
  const [row] = await tx<{ receipt: Delivery }[]>`select state::jsonb as receipt from train_waits
    where change_id = ${change.changeId} and kind = 'review_partial' and head = ${change.headSha}`;
  const receipt = row?.receipt;
  return receipt && receipt.author === change.taskId && receipt.patchId === change.patchId ? receipt : undefined;
}

/** What a Change says once its writer has the blockers found so far, while another reviewer is still to report. */
export const sentEarly = (change: Change, { author, keys }: Delivery) =>
  `${BLOCKED_PREFIX}review found ${keys.length} must-fix so far at ${change.headSha.slice(0, 12)}; sent to ${author}`;

/** The queue delivered the writer's message, or gave it up (`failure`): only one delivered starts the fixing. */
export async function finishDelivery(tx: Tx, clock: Clock, request: string, failure?: string): Promise<void> {
  const changeId = /^fleetd-task:T\d+:[^:]+:review:(X\d+):/.exec(request)?.[1];
  if (!changeId) return;
  // The Change before its receipt, as the train takes them.
  const change = await records.get(tx, changeId, true);
  const [row] = await tx<{ receipt: Delivery }[]>`select state::jsonb as receipt from train_waits
    where change_id = ${changeId} and kind = 'review_partial' and state::jsonb #>> '{queued,request}' = ${request} for update`;
  const receipt = row?.receipt;
  if (!receipt?.queued) return;
  if (failure) receipt.failure = `Writer delivery failed (${failure}).`;
  else receipt.keys.push(...receipt.queued.keys);
  delete receipt.queued;
  await tx`update train_waits set state = ${JSON.stringify(receipt)} where change_id = ${changeId} and kind = 'review_partial'`;
  if (failure || change?.state !== "reviewing" || !(await delivery(tx, change))) return;
  // One that waits for a person's choice meanwhile goes on saying so.
  if (![ROUND_LIMIT_PREFIX, NEEDS_YOU_PREFIX].some((prefix) => change.lastError?.startsWith(prefix))) await note(tx, clock, changeId, sentEarly(change, receipt));
}

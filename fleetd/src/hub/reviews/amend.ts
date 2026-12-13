import type { Change, ReviewAmendInput, ReviewAmendOutput, ReviewSlot } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import { actorOf, botOf } from "../audit/record.ts";
import { auditLog } from "../audit/store.ts";
import { requireOrderAccount } from "../leads/order_account.ts";
import { administrator } from "../people/tools.ts";
import { TaskRecords } from "../tasks/records.ts";
import { trainArea } from "../train/index.ts";

function owner(hub: Hub, caller: Caller) {
  const device = caller.kind === "human" && caller.person ? hub.auth.keys.get(caller.keyId) : undefined;
  const person = device && administrator(hub, device);
  if (!device || device.revokedAt || !person || person.removedAt || person.role !== "owner" || person.personId !== caller.person?.personId) {
    throw new ToolError("forbidden", "Only a workspace owner can change reviewers from the app.");
  }
  return device;
}

function authorize(hub: Hub, caller: Caller, change: Change) {
  const source = { kind: "human" as const, caller: owner(hub, caller) };
  const funding = requireOrderAccount(hub, change.projectRef, change.workstreamId, source, undefined, "spawn");
  const writer = change.taskId && TaskRecords.get(hub.db.conn, change.taskId)?.task;
  if (writer && writer.workstreamId !== change.workstreamId) requireOrderAccount(hub, change.projectRef, writer.workstreamId, source);
  return funding;
}

export function ownerAssignment(hub: Hub, caller: Caller, change: Change) {
  try {
    authorize(hub, caller, change);
    return trainArea(hub).reviews.assignment(change);
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    return undefined;
  }
}

export async function amendReview(hub: Hub, caller: Caller, input: ReviewAmendInput): Promise<ReviewAmendOutput> {
  owner(hub, caller);
  await trainArea(hub).reviews.amend(input, change => authorize(hub, caller, change), (change, before, after, supersededChoice) => {
    const target = `${change.repo}#${change.prNumber}`;
    const label = (slots: ReviewSlot[]) => slots.map(slot => `${slot.model} (${slot.effort})`).join(", ");
    auditLog(hub).write({
      kind: "bot.settings", actor: actorOf(hub, caller), bot: botOf(hub, change.projectRef), target,
      summary: `Changed reviewers on ${target} from ${label(before)} to ${label(after)}`,
      data: { changeId: change.changeId, headSha: change.headSha, revision: input.revision, before, after, supersededChoice },
    });
  });
  return { next: "Reviewers changed. A fresh review is required." };
}

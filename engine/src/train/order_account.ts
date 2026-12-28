// Reviews may launch on one order and send fixes to a writer on another. Verify both, including for a PR
// already on the train: the caller's supplied ids alone cannot describe the stored change.
import type { Change, ModelChip, ProjectRef, Task } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { numberOf, type Tx } from "../area.ts";
import { type OrderSenders, requireOrderAccount } from "../leads/requester.ts";
import { machineLink } from "../link/rows.ts";
import { isConnectionModel } from "fleetd/shared/connections";
import { connectionRefusal } from "../projects/connections.ts";
import { pickOf, spills } from "../plugs/tasks.ts";
import { providerOfModel } from "../tasks/model_provider.ts";
import { reviewNeeds } from "../tasks/review_places.ts";
import { orderAssignment } from "../orders/workstreams.ts";
import { setup as claudeSetup, whoseForTask } from "../vault/claude_accounts.ts";
import { setup as modelSetup } from "../vault/model_accounts.ts";
import { startsOn } from "./picked.ts";
import type { Slot } from "./plan.ts";

export async function reviewPlacement(tx: Tx, change: Change, slots: Slot[]) {
  await requireReviewOrders(tx, change.projectRef, change);
  const machine = await startsOn(tx, change);
  const hosted = new Set<string>();
  let missing: string | undefined;
  // Where the bot's own computer can't run some of the reviews, fleetd's take them, if they can.
  const spill = async (assigned: Slot[]) => {
    if (machine === RUNNER_ID || !(await spills(tx)) || (await pickOf(tx)) !== "own_first") return false;
    const link = await machineLink(tx, RUNNER_ID);
    if (!link?.ready || assigned.some((slot) => reviewNeeds(slot.model, link))) return false;
    for (const slot of assigned) hosted.add(slot.model);
    return true;
  };
  for (const slot of slots.filter((s) => isConnectionModel(s.model))) {
    const refused = await connectionRefusal(tx, slot.model, machine);
    if (!refused || (!(await connectionRefusal(tx, slot.model, RUNNER_ID)) && await spill([slot]))) continue;
    missing = refused.message;
  }
  slots = slots.filter((slot) => !isConnectionModel(slot.model));
  for (const provider of new Set(slots.map((slot) => providerOfModel(slot.model)))) {
    const setup = provider ? await modelSetup(tx, provider) : await claudeSetup(tx);
    const whose = await whoseForTask(tx, setup, change.workstreamId);
    const on = setup.runsOn(whose, machine);
    if (on.kind === "refused") {
      const runner = setup.runsOn(whose, RUNNER_ID);
      if (runner.kind === "account" && await spill(slots.filter((slot) => providerOfModel(slot.model) === provider))) continue;
      missing = on.message;
    }
  }
  return { missing, hosted };
}

/**
 * A review's orders, its own and its writer's, are this bot's and runnable (`requireOrderAccount`). Each of them runs
 * on its own order's account, bound when that order was approved: nothing here reads what woke the lead.
 */
export async function requireReviewOrders(tx: Tx, r: ProjectRef, target: { workstreamId?: string; taskId?: string }, direct?: OrderSenders) {
  const orders = new Set<string>();
  if (target.workstreamId) orders.add(target.workstreamId);
  type Writer = { workstream_id: string; data: Task; chips: ModelChip[] | null };
  let writer: Writer | undefined;
  if (target.taskId) {
    [writer] = await tx<Writer[]>`select workstream_id, data, model_chips::jsonb as chips from tasks
      where machine_id = ${r.machineId} and project_id = ${r.projectId} and n = ${numberOf("T", target.taskId) ?? 0}`;
    if (!writer) throw new ToolError("not_found", `No task ${target.taskId} in this bot.`, "Call `agents`.");
    orders.add(writer.workstream_id);
  }
  let chips: ModelChip[] | undefined;
  for (const id of orders) {
    const order = await orderAssignment(tx, id);
    const w = order?.data;
    if (id === target.workstreamId) chips = order?.chips ?? undefined;
    if (!w || w.projectRef.machineId !== r.machineId || w.projectRef.projectId !== r.projectId) {
      throw new ToolError("not_found", `No workstream ${id} in this bot.`, "Use a workstream id from your digest.");
    }
    await requireOrderAccount(tx, w, direct, writer?.workstream_id === id ? writer.data : undefined);
  }
  const order = chips ?? [];
  return { order, assigned: writer && writer.workstream_id === target.workstreamId ? writer.chips ?? [] : order };
}

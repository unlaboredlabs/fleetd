// An order's agents keep the starter's accounts and memory, even when the caller can operate the bot.
// Check the source of a new instruction before handing off to the scheduler or writing a pending steer.
import type { Change, PersonRef, ProjectRef, Task } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { isHuman } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import type { CallerAgent, LeadCaller } from "../lead_calls/types.ts";
import { getOn } from "../people/store.ts";
import * as repos from "../repos/store.ts";
import { type Funding, requireSharedModel, requireSharedThread, SharedFundingRefusal } from "../tasks/funding.ts";
import { holdsPr } from "../tasks/pr.ts";
import { TaskRecords } from "../tasks/records.ts";
import { leadOrigin, type LeadOrigin } from "./inputs.ts";
import { readWorkstream } from "./records.ts";

type Source = CallerAgent | { kind: "human"; caller: Caller } | { kind: "agent"; from: Task };

export class OrderScopeRefusal extends ToolError {
  constructor(readonly order: string, message: string, fix: string) {
    super("forbidden", message, fix);
  }
}

/** The train and reviewer locks may outlast the calling turn. Capture its origin now; check the
 * actual stored order and writer selected under the lock, not a PR URL or the next turn's requester. */
export function reviewAccountGuard(hub: Hub, caller: LeadCaller) {
  const r = caller.projectRef;
  const origin = caller.agent.kind === "lead" ? leadOrigin(hub, r, caller.threadId) : undefined;
  return (change: Change) => {
    const funding = requireOrderAccount(hub, r, change.workstreamId, caller.agent, origin, "spawn");
    const writer = change.taskId && TaskRecords.get(hub.db.conn, change.taskId)?.task;
    if (writer && writer.workstreamId !== change.workstreamId) requireOrderAccount(hub, r, writer.workstreamId, caller.agent, origin);
    const retry = (model: string, previous: Funding | undefined) => {
      if (readWorkstream(hub.db.conn, change.workstreamId)?.startedBy) return previous;
      const requesters = origin?.kind === "person" ? funding : [...new Set([...(previous ?? [null]), ...(funding ?? [])])];
      const fix = "The review request is still open. Keep its assigned reviewers. Only retry on a direct request from someone authorized for this account. Don't ask anyone to repeat an instruction.";
      if (!requesters?.length || requesters.includes(null)) {
        throw new SharedFundingRefusal("forbidden", "This review retry has no verified requester for the shared account.", fix);
      }
      const repo = repos.of(hub.db.conn, r).find(repo => holdsPr(repo, change.prUrl));
      try {
        requireSharedModel(hub, requesters, model, repo?.checkout.machineId ?? r.machineId);
      } catch (error) {
        if (error instanceof SharedFundingRefusal) throw new SharedFundingRefusal(error.code, error.message, fix);
        throw error;
      }
      return requesters;
    };
    return { funding, retry };
  };
}

export function requireOrderAccount(hub: Hub, r: ProjectRef, order: string, source: Source, bound?: LeadOrigin, target?: Task | "spawn"): Funding | undefined {
  const w = readWorkstream(hub.db.conn, order);
  if (!w || w.workstreamId !== order || w.projectRef.machineId !== r.machineId || w.projectRef.projectId !== r.projectId) {
    throw new ToolError("not_found", `No workstream ${order} in this bot.`, "Use a workstream id from your digest.");
  }
  if (!w.startedBy && !target) return;
  const origin = source.kind === "lead" ? bound ?? leadOrigin(hub, r) : undefined;
  if (origin?.kind === "order" && origin.workstreamId === order) return;
  const continuation = origin?.kind === "background" && origin.continuations?.includes(order);
  const carried = continuation ? origin.funding ?? [null] : undefined;
  if (continuation && (w.startedBy || !carried?.length)) return;
  if (!w.startedBy) {
    if (source.kind !== "lead" && source.kind !== "human" && source.kind !== "person") return;
    const person = source.kind === "human" && isHuman(source.caller) ? source.caller.person : origin && "person" in origin ? origin.person : undefined;
    const funding = carried ?? [person?.personId ?? null];
    if (target && target !== "spawn") requireSharedThread(hub, funding, target);
    return funding;
  }
  const starter = w.startedBy.personId;
  let other: PersonRef | undefined;
  if (origin) {
    // The starter's own message, typed or relayed from their Share sheet or Shortcuts, runs on their account.
    if ("person" in origin && origin.person.personId === starter && active(hub, starter)) return;
    if ("person" in origin && origin.person.personId !== starter) other = origin.person;
    // A turn without the starter's own message (a notice, a reminder, a digest line) only lacks this order's
    // scope: the order is still approved and pending, so the refusal must not read as a request to resend it.
    else throw new OrderScopeRefusal(order,
      "This turn wasn't started by the order's starter or by its own update alone, so it can't use the starter's personal account.",
    continues(hub, starter, "Never ask anyone to resend it, type a set phrase or start a new order. If its starter has a real choice to make, say what is waiting and ask that in your own words."));
  } else if (source.kind === "human" && isHuman(source.caller) && source.caller.person?.personId === starter) {
    if (active(hub, starter)) return;
  } else if (source.kind === "agent") {
    const from = readWorkstream(hub.db.conn, source.from.workstreamId);
    if (from?.projectRef.machineId === r.machineId && from.projectRef.projectId === r.projectId && from.startedBy?.personId === starter) return;
  }
  if (other) {
    throw new OrderScopeRefusal(order, "This turn is another person's, not the order's starter's, so it can't use the starter's personal account.",
      continues(hub, starter, "Never ask anyone to resend it or type a set phrase. Work this person wants on their own account goes in an order they start themselves; never duplicate or reassign this one."));
  }
  throw new ToolError(
    "forbidden",
    "This order's agents run on the account of the person who started it.",
    "Ask the starter to continue it, or send a separate request in chat for a new order under your own account.",
  );
}

function active(hub: Hub, personId: string): boolean {
  const person = getOn(hub.db.conn, personId);
  return !!person && !person.removedAt;
}

/** What a lead's refused turn tells it: where the order really continues, never a resend or a duplicate order. */
function continues(hub: Hub, starter: string, then: string): string {
  if (!active(hub, starter)) return "Its starter is no longer on this workspace, so nothing continues it on their account: tell an admin it waits.";
  return `The order and its approved work stay as they are. It continues in a turn its starter's own message or the order's own update starts. ${then}`;
}

// Dispatch-bound turn-owner attribution for personal computers.
// Reads ONLY from `lead_run_inputs` + synchronized active runs (same source as `payer.ts` and `inputs.ts`),
// never from prompt text or the model's arguments.
import type { ProjectRef } from "../../shared/contracts.ts";
import {
  type PcTurnContext,
  type PcTurnInput,
  type PcTurnMessage,
  type PcTurnOrder,
  type PcTurnOwnerResult,
  resolvePersonalComputerTurnOwner,
} from "../../shared/personal_computer.ts";
import type { Hub } from "../api/hub.ts";
import { chat } from "../chat/index.ts";
import { executors } from "../executor/index.ts";
import type { LeadCaller } from "../lead_calls/types.ts";
import { type LeadInput, runInput } from "../leads/inputs.ts";
import { LeadRecords, readWorkstream, threadOf } from "../leads/records.ts";
import { getOn } from "../people/store.ts";

const sameBot = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

function mapOrder(hub: Hub, r: ProjectRef, workstreamId: string): PcTurnOrder {
  const w = readWorkstream(hub.db.conn, workstreamId);
  if (!w || w.workstreamId !== workstreamId) {
    return { workstreamId, local: false, startedByPersonId: null };
  }
  return {
    workstreamId,
    local: sameBot(w.projectRef, r),
    startedByPersonId: w.startedBy?.personId ?? null,
  };
}

function mapChatMessages(hub: Hub, r: ProjectRef, ids: readonly string[]): PcTurnMessage[] {
  const c = chat(hub);
  return ids.map((id) => {
    const m = c.byId(id);
    if (!m || m.messageId !== id || !sameBot(m.projectRef, r) || m.history || m.turnStopped || c.isHeld(m)) {
      return { author: m?.author ?? "system", invalid: true };
    }
    if (m.client === "share" || m.client === "shortcuts") {
      return { author: m.author, relayed: true };
    }
    if (m.author === "agent") {
      return { author: "agent", fromBot: true };
    }
    return {
      author: m.author,
      personId: m.person?.personId ?? null,
    };
  });
}

function mapLeadInput(hub: Hub, r: ProjectRef, input: LeadInput): PcTurnInput {
  switch (input.kind) {
    case "chat":
      return { kind: "chat", messages: mapChatMessages(hub, r, input.messageIds) };
    case "steer":
      return { kind: "steer", personId: input.personId };
    case "wake":
      return { kind: "wake", personId: input.personId };
    case "order":
      return { kind: "order", order: mapOrder(hub, r, input.workstreamId) };
    case "background":
      return {
        kind: "background",
        continuations: (input.continuations ?? []).map((id) => mapOrder(hub, r, id)),
      };
    case "unknown":
      return { kind: "unknown" };
  }
}

/** Builds the pure turn-ownership context from the workspace's bound dispatch records. */
export function buildPersonalComputerTurnContext(hub: Hub, caller: LeadCaller): PcTurnContext {
  const isActiveMember = (personId: string) => {
    const person = getOn(hub.db.conn, personId);
    return person !== undefined && person.removedAt === undefined;
  };
  if (caller.agent.kind !== "lead") {
    return { callerKind: caller.agent.kind, synchronized: false, inputs: [], isActiveMember };
  }
  const r = caller.projectRef;
  const records = new LeadRecords(hub.db);
  if (records.handingOff(r)) {
    return { callerKind: "lead", synchronized: false, inputs: [], isActiveMember };
  }
  const lead = records.leadGet(r);
  if (!lead || lead.removed || (caller.threadId !== undefined && caller.threadId !== lead.threadId)) {
    return { callerKind: "lead", synchronized: false, inputs: [], isActiveMember };
  }
  const thread = threadOf(lead);
  const active = executors(hub).synchronizedThread(thread);
  const runs = active?.turnRunIds;
  if (!active?.activeRunId || !runs?.length || !runs.includes(active.activeRunId)) {
    return { callerKind: "lead", synchronized: false, inputs: [], isActiveMember };
  }
  const mapped: PcTurnInput[] = [];
  for (const runId of runs) {
    const raw = runInput(hub, r, thread, runId);
    if (!raw) {
      return { callerKind: "lead", synchronized: false, inputs: [], isActiveMember };
    }
    mapped.push(mapLeadInput(hub, r, raw));
  }
  return { callerKind: "lead", synchronized: true, inputs: mapped, isActiveMember };
}

/** Resolves which active person (if any) owns the lead's current turn, using only dispatch-bound inputs. */
export function personalComputerTurnOwner(hub: Hub, caller: LeadCaller): PcTurnOwnerResult {
  return resolvePersonalComputerTurnOwner(buildPersonalComputerTurnContext(hub, caller));
}

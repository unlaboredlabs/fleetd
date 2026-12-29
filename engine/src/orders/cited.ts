import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { ToolError } from "fleetd/shared/errors";
import type { Tx } from "../area.ts";
import { byId, isHeld } from "../chat/messages.ts";
import { getPerson, refOf } from "../people/store.ts";

const ORDER_FIX = "Give the id of the person's own message that asked for this or said yes to it, or leave requestedBy out for work no person asked for.";

export async function citedRequest(tx: Tx, caller: LeadCaller, id: string, fix = ORDER_FIX) {
  if (caller.agent.kind !== "lead") throw new ToolError("forbidden", "Only the lead can cite a message in its chat.");
  const refused = (why: string) => new ToolError("invalid", `requestedBy ${id} ${why}.`, fix);
  const message = await byId(tx, id);
  if (!message || message.messageId !== id || message.projectRef.machineId !== caller.projectRef.machineId || message.projectRef.projectId !== caller.projectRef.projectId) throw refused("is no message in this bot's chat");
  if (message.author !== "human" || !message.person) throw refused("isn't a person's message");
  if (message.history || message.turnStopped || await isHeld(tx, message)) throw refused("was not delivered to you as the person's ask");
  const person = await getPerson(tx, message.person.personId);
  if (!person || person.removedAt) throw refused("is from someone no longer on this workspace");
  return { startedBy: refOf(person), requestedBy: id, requestedAt: message.createdAt, chips: message.chips };
}

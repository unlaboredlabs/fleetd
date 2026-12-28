// Who asked for an order the lead opens (`brief` with `requestedBy`): the author of the person's own chat message the
// lead names, looked up in this bot's chat. It holds whenever that message was sent and whatever else entered the turn
// the lead briefs in: no receipt of the current turn is read. The order then runs on that person's accounts.
import type { ChatMessage, PersonRef, ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { chat } from "../chat/index.ts";
import { getOn, refOf } from "../people/store.ts";

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

const ORDER_FIX = "Give the id of the person's own message that asked for this or said yes to it, or leave requestedBy out for work no person asked for.";

/** The person behind message `id` of bot `r` and the message, or a refusal saying what to give instead (`fix`). */
export function askedBy(hub: Hub, r: ProjectRef, id: string, fix = ORDER_FIX): { person: PersonRef; message: ChatMessage } {
  const c = chat(hub);
  const m = c.byId(id);
  const refused = (why: string) => new ToolError("invalid", `requestedBy ${id} ${why}.`, fix);
  if (!m || m.messageId !== id || !same(m.projectRef, r)) throw refused("is no message in this bot's chat");
  if (m.author !== "human" || !m.person) throw refused("isn't a person's message");
  // Imported history, a message held back, or one whose turn the person stopped is not their ask.
  if (m.history || m.turnStopped || c.isHeld(m)) throw refused("was not delivered to you as the person's ask");
  const p = getOn(hub.db.conn, m.person.personId);
  if (!p || p.removedAt) throw refused("is from someone no longer on this workspace");
  return { person: refOf(p), message: m };
}

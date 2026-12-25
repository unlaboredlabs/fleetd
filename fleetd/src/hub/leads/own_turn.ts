// A person's message may join background work that is running (shared/lead_groups.ts), so it is answered at the turn's
// next step. Such a turn acts for nobody (`inputOrigin`): the wake's work never gets the person's permissions, nor the
// message the wake's. Most messages need neither. One that does gets a turn of its own right after, which is theirs
// alone: the call is refused with what happens next, and the person never has to send it again.
import type { PersonRef, ProjectRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { ownLine } from "../chat/resend.ts";
import { sendRunId } from "../executor/ids.ts";
import { writeQueue } from "../queue/index.ts";
import { bindInput, chatInput, joinedPerson } from "./inputs.ts";
import { LeadRecords, threadOf } from "./records.ts";

/**
 * For a call only a person's own word allows: when exactly one person's messages joined the lead's background turn,
 * queues their own turn (once for the same messages) and returns the refusal that says so. Undefined in any other turn,
 * or when their word wouldn't allow it either (`may`): the caller's own refusal stands.
 */
export function ownTurn(hub: Hub, r: ProjectRef, threadId?: string, may: (person: PersonRef) => boolean = () => true): ToolError | undefined {
  const joined = joinedPerson(hub, r, threadId);
  const lead = joined && new LeadRecords(hub.db).leadGet(r);
  if (!lead || !may(joined.person)) return undefined;
  const thread = threadOf(lead);
  const request = `chat:${joined.messages.at(-1)!.messageId}:again:own`;
  bindInput(hub, r, thread, sendRunId(thread, request), chatInput(...joined.messages));
  // Durable at once, and plain: it waits for this turn's end instead of joining it.
  writeQueue(hub).firstTurn(thread, ownLine(joined.messages), request);
  const name = joined.person.name;
  return new ToolError(
    "forbidden",
    `This turn began as background work, so nothing in it acts for ${name}.`,
    `${name}'s message gets a turn of its own right after this one: answer now what you can, end this turn, and do this there. Never ask them to send it again.`,
  );
}

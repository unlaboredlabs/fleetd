// A person's message may join background work that is running (shared/lead_groups.ts), so it is answered at the turn's
// next step. Such a turn acts for nobody (`inputOrigin`): the wake's work never gets the person's permissions, nor the
// message the wake's. Most messages need neither. One that does gets a turn of its own right after, which is theirs
// alone: the call is refused with what happens next, and the person never has to send it again.
import type { PersonRef, ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { type RunInfo, runActive } from "../../shared/sessions.ts";
import type { Hub } from "../api/hub.ts";
import { turnDismissed } from "../chat/answers.ts";
import { chat } from "../chat/index.ts";
import { ownLine } from "../chat/resend.ts";
import { sendRunId } from "../executor/ids.ts";
import { writeQueue } from "../queue/index.ts";
import { bindInput, chatInput, joinedPerson, moveInput, runInput } from "./inputs.ts";
import { LeadRecords, threadOf } from "./records.ts";

/** One cut off goes again as its next try: a computer runs each request once, so the same one would never run there again. */
const ownRequest = (messageId: string, tries = 1) => `chat:${messageId}:again:own${tries > 1 ? `:${tries}` : ""}`;
const MAX_TRIES = 20;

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
  const request = ownRequest(joined.messages.at(-1)!.messageId);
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

type Write = { write_id: number; client_request_id: string; message: string; sent_ms: number | null };
const ownWrites = (hub: Hub, thread: ThreadRef): Write[] =>
  hub.db.all<Write>(
    "SELECT write_id, client_request_id, message, sent_ms FROM queued_writes WHERE machine_id = ? AND thread_id = ? AND client_request_id LIKE 'chat:%:again:own%' ORDER BY write_id",
    [thread.machineId, thread.threadId],
  );
const drop = (hub: Hub, write: Write) => hub.db.conn.query("DELETE FROM queued_writes WHERE write_id = ?").run(write.write_id);
const messagesOf = (hub: Hub, r: ProjectRef, thread: ThreadRef, runId: string): string[] => {
  const input = runInput(hub, r, thread, runId);
  return input?.kind === "chat" ? input.messageIds : [];
};

/** The messages whose own turn waits in the lead's queue: that turn takes them, so no recovery or recap asks for them too. */
export function ownWaiting(hub: Hub, r: ProjectRef, thread: ThreadRef): Set<string> {
  const waiting = ownWrites(hub, thread).filter((write) => write.sent_ms === null);
  return new Set(waiting.flatMap((write) => messagesOf(hub, r, thread, sendRunId(thread, write.client_request_id))));
}

/**
 * The lead's session was stopped to be replaced: the own turns it had taken and not finished go back to its queue, for
 * the new session (`ownFollows`), or for this one when the replacement is called off. `before`: its runs as the stop went
 * out, so one that had ended by then, by the person's Stop too, stays ended. `after`: its runs once stopped, with one that
 * reached it in between. Returns the runs whose request waits again, from an earlier try of the replacement too.
 */
export function ownAgain(hub: Hub, r: ProjectRef, thread: ThreadRef, before: RunInfo[], after: RunInfo[]): Set<string> {
  // Each run's message, and the messages whose request waits again: every try of one, not the last alone, is covered by it.
  const asked = new Map<string, string>();
  const waits = new Set<string>();
  const sent = new Map(ownWrites(hub, thread).filter((write) => write.sent_ms !== null).map((write) => [sendRunId(thread, write.client_request_id), write]));
  const ended = new Set([...before.filter((run) => !runActive(run.status)), ...after.filter((run) => run.status === "completed" || run.status === "failed")].map((run) => run.id));
  // One only `after` has was cut off by this stop when no turn completed since.
  const completed = Math.max(0, ...after.filter((run) => run.status === "completed").map((run) => run.ordinal));
  const reached = after.filter((run) => run.ordinal > completed);
  const waiting = new Set(ownWrites(hub, thread).filter((write) => write.sent_ms === null).map((write) => write.client_request_id));
  hub.db.transaction(() => {
    for (const runId of new Set([...before.map((run) => run.id), ...sent.keys(), ...reached.map((run) => run.id)])) {
      const messages = messagesOf(hub, r, thread, runId).flatMap((id) => chat(hub).byId(id) ?? []);
      const last = messages.at(-1);
      if (!last) continue;
      let tries = 1;
      while (tries <= MAX_TRIES && runId !== sendRunId(thread, ownRequest(last.messageId, tries))) tries += 1;
      if (tries > MAX_TRIES) continue;
      asked.set(runId, last.messageId);
      const write = sent.get(runId);
      if (write) drop(hub, write);
      const next = ownRequest(last.messageId, tries + 1);
      if (waiting.has(next)) waits.add(last.messageId);
      // Its next try ran already: that one is the request now.
      if (ended.has(runId) || waiting.has(next) || runInput(hub, r, thread, sendRunId(thread, next)) || messages.every(turnDismissed)) continue;
      bindInput(hub, r, thread, sendRunId(thread, next), chatInput(...messages));
      writeQueue(hub).firstTurn(thread, ownLine(messages), next);
      waits.add(last.messageId);
    }
  });
  return new Set([...asked].filter(([, messageId]) => waits.has(messageId)).map(([runId]) => runId));
}

/** The own turns still in the replaced session's queue go to the new one, still their person's, after whatever else it
 * starts with. Runs in the transaction that puts the new session in place; true when one went. */
export function ownFollows(hub: Hub, r: ProjectRef, from: ThreadRef, to: ThreadRef): boolean {
  const waiting = ownWrites(hub, from).filter((write) => write.sent_ms === null);
  for (const write of waiting) {
    drop(hub, write);
    moveInput(hub, r, from, sendRunId(from, write.client_request_id), to, sendRunId(to, write.client_request_id));
    writeQueue(hub).firstTurn(to, write.message, write.client_request_id);
  }
  return waiting.length > 0;
}

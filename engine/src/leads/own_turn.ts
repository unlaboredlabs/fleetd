// A person's message may join background work that is running (fleetd's shared/lead_groups.ts), so it is answered at the
// turn's next step. Such a turn acts for nobody (./requester.ts): the wake's work never gets the person's permissions,
// nor the message the wake's. Most messages need neither. One that does gets a turn of its own right after, which is
// theirs alone: the call is refused with what happens next, and the person never has to send it again (the hub's
// leads/own_turn.ts).
import type { ChatMessage, PersonRef, ProjectRef, ThreadRef } from "fleetd/contracts";
import { ownLine } from "fleetd/hub/chat/resend";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { RunInfo } from "fleetd/shared/sessions";
import type { Service, Tx } from "../area.ts";
import { stoppedAfter } from "../chat/activity.ts";
import { computerRuns } from "../plugs.ts";
import { sendRunId } from "../tasks/executor/run_id.ts";
import { machineBack, send as queueSend } from "../tasks/queue/index.ts";
import { bindSend, chatOrigin, joinedPerson, type Origin, ownRequestId } from "./requester.ts";

/** A call refused in this turn whose person gets a turn of their own. Its call's transaction ends with it, so the turn
 * is queued after (`queueOwnTurn`). */
export class OwnTurn extends ToolError {
  constructor(readonly messages: ChatMessage[], person: PersonRef) {
    super(
      "forbidden",
      `This turn began as background work, so nothing in it acts for ${person.name}.`,
      `${person.name}'s message gets a turn of its own right after this one: answer now what you can, end this turn, and do this there. Never ask them to send it again.`,
    );
  }
}

/**
 * The refusal of a call only a person's own word allows, when exactly one person's messages joined the lead's
 * background turn. Undefined in any other turn, or when their word wouldn't allow it either (`may`): the caller's own
 * refusal stands.
 */
export async function ownTurn(tx: Tx, caller: LeadCaller, may: (person: PersonRef) => Promise<boolean> = async () => true): Promise<OwnTurn | undefined> {
  const joined = await joinedPerson(tx, caller);
  return joined && (await may(joined.person)) ? new OwnTurn(joined.messages, joined.person) : undefined;
}

/** Queues the turn `refused` promised, once for the same messages. Plain: it waits for the running turn's end. */
export async function queueOwnTurn(service: Service, team: string, caller: LeadCaller, refused: OwnTurn): Promise<void> {
  const { projectRef: r } = caller;
  // Loaded when called: the wakes import chat, which imports this.
  const { leadGet, threadOf } = await import("./lead_wakes.ts");
  await service.db.transaction(team, async (tx) => {
    const lead = await leadGet(tx, r, "share");
    if (!lead || lead.threadId !== caller.threadId) return;
    const thread = threadOf(lead);
    const request = ownRequestId(refused.messages.at(-1)!.messageId);
    await queueSend({ tx, clock: service.clock }, thread, ownLine(refused.messages), request);
    await bindSend(tx, r, thread, request, chatOrigin(r, refused.messages));
  });
}

const messagesOf = (tx: Tx, r: ProjectRef, runs: string[]) => tx<{ run_id: string; ids: string[] }[]>`
  select run_id, input::jsonb -> 'messageIds' as ids from lead_run_inputs where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and run_id = any(${tx.array(runs, "text")}) and input::jsonb ->> 'kind' = 'chat'`;

/** The messages whose person's own turn is still in the queue. That turn brings them to whatever session the lead has
 * then, so no start hands them on as unanswered too.
 * Only what the asker sees: of these only the bot's own are kept, which whoever asks for it sees. */
export async function ownWaiting(tx: Tx, r: ProjectRef, only = tx``): Promise<Set<string>> {
  const writes = await tx<{ machine: string; thread: string; request: string }[]>`select machine_id as machine, thread_id as thread, client_request_id as request
    from queued_writes where starts_with(client_request_id, ${ownRequestId("")}) ${only}`;
  if (!writes.length) return new Set();
  const runs = writes.map((w) => sendRunId({ machineId: w.machine, threadId: w.thread }, w.request));
  return new Set((await messagesOf(tx, r, runs)).flatMap(({ ids }) => ids));
}

/** The own turns still queued for a session that was replaced, for the one that took its place. */
export async function ownFollows(tx: Tx, clock: Clock, r: ProjectRef, from: ThreadRef, to: ThreadRef): Promise<void> {
  const moved = await tx<{ request: string }[]>`update queued_writes set machine_id = ${to.machineId}, thread_id = ${to.threadId}, sending_ms = null, expires_ms = greatest(expires_ms, ${clock.now() + 60_000})
    where machine_id = ${from.machineId} and thread_id = ${from.threadId} and sent_ms is null and starts_with(client_request_id, ${ownRequestId("")}) returning client_request_id as request`;
  for (const { request } of moved) {
    const [bound] = await tx<{ origin: Origin }[]>`select input::jsonb as origin from lead_run_inputs where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and run_id = ${sendRunId(from, request)}`;
    if (bound) await bindSend(tx, r, to, request, bound.origin);
  }
  if (moved.length) await machineBack(tx, to.machineId);
}

/** The runs a session has not finished. Not one that a completed turn came after: that is past. Told by when that turn
 * started, not by their order (a message sent later may have joined a turn that ran before) nor by when it ended: a stop
 * withdraws what waits behind a turn before that turn ends. */
function unfinished(runs: RunInfo[]): string[] {
  const later = runs.reduce((last, run) => (run.status === "completed" && run.startedAt !== undefined ? Math.max(last, Date.parse(run.startedAt)) : last), 0);
  return runs.filter((run) => run.status !== "completed" && run.status !== "failed" && !run.supersededBy && !(run.endedAt !== undefined && Date.parse(run.endedAt) < later)).map((run) => run.id);
}

/**
 * The runs of a session a start replaces without stopping it first, as they are in this transaction. None on a person's
 * own machine: what it is still doing isn't known for sure here, and a request it finished must not run again. What it
 * was sent stays with it, and only what wasn't goes to the next session (`ownFollows`).
 */
export async function runsNow(tx: Tx, thread: ThreadRef): Promise<RunInfo[]> {
  if (thread.machineId !== RUNNER_ID) return [];
  return (await tx<{ info: RunInfo }[]>`select info from ${computerRuns(tx)} r where session_id = ${thread.threadId}`).map((row) => row.info);
}

/** The messages whose person's own turn goes on in the session that replaces the lead's `thread`, so its start doesn't
 * hand them on as unanswered too: those still in the queue, and those taken and not finished (`ownAgain`). */
export async function ownNext(tx: Tx, r: ProjectRef, thread: ThreadRef): Promise<Set<string>> {
  // The rows are locked: a send under way is seen as sent, and none starts while the lead does (`scheduleSend`).
  if (thread.machineId !== RUNNER_ID) return ownWaiting(tx, r, tx`and machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and sent_ms is null for update`);
  const taken = await messagesOf(tx, r, unfinished(await runsNow(tx, thread)));
  return new Set([...(await ownWaiting(tx, r)), ...taken.filter(({ run_id, ids }) => sendRunId(thread, ownRequestId(ids.at(-1) ?? "")) === run_id).flatMap(({ ids }) => ids)]);
}

/** The own turns a session that is being replaced had taken and didn't finish, back in the queue, which moves to the
 * next session. Not one whose turn failed, was taken over or is over by a person's Stop. Whether there was one. */
export async function ownAgain(tx: Tx, clock: Clock, r: ProjectRef, thread: ThreadRef, runs: RunInfo[]): Promise<boolean> {
  const cut = unfinished(runs);
  let again = false;
  if (!cut.length) return again;
  for (const { run_id, ids } of await messagesOf(tx, r, cut)) {
    const request = ownRequestId(ids.at(-1) ?? "");
    if (sendRunId(thread, request) !== run_id) continue;
    const messages = (await tx<{ data: ChatMessage }[]>`select data from chat_messages c where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and data ->> 'messageId' = any(${tx.array(ids, "text")}) and not ${stoppedAfter(tx)} order by seq`).map((row) => row.data);
    if (messages.length !== ids.length) continue;
    await tx`delete from queued_writes where client_request_id = ${request} and sent_ms is not null`;
    await queueSend({ tx, clock }, thread, ownLine(messages), request);
    again = true;
  }
  return again;
}

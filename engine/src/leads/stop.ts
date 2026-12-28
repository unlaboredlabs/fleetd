// What a person's Stop does to the lead's turn and to what waited for it (the hub's chat/flow.ts `stopLead`), for
// chat's `leads.stop` seam (./chat.ts): the lead's machine is asked at once, never through a job behind the team's
// others, and the lead counts as stopped only when it said so.
//
// What the presser asked is over (`turnStopped`). What others asked goes on: what the Stop cut or left waiting of
// theirs is asked again, one person's a turn. A presser with no person of their own, or alone in the team, stops all.
//
// A Stop nobody confirmed is kept with its own line (`MISSED`): the lead's turn ending stopped later finishes it as if
// it had been in time (`lateStop`); ending any other way, or the next Stop, drops it.
import type { ChatMessage, HubEvent, ProjectRef, ThreadRef } from "fleetd/contracts";
import { ExecutorError } from "fleetd/hub/executor/error";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { failure, type Run, type Service, type Tx } from "../area.ts";
import { recordStop, told } from "../chat/flow.ts";
import { setHeld, setTurnStopped } from "../chat/messages.ts";
import { ports as chatPorts, type Presser, type Stopped } from "../chat/ports.ts";
import { computerRuns } from "../plugs.ts";
import { executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";
import { sendRunId } from "../tasks/executor/sessions.ts";
import { chatRequestId, withdrawUnsent } from "../tasks/queue/index.ts";
import { openQuestions } from "./fresh.ts";
import { leadThread } from "./lead_wakes.ts";
import { ownWaiting } from "./own_turn.ts";
import { replay } from "./recovery.ts";
import { askLine, heldTurns } from "./unanswered.ts";

/** A Stop as it was pressed: the lead's thread, and where the events and the chat stood. */
export type Press = { thread: ThreadRef; seq: number; upTo: number; by: Presser };

/** The `source` of the line of the project's one Stop that its lead's machine didn't confirm. */
const MISSED = "stop_missed";

/** The person whose requests a Stop by `by` ends; undefined when it ends everyone's. */
export async function onlyOf(tx: Tx, by: Presser): Promise<string | undefined> {
  if (!by.person) return undefined;
  const [other] = await tx`select 1 from people where removed_ms is null and person_id <> ${by.person.personId} limit 1`;
  return other && by.person.personId;
}
export const ownOf = (only: string | undefined) => (m: ChatMessage) => only === undefined || m.person?.personId === only;

export async function pressed(tx: Tx, r: ProjectRef, thread: ThreadRef, by: Presser): Promise<Press> {
  const [upTo] = await tx<{ seq: string | null }[]>`select max(seq) as seq from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return { thread, seq: await head(tx), upTo: Number(upTo?.seq ?? 0), by };
}

/** The runs of a session on fleetd's computers still to end, in their order. */
const openRuns = async (tx: Tx, sessionId: string) =>
  (await tx<{ id: string }[]>`select info ->> 'id' as id from ${computerRuns(tx)} r where session_id = ${sessionId}
    and info ->> 'status' in ('queued', 'starting', 'running', 'waiting') order by (info ->> 'ordinal')::int`).map((row) => row.id);

const head = async (tx: Tx) => Number((await tx<{ value: string }[]>`select value from counters where name = 'events'`)[0]?.value ?? 0);

/** Asks the lead's machine to end its turn, with no transaction held; false when it didn't say it did. */
export async function interruptLead(service: Service, team: string, thread: ThreadRef): Promise<boolean> {
  try {
    await executors(service).call(team, thread.machineId, "interrupt", { op: "interrupt", sessionId: thread.threadId, reason: "stopped by the person" }, READ_TIMEOUT_MS);
    return true;
  } catch (error) {
    // A machine that doesn't know the session runs nothing of it.
    if (error instanceof ExecutorError && error.kind === "thread_not_found") return true;
    console.warn(`stop: a lead was not interrupted: ${failure(error)}`);
    return false;
  }
}

/** The lead's turn ended stopped since the press: the machine's answer was lost, not the stop. */
export async function endedStopped(tx: Tx, press: Press): Promise<boolean> {
  return (await tx`select 1 from events where machine_id = ${press.thread.machineId} and thread_id = ${press.thread.threadId}
    and seq > ${press.seq} and type = 'thread.interrupted' limit 1`).length > 0;
}

/** The Stop ended the lead's turn: what its presser had asked by then is over, and what is left open is asked again. */
export async function finishStop(run: Run, r: ProjectRef, press: Press, late = false): Promise<void> {
  const { tx } = run;
  await endAsked(run, r, press);
  // The ask an earlier turn's end queued is made below, if its message is still open.
  await tx`delete from lead_unanswered where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  await tx`delete from lead_triggers where machine_id = ${r.machineId} and project_id = ${r.projectId} and trigger ->> 'line' = 'unanswered'`;
  await askAgain(run, r, press, late);
}

/**
 * Ends what the Stop's presser had asked by then, and takes back what of it still waits for the lead; false when there
 * was none. `idle`: with no turn under way, only what still waits ends.
 */
export async function endAsked({ tx, clock }: Run, r: ProjectRef, press: Press, idle = false): Promise<boolean> {
  const { thread } = press;
  const own = ownOf(await onlyOf(tx, press.by));
  const queued = new Map((await requests(tx, thread)).map((request) => [sendRunId(thread, request), request]));
  const about = await tx<{ run_id: string; ids: string[] }[]>`select run_id, coalesce(input::jsonb -> 'asked', '[]'::jsonb) || coalesce(input::jsonb -> 'messageIds', '[]'::jsonb) as ids from lead_run_inputs
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and run_id = any(${tx.array([...queued.keys()], "text")})`;
  // Answered already, but for what waits for their person's own turn (./own_turn.ts).
  const owed = await ownWaiting(tx, r);
  const waiting = await tx<{ data: ChatMessage; held: string }[]>`select data, held from chat_messages c
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and seq <= ${press.upTo} and data ->> 'author' = 'human' and data -> 'history' is null
      and (held = 1 or data ->> 'messageId' = any(${tx.array([...(await openQuestions(tx, r)), ...owed], "text")})
        or exists (select 1 from queued_writes q where q.client_request_id = ${chatRequestId("")} || (c.data ->> 'messageId'))) order by seq`;
  const mine = waiting.filter(({ data }) => own(data));
  const asked = new Set(mine.map(({ data }) => data.messageId));
  // Any other turn still waiting that is about them alone (an earlier Stop's or cut's, `replay`) is over with them.
  const theirs = about.filter(({ ids }) => ids.length > 0 && ids.every((id) => asked.has(id)));
  await withdrawUnsent(tx, clock, thread, [...new Set([...[...asked].map(chatRequestId), ...theirs.map(({ run_id }) => queued.get(run_id)!)])]);
  const waits = new Set(theirs.flatMap(({ ids }) => ids));
  const over = mine.filter(({ data, held }) => !idle || Number(held) === 1 || queued.has(sendRunId(thread, chatRequestId(data.messageId))) || waits.has(data.messageId));
  for (const { data, held } of over) {
    if (Number(held) === 1) await setHeld(tx, data, false);
    await setTurnStopped(tx, clock, data.messageId);
  }
  return over.length > 0;
}

const requests = async (tx: Tx, thread: ThreadRef) =>
  (await tx<{ request: string }[]>`select client_request_id as request from queued_writes where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}`).map((row) => row.request);

/** Each message left open that nothing takes to the lead by itself any more goes to it again, one person's in a turn, once. */
async function askAgain(run: Run, r: ProjectRef, press: Press, late: boolean): Promise<void> {
  const { tx } = run;
  const { thread } = press;
  const now = await leadThread(tx, r);
  // A lead started anew since took them along (./fresh.ts).
  if (now?.threadId !== thread.threadId || now.machineId !== thread.machineId) return;
  const open = await openQuestions(tx, r);
  if (!open.length) return;
  const hosted = thread.machineId === RUNNER_ID;
  // Waiting in the queue, or a run that is still to end: that turn answers them.
  const coming = [...(await requests(tx, thread)).map((request) => sendRunId(thread, request)), ...(hosted ? await openRuns(tx, thread.threadId) : [])];
  const going = await heldTurns(tx, r, open, thread, { interrupted: coming });
  // A linked machine that was only just told may still start one written since the press: it is that turn's.
  const rows = await tx<{ data: ChatMessage }[]>`select data from chat_messages c
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and data ->> 'messageId' = any(${tx.array(open, "text")})
      ${hosted || late ? tx`` : tx`and seq <= ${press.upTo}`}
      and not (data -> 'mentionFrom' is null and jsonb_array_length(coalesce(data -> 'mentions', '[]'::jsonb)) > 0)
      and not exists (select 1 from chat_activity a where a.machine_id = c.machine_id and a.project_id = c.project_id and a.source = 'unanswered:' || (c.data ->> 'messageId'))
    order by seq`;
  const left = rows.map((row) => row.data);
  for (const messages of Map.groupBy(left.filter((m) => !going.has(m.messageId)), (m) => m.person?.personId).values()) {
    await replay(run, r, thread, messages, `stop:${press.seq}:${messages[0]!.messageId}`, messages.map(askLine).join("\n"));
  }
  // A turn that ends without words for the newest says so in the chat, as any does (./unanswered.ts): asked already, or not yet (negative).
  const newest = left.at(-1);
  if (newest) await tx`insert into lead_unanswered (machine_id, project_id, message_id, seq)
    values (${r.machineId}, ${r.projectId}, ${newest.messageId}, ${going.has(newest.messageId) ? -(await head(tx)) : await head(tx)})`;
}

const forgetMissed = (tx: Tx, r: ProjectRef) => tx`update chat_activity set source = null where machine_id = ${r.machineId} and project_id = ${r.projectId} and source = ${MISSED}`;

/** Writes what a Stop came to (`said`), and keeps one its machine didn't confirm for the turn's end (`lateStop`). */
export async function settleStop(tx: Tx, r: ProjectRef, press: Press | undefined, stopped: Stopped, said: (tx: Tx, stopped: Stopped, source?: string) => Promise<void>): Promise<void> {
  await forgetMissed(tx, r);
  const missed = stopped.lead === undefined && press;
  await said(tx, stopped, missed ? MISSED : undefined);
  if (missed) await tx`update chat_activity set data = data || ${{ missed: press }}::jsonb where machine_id = ${r.machineId} and project_id = ${r.projectId} and source = ${MISSED}`;
}

/** A turn of the lead's ended (./follow.ts): a Stop its machine was late to take is done now, one it never took is over. */
export async function lateStop(run: Run, r: ProjectRef, event: HubEvent): Promise<void> {
  const { tx, clock, service } = run;
  const [row] = await tx<{ press: Press | null }[]>`select data -> 'missed' as press from chat_activity
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and source = ${MISSED}`;
  if (!row?.press || row.press.thread.threadId !== event.threadId || row.press.thread.machineId !== event.machineId || event.seq <= row.press.seq) return;
  await forgetMissed(tx, r);
  if (event.type !== "thread.interrupted") return;
  await finishStop(run, r, row.press, true);
  await recordStop(tx, clock, r, row.press.by, { lead: true, orders: 0, cancelled: 0, left: 0, offTrain: [], only: await onlyOf(tx, row.press.by) });
  await told(tx, clock, chatPorts(service), r);
}

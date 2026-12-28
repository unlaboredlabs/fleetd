// A person's message whose lead turn ended with nothing for them: no text, or a reply that ends with `(quiet)` (the
// hub's chat/unanswered.ts). Without a follow-up, a turn that only runs a tool and ends quiet leaves the person
// waiting with no reply. As a completed turn's replies land (./mirror.ts), a
// person's message written since the lead's thread last ended that no lead message follows wakes the lead once to
// answer it; if that turn leaves it unanswered too, a plain line says so in the chat. Never more: one ask per message,
// kept as a row (`lead_unanswered`) since any instance may run the next mirror. A turn the person's message didn't come
// into (a wake: an agent's result, an event, an automation) keeps `(quiet)` as silence: the person's last message is
// then older than the thread's last end, or answered. System lines (a repo removed, a memory saved) are no answer.
import type { ProjectRef, ThreadRef } from "fleetd/contracts";
import { runActive, type RunInfo } from "fleetd/shared/sessions";
import type { DeathKind } from "fleetd/hub/leads/cut_off";
import { uuidFrom } from "fleetd/hub/executor/ids";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { oneLine } from "fleetd/hub/leads/text";
import type { Clock } from "fleetd/shared/clock";
import type { Tx } from "../area.ts";
import { recordActivity } from "../chat/activity.ts";
import { setTurnFailed } from "../chat/messages.ts";
import { computerRuns } from "../plugs.ts";
import { capacityMoves } from "../plugs/leads.ts";
import { sendRunId } from "../tasks/executor/run_id.ts";
import { chatRequestId } from "../tasks/queue/index.ts";
import { wakeLead } from "./lead_wakes.ts";
import { movedSession } from "./failover.ts";
import { predecessors } from "./requester.ts";
import { recoveryLine, recoveryPending, recoveryQuestions, REPLAY, stoppedSince } from "./recovery.ts";
import { openQuestions } from "./fresh.ts";
import { ownRequestId } from "./requester.ts";

/**
 * A lead message answers the person's message `id` when it has words, is final and is no card (an approval, a question,
 * a vault import: fleetd's chat/answers.ts `answering`), unless it names the messages it answers (`addressed`,
 * ../chat/whom.ts; a check-in offer names none) and `id` isn't one: a reply to an earlier question never counts for a
 * newer one (fleetd's chat/answers.ts `replyAnswers`).
 */
export const answers = (tx: Tx, id: string | Bun.SQL.Query<unknown>) => tx`(${answering(tx)} and (not (data ? 'addressed') or data -> 'addressed' ? ${id}))`;

/** A lead message that answers someone at all: final, with words, no card (fleetd's chat/answers.ts `answering`). */
export const answering = (tx: Tx) =>
  tx`(coalesce(data -> 'item', 'null'::jsonb) = 'null'::jsonb and coalesce(data -> 'vaultImport', 'null'::jsonb) = 'null'::jsonb
    and coalesce(data ->> 'state', 'final') <> 'streaming' and btrim(coalesce(data ->> 'text', '')) <> '')`;

/** The message's own write, or its person's own turn (./own_turn.ts), still waits in the lead's queue: the turn that
 * takes it answers it, so nothing asks yet. */
async function queued(tx: Tx, id: string): Promise<boolean> {
  const [row] = await tx`select 1 from queued_writes where client_request_id in (${chatRequestId(id)}, ${ownRequestId(id)}) limit 1`;
  return row !== undefined;
}

/** Completed end `e`'s own check (./mirror.ts) is still to come: the follower, which queues it, isn't past `e` yet, or the
 * check waits or is tried again. A mirror's end takes its job, so past the follower with no job left it is over. */
const unchecked = (tx: Tx) => tx`(e.type = 'thread.completed' and (not exists (select 1 from lead_follow where cursor >= e.seq)
  or exists (select 1 from jobs where kind in ('leads.mirror', 'leads.recovery_mirror') and data #>> '{ended,seq}' = e.seq::text)))`;

/**
 * The message `id`, or its person's own turn (./own_turn.ts), reached the lead's thread only after event `seq`, an end
 * this check may read late: the turn that took it answers it, or its own end sees to it. Its start needn't be logged
 * yet, so the thread may still look idle. This end asks itself when that turn had ended by `seq` (its delivery was
 * confirmed late), or completed since and its own check is over: that one, before this one, left the message to this end.
 */
async function takenSince(tx: Tx, thread: ThreadRef, id: string, seq: number): Promise<boolean> {
  const [row] = await tx`select 1 from events d where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and seq > ${seq}
    and type = 'write.delivered' and data #>> '{data,clientRequestId}' in (${chatRequestId(id)}, ${ownRequestId(id)}) and data #>> '{data,runId}' is not null
    and not exists (select 1 from events e where e.machine_id = d.machine_id and e.thread_id = d.thread_id
      and e.type in ('thread.completed', 'thread.failed', 'thread.interrupted') and e.data #>> '{data,runId}' = d.data #>> '{data,runId}'
      and (e.seq <= ${seq} or (e.type = 'thread.completed' and not ${unchecked(tx)}))) limit 1`;
  return row !== undefined;
}

async function reminderPending(tx: Tx, r: ProjectRef, threadId: string, id: string, runs: readonly Pick<RunInfo, "id" | "status">[]): Promise<boolean> {
  const writes = await tx<{ machine: string; request: string }[]>`select machine_id as machine, client_request_id as request from queued_writes
    where thread_id = ${threadId} and (client_request_id like 'fleetd-wake:%' or client_request_id like ${`${REPLAY}%`})`;
  const waiting = new Set(writes.map((write) => sendRunId({ machineId: write.machine, threadId }, write.request)));
  for (const run of runs) {
    if (runActive(run.status)) waiting.add(run.id);
    else waiting.delete(run.id);
  }
  if (!waiting.size) return false;
  const [pending] = await tx`select 1 from lead_run_inputs where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and thread_id = ${threadId} and run_id = any(${tx.array([...waiting], "text")}) and input::jsonb -> 'asked' ? ${id} limit 1`;
  return !!pending;
}

export type TurnRun = Pick<RunInfo, "id" | "status" | "supersededBy"> & { supersededByStop?: true; joinedTo?: string };

export function failedTogether(runs: readonly TurnRun[], end: string): string[] {
  const root = runs.find((run) => run.id === end)?.joinedTo ?? end;
  return runs.filter((run) => run.id !== end && run.status === "failed" && (run.id === root || run.joinedTo === root)).map((run) => run.id);
}

export async function steeredInto(tx: Tx, thread: ThreadRef, runs: readonly TurnRun[], end: string): Promise<string[]> {
  if (!runs.some((run) => run.supersededBy === end)) return [];
  const stopped = await tx<{ run_id: string }[]>`select run_id from steers
      where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and mode = 'now' and data ->> 'how' = 'stopped'
    union select run_id from lead_run_inputs where thread_machine = ${thread.machineId} and thread_id = ${thread.threadId} and stopped_previous
    union select run_id from ${computerRuns(tx)} r where session_id = ${thread.threadId} and stopped_previous`;
  return predecessors([end], [...runs], new Set(stopped.map((row) => row.run_id)));
}

/** The chat's line when the lead, asked once, still didn't answer (fleetd's `NO_REPLY_LINE`). */
export const NO_REPLY_LINE = "The lead ended its turn without replying to your message. Write again if you still need an answer.";

/** The wake's line: which message has no answer, and that `(quiet)` isn't one (fleetd's `askLine`, word for word). */
export const askLine = (m: { messageId: string; text: string }) =>
  `- The person's message [${m.messageId}] "${oneLine(m.text, 200) || "(files only)"}" has no reply: your turn ended without words for it (someone else's Stop cut it short, it ended with \`(quiet)\`, which posts nothing, no text, a reply that named only their other messages, or one that named none while several of theirs waited). \`(quiet)\` never answers a person's own message: answer it now, in a line or two, with what you did or found, opening the answer with [${m.messageId}]. If a reply above already answered it, open a line with [${m.messageId}] and say so in a few words instead of repeating it. If a Stop cut your work on it short, do that work now, and leave what the person who pressed Stop had asked for.`;

/**
 * The runs a provider took in with a run the chat said failed (`lead_failed:<run>`, ./follow.ts `saidFailed`), each
 * ended superseded by the next with no verified stop between (./requester.ts `predecessors`: a stop receipt, or the runs'
 * own `supersededByStop`), were in that turn too, so
 * the failure line accounts for their messages as well (`failedTurnFor`). Read from the session's runs (`runs`, on its
 * thread `thread`) whenever they are, so a link its machine shows only after the failure still counts. Kept on their
 * inputs as `failedIn`, which names no one the run speaks for and is read only beside that run's failure line.
 */
export async function markFailedTurns(tx: Tx, clock: Clock, r: ProjectRef, thread: ThreadRef, runs: readonly TurnRun[]): Promise<void> {
  if (!runs.some((run) => run.supersededBy || run.joinedTo)) return;
  const failed = await tx<{ run: string }[]>`select substr(source, ${"lead_failed:".length + 1}) as run from chat_activity
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and source = any(${tx.array(runs.map((run) => `lead_failed:${run.id}`), "text")})`;
  if (failed.length === 0) return;
  const stopped = await tx<{ run_id: string }[]>`select run_id from steers
      where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and mode = 'now' and data ->> 'how' = 'stopped'
    union select run_id from lead_run_inputs where thread_machine = ${thread.machineId} and thread_id = ${thread.threadId} and stopped_previous
    union select run_id from ${computerRuns(tx)} r where session_id = ${thread.threadId} and stopped_previous`;
  const linked = new Set<string>();
  for (const { run: end } of failed) {
    const prior = predecessors([end], [...runs], new Set(stopped.map((s) => s.run_id)));
    for (const run of [...prior, ...failedTogether(runs, end)]) {
      const wrote = await tx`insert into lead_run_inputs (machine_id, project_id, thread_machine, thread_id, run_id, input)
        values (${r.machineId}, ${r.projectId}, ${thread.machineId}, ${thread.threadId}, ${run}, ${JSON.stringify({ kind: "unknown", failedIn: end })})
        on conflict (team_id, machine_id, project_id, thread_machine, thread_id, run_id)
        do update set input = (lead_run_inputs.input::jsonb || jsonb_build_object('failedIn', ${end}::text))::text
        where lead_run_inputs.input::jsonb ->> 'failedIn' is distinct from ${end} returning run_id`;
      if (wrote.length > 0) linked.add(end);
    }
  }
  await markNotAnswered(tx, clock, r, [...linked], thread);
}

/** How many of the person's latest messages `markNotAnswered` reads. */
const NOT_ANSWERED_TAIL = 200;

/**
 * Marks each of the people's latest messages that failed lead run `ends` (one the chat just said failed, or one a link
 * just showed took more in) accounts for (`failedTurns`, by the runs' records alone) with that run
 * (`ChatMessage.turnFailed`, ../chat/messages.ts `setTurnFailed`), for the apps' "Not answered": the failure line is a
 * notice a newer message clears, the mark stays on the message. Each message is marked only by a run it was in, so
 * another person's message, or one a stop ended before that turn, never is; a failure from before marks nothing anew.
 */
export async function markNotAnswered(tx: Tx, clock: Clock, r: ProjectRef, ends: readonly string[], thread?: ThreadRef): Promise<void> {
  if (ends.length === 0) return;
  const rows = await tx<{ id: string }[]>`select data ->> 'messageId' as id from chat_messages
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and data ->> 'author' = 'human' and not data ? 'turnFailed'
    order by seq desc limit ${NOT_ANSWERED_TAIL}`;
  for (const [id, run] of await failedTurns(tx, r, rows.map((row) => row.id), thread, ends)) await setTurnFailed(tx, clock, id, run);
}

/**
 * Of `ids`, the person's messages a lead turn that failed before it replied held, by the runs' own records, never by the
 * clock or the words: a run of the message (the run its send went with, its send's run on the lead's session `thread`,
 * or a run whose input names it as having entered or as the one an ask was about, ./requester.ts `bindRun`) that the
 * chat said failed (./follow.ts `saidFailed`, `lead_failed:<run>`), or that a failed run took in with it (`failedIn`,
 * `markFailedTurns`). That line said what to do and ended the wait: it is the one way back, so a later turn never
 * asks about the message nor says it again, and a fresh session isn't told to answer it now (./fresh.ts). However many
 * runs failed since.
 */
export async function failedTurnFor(tx: Tx, r: ProjectRef, ids: readonly string[], thread?: ThreadRef): Promise<Set<string>> {
  return new Set((await failedTurns(tx, r, ids, thread)).keys());
}

/**
 * `failedTurnFor`'s messages, each with the run the chat said failed that accounts for it (of several, the least by id:
 * run ids are hashes, not times). `among`: only these failed runs count, so one the chat said failed before never
 * hides a message from a run just said failed. A message a Send Now run only `carried` (another person's, named to
 * the lead as information, ./interrupted.ts `sendNowOrigin`), or that a send's own run names beside its own message,
 * wasn't in that run's turn: its failure accounts for none.
 */
export async function failedTurns(tx: Tx, r: ProjectRef, ids: readonly string[], thread?: ThreadRef, among?: readonly string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const [lead] = thread ? [undefined] : await tx<{ machine: string; thread: string }[]>`select coalesce(thread_machine, machine_id) as machine, thread_id as thread
    from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  const on = thread ?? (lead ? { machineId: lead.machine, threadId: lead.thread } : undefined);
  return heldTurns(tx, r, ids, on, { failed: among });
}

export async function heldTurns(tx: Tx, r: ProjectRef, ids: readonly string[], on: ThreadRef | undefined, turns: { failed: readonly string[] | undefined } | { interrupted: string[] }): Promise<Map<string, string>> {
  const sends = on ? ids.map((id) => sendRunId(on, chatRequestId(id))) : [];
  const legacy = await legacyCarries(tx, r);
  const took = "interrupted" in turns ? tx`select run, run from unnest(${tx.array(turns.interrupted, "text")}::text[]) as runs(run)` : tx`
    with failed(run) as (
      select substr(source, ${"lead_failed:".length + 1}) from chat_activity where machine_id = ${r.machineId} and project_id = ${r.projectId} and source like 'lead_failed:%'
        ${turns.failed ? tx`and source = any(${tx.array(turns.failed.map((run) => `lead_failed:${run}`), "text")})` : tx``}
    )
      select run, run from failed
      union
      select i.run_id, i.input::jsonb ->> 'failedIn' from lead_run_inputs i where i.machine_id = ${r.machineId} and i.project_id = ${r.projectId} and i.input like '%"failedIn"%'
        and i.input::jsonb ->> 'failedIn' in (select run from failed)`;
  const rows = await tx<{ id: string; failed: string }[]>`
    with took(run, failed) as (${took})
    select id, min(failed) as failed from (
      select c.data ->> 'messageId' as id, t.failed from chat_messages c join took t on t.run = c.delivery_run_id
        where c.machine_id = ${r.machineId} and c.project_id = ${r.projectId} and c.data ->> 'messageId' = any(${tx.array([...ids], "text")})
      union
      select m.id, t.failed from lead_run_inputs i join took t on t.run = i.run_id,
        jsonb_array_elements_text(coalesce(i.input::jsonb -> 'entered', case when i.input::jsonb ->> 'kind' = 'chat' then i.input::jsonb -> 'messageIds' end, '[]'::jsonb)
          || coalesce(i.input::jsonb -> 'asked', '[]'::jsonb)) as m(id)
        where i.machine_id = ${r.machineId} and i.project_id = ${r.projectId} and m.id = any(${tx.array([...ids], "text")})
          and not coalesce(i.input::jsonb -> 'carried', ${legacy}::jsonb -> i.run_id, '[]'::jsonb) ? m.id
      union
      select s.id, t.failed from unnest(${tx.array(on ? [...ids] : [], "text")}::text[], ${tx.array(sends, "text")}::text[]) as s(id, run) join took t on t.run = s.run
    ) held group by id`;
  return new Map(rows.map((row) => [row.id, row.failed]));
}

async function legacyCarries(tx: Tx, r: ProjectRef): Promise<Record<string, string[]>> {
  type Binding = { team: string; run: string; machine: string; thread: string; ids: string[]; target: string | null; kind: string };
  const bindings = await tx<Binding[]>`select i.team_id as team, i.run_id as run, i.thread_machine as machine, i.thread_id as thread,
      coalesce(i.input::jsonb -> 'entered', i.input::jsonb -> 'messageIds') as ids, move.target, i.input::jsonb ->> 'kind' as kind
    from lead_run_inputs i left join ${capacityMoves(tx)} move on move.bot_machine_id = i.machine_id and move.bot_project_id = i.project_id
      and i.thread_machine = ${RUNNER_ID} and move.session_id = i.thread_id and i.run_id = any(move.carried_runs)
    where i.machine_id = ${r.machineId} and i.project_id = ${r.projectId} and (i.input like '%"messageIds"%' or i.input like '%"entered"%')
      and jsonb_array_length(coalesce(i.input::jsonb -> 'entered', i.input::jsonb -> 'messageIds')) > 1`;
  const byRun = new Map(bindings.map((binding) => [binding.run, binding.ids]));
  const carried: Record<string, string[]> = {};
  for (const { team, run, machine, thread, ids, target, kind } of bindings) {
    const [sent, ...others] = ids;
    if (kind !== "chat" || !sent || run !== sendRunId({ machineId: machine, threadId: thread }, chatRequestId(sent))) continue;
    carried[run] = others;
    if (!target) continue;
    const { clientRequestId, sessionId } = movedSession(team, r, thread, target);
    const late = sendRunId({ machineId: target, threadId: sessionId }, `capacity-move:${thread}:${run}`);
    const moved = byRun.has(late) ? late : uuidFrom(`run\n${target}\n${clientRequestId}`);
    if (byRun.get(moved)?.includes(sent)) (carried[moved] ??= []).push(...others);
  }
  for (const [run, ids] of Object.entries(carried)) {
    const entered = [...byRun.get(run)!];
    for (const id of ids) {
      const index = entered.indexOf(id);
      if (index >= 0) entered.splice(index, 1);
    }
    carried[run] = ids.filter((id) => !entered.includes(id));
  }
  return carried;
}

/** Whether message `id` is one a capacity move's launch carried to a machine removed since. */
const unsent = async (tx: Tx, r: ProjectRef, id: string) =>
  (await tx`select 1 from lead_unsent_messages where bot_machine_id = ${r.machineId} and bot_project_id = ${r.projectId} and message_id = ${id}`).length > 0;

/**
 * Re-checks a queued `unanswered` wake at delivery (fleetd's chat/unanswered.ts `stillUnanswered`): true only when the
 * asked message is still the person's latest, not held, has no lead reply after it, and the lead isn't already mid-turn
 * (which will either answer it or end and check again), nor has a turn since ended whose own check is still to come. When dropped for a running turn, negates `seq` to mark the ask
 * deferred while keeping `|seq|` so a repeated mirror of the earlier end still does nothing and a quiet next turn still
 * asks once.
 */
export async function stillUnanswered(tx: Tx, r: ProjectRef, thread: ThreadRef, working: boolean): Promise<boolean | string[]> {
  const forget = () => tx`delete from lead_unanswered where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  const [asked] = await tx<{ message_id: string; seq: string }[]>`
    select message_id, seq from lead_unanswered where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  if (!asked || Number(asked.seq) < 0) return false;
  const uncheckedEnd = () => tx`with since(seq) as (select greatest(${asked.seq}::bigint, (select max((trigger ->> 'checkedThrough')::bigint) from lead_triggers
      where machine_id = ${r.machineId} and project_id = ${r.projectId} and trigger ->> 'line' = 'unanswered')))
    select 1 from jobs where kind in ('leads.mirror', 'leads.recovery_mirror') and data -> 'ended' is not null
      and (data #>> '{ended,seq}')::bigint > (select seq from since)
      and data #>> '{projectRef,machineId}' = ${r.machineId} and data #>> '{projectRef,projectId}' = ${r.projectId}
    union all select 1 from events e where e.machine_id = ${thread.machineId} and e.thread_id = ${thread.threadId}
      and e.seq > (select seq from since) and ${unchecked(tx)} limit 1`;
  const defer = async () => {
    await tx`update lead_unanswered set seq = -abs(seq) where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
    return false;
  };
  const recovery = await recoveryRemainder(tx, r, Number(asked.seq), asked.message_id);
  if (recovery) {
    if (!recovery.remaining.length) {
      await forget();
      return false;
    }
    if (working || (await uncheckedEnd()).length) return defer();
    return recovery.remaining;
  }
  const [last] = await tx<{ seq: string; held: string; id: string; mention_from: unknown; mentions: unknown }[]>`
    select seq, held, data ->> 'messageId' as id, data -> 'mentionFrom' as mention_from, data -> 'mentions' as mentions from chat_messages
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and data ->> 'author' = 'human' and data -> 'history' is null and not data ? 'turnStopped'
    order by seq desc limit 1`;
  if (!last || last.id !== asked.message_id || Number(last.held) !== 0 || (last.mention_from === null && Array.isArray(last.mentions) && last.mentions.length > 0) || (await unsent(tx, r, last.id))) {
    await forget();
    return false;
  }
  const [answered] = await tx`select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and seq > ${last.seq} and data ->> 'author' = 'lead' and data -> 'history' is null and ${answers(tx, last.id)} limit 1`;
  // Its turn failed before it replied since the ask was queued: the chat said what to do, so the ask goes (`failedTurnFor`).
  if (answered || (await failedTurnFor(tx, r, [last.id])).size) {
    await forget();
    return false;
  }
  if (working || (await uncheckedEnd()).length || (await queued(tx, last.id))) return defer();
  return true;
}

const noReply = (tx: Tx, clock: Clock, r: ProjectRef, id: string) =>
  recordActivity(tx, clock, r, { kind: "lead", tone: "warning", label: NO_REPLY_LINE, text: NO_REPLY_LINE, source: `unanswered:${id}`, endsWait: true });

async function recoveryRemainder(tx: Tx, r: ProjectRef, seq: number, anchor?: string) {
  const [wake] = await tx<{ ids: string[]; cut: string; queued: string[] | null }[]>`select i.input::jsonb -> 'asked' as ids, i.recovery_cut_seq as cut,
    e.data #> '{data,queuedRunIds}' as queued from events e join lead_run_inputs i
    on i.thread_machine = e.machine_id and i.thread_id = e.thread_id and i.run_id = e.data #>> '{data,runId}'
    where e.seq = ${seq} and e.type = 'thread.completed' and i.machine_id = ${r.machineId} and i.project_id = ${r.projectId}
      and i.recovery_cut_seq is not null and i.input::jsonb -> 'asked' -> 1 is not null`;
  if (!wake || (anchor && !wake.ids.includes(anchor))) return;
  const stopped = await stoppedSince(tx, r, Number(wake.cut));
  const open = stopped ? [] : await openQuestions(tx, r);
  return { ids: wake.ids, queued: wake.queued, stopped, remaining: wake.ids.filter((id) => open.includes(id)) };
}

async function carriedReminder(tx: Tx, r: ProjectRef, thread: ThreadRef, runs: readonly TurnRun[], last: { id: string; run: string | null }, id: string): Promise<string | undefined> {
  const successor = last.run ?? sendRunId(thread, chatRequestId(last.id));
  if (!runs.some((run) => run.id === successor && run.status === "completed")) return;
  const prior = await steeredInto(tx, thread, runs, successor);
  if (!prior.length) return;
  const [carried] = await tx<{ seq: string }[]>`select seq from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and data ->> 'messageId' = ${id} and data ->> 'author' = 'human' and data -> 'history' is null
    and exists (select 1 from lead_run_inputs where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and thread_machine = ${thread.machineId} and thread_id = ${thread.threadId} and run_id = any(${tx.array(prior, "text")})
      and input::jsonb -> 'asked' ? ${id})`;
  return carried?.seq;
}

/**
 * At a completed turn of the project's lead (its thread `threadId`, ended by event `seq`), its replies landed in this
 * transaction: the person's last message, when the turn left it with no reply, is asked for once, then said in the
 * chat to have none. `working`: a next turn already runs, or the message's own write still waits in the queue or left it
 * only after this end (`takenSince`); the ask is then kept deferred (a negative `seq`, as `stillUnanswered` keeps it) for the next end to make, which may answer it.
 */
export async function unanswered(tx: Tx, clock: Clock, r: ProjectRef, threadId: string, seq: number, working = false, snapshot?: { machineId: string; runs: readonly TurnRun[]; endedMs: number }): Promise<void> {
  const runs = snapshot?.runs ?? [];
  // Its events are kept under the machine it runs on, which a moved lead's bot isn't on.
  const on = snapshot?.machineId ?? r.machineId;
  const forget = () => tx`delete from lead_unanswered where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  const [last] = await tx<{ seq: string; held: string; created_ms: string; id: string; run: string | null; text: string | null; mention_from: unknown; mentions: unknown }[]>`
    select seq, held, created_ms, data ->> 'messageId' as id, delivery_run_id as run, data ->> 'text' as text, data -> 'mentionFrom' as mention_from, data -> 'mentions' as mentions from chat_messages
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and data ->> 'author' = 'human' and data -> 'history' is null and not data ? 'turnStopped'
    order by seq desc limit 1`;
  if (!last || Number(last.held) !== 0 || (last.mention_from === null && Array.isArray(last.mentions) && last.mentions.length > 0)) return void (await forget());
  // A message a capacity move's launch carried to a machine removed since may have run there: never asked again.
  if (await unsent(tx, r, last.id)) return void (await forget());
  const [answered] = await tx`select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
    and seq > ${last.seq} and data ->> 'author' = 'lead' and data -> 'history' is null and ${answers(tx, last.id)} limit 1`;
  const [asked] = await tx<{ message_id: string; seq: string }[]>`select message_id, seq from lead_unanswered where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  const askedSeq = asked ? Number(asked.seq) : undefined;
  const previous = asked ? await recoveryRemainder(tx, r, Math.abs(Number(asked.seq)), asked.message_id) : undefined;
  if (previous && askedSeq !== undefined && Math.abs(askedSeq) >= seq) return;
  const recovery = previous ?? await recoveryRemainder(tx, r, seq);
  if (recovery) {
    const { remaining } = recovery;
    const anchor = remaining.at(-1);
    const checkedReminder = () => tx`update lead_triggers set trigger = jsonb_set(trigger, '{checkedThrough}',
      to_jsonb(greatest(${seq}::bigint, (trigger ->> 'checkedThrough')::bigint)))
      where machine_id = ${r.machineId} and project_id = ${r.projectId} and trigger ->> 'line' = 'unanswered' returning 1`;
    if (anchor && previous && asked && askedSeq !== undefined && askedSeq > 0) {
      if ((await checkedReminder()).length || working || await reminderPending(tx, r, threadId, asked.message_id, runs)) return;
      await noReply(tx, clock, r, anchor);
    } else if (anchor) {
      const source = previous && askedSeq !== undefined ? Math.abs(askedSeq) : seq;
      await tx`insert into lead_unanswered (machine_id, project_id, message_id, seq) values (${r.machineId}, ${r.projectId}, ${anchor}, ${working ? -source : source})
        on conflict (team_id, machine_id, project_id) do update set message_id = excluded.message_id, seq = excluded.seq`;
      if (!working) {
        await wakeLead(tx, clock, r, { kind: "line", line: "unanswered", text: recoveryLine(remaining) });
        if (source !== seq) await checkedReminder();
      }
      return;
    }
    await forget();
    if (recovery.ids.includes(last.id)) return;
  }
  let carried = recovery?.queued?.includes(last.run ?? sendRunId({ machineId: RUNNER_ID, threadId }, chatRequestId(last.id))) ?? false;
  if (carried && recovery?.stopped) return;
  if (snapshot && asked && Number(asked.seq) > 0 && asked.message_id !== last.id) {
    const id = asked.message_id;
    const earlier = await carriedReminder(tx, r, { machineId: snapshot.machineId, threadId }, runs, last, id);
    if (working && (answered || earlier !== undefined)) return;
    if (earlier !== undefined) {
      carried = true;
      const [replied] = await tx`select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
        and seq > ${earlier} and data ->> 'author' = 'lead' and data -> 'history' is null and ${answers(tx, id)} limit 1`;
      if (!replied && !(await failedTurnFor(tx, r, [id])).size) await noReply(tx, clock, r, id);
    }
  }
  if (snapshot && Number(last.created_ms) > snapshot.endedMs) return;
  if (answered) return void (await forget());
  const [carry] = await tx<{ cut_seq: string }[]>`select cut_seq from lead_carried where machine_id = ${r.machineId} and project_id = ${r.projectId} and cut_seq < ${seq}`;
  if (carry && (await recoveryQuestions(tx, r, Number(carry.cut_seq), seq))?.includes(last.id)) return;
  // Its turn failed before it replied and the chat said what to do: no ask, no second line (`failedTurnFor`).
  if ((await failedTurnFor(tx, r, [last.id])).size) return void (await forget());
  // The same end again (its mirror run twice) changes nothing.
  if (askedSeq !== undefined && Math.abs(askedSeq) >= seq) return;
  const deferred = asked?.message_id === last.id && askedSeq !== undefined && askedSeq < 0;
  if (asked?.message_id === last.id && !deferred) {
    // The ask is still queued and hasn't flushed yet, or a next turn runs that may still answer: wait before giving up.
    const [pending] = await tx`select 1 from lead_triggers where machine_id = ${r.machineId} and project_id = ${r.projectId} and trigger ->> 'line' = 'unanswered' limit 1`;
    if (pending) {
      await tx`update lead_unanswered set seq = ${seq} where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
      return;
    }
    if (working || await reminderPending(tx, r, threadId, last.id, runs)) return;
    await forget();
    await noReply(tx, clock, r, last.id);
    return;
  }
  if (!deferred && !carried) {
    // Asked, and said to have no reply, maybe before the lead moved to this thread, which has no end of then. (A cut-off
    // turn's line, `cutOffLine`, is kept under the same source, and one ask still follows that.)
    if ((await tx`select 1 from chat_activity where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and source = ${`unanswered:${last.id}`} and data ->> 'text' = ${NO_REPLY_LINE}`).length) return;
    // The thread's last end before this one: a message from before it was that turn's to answer.
    const [before] = await tx<{ created_ms: string }[]>`
      (select seq, created_ms from events where machine_id = ${on} and seq < ${seq}
        and type in ('thread.completed', 'thread.interrupted') and thread_id = ${threadId} order by seq desc limit 1)
      union all
      (select seq, created_ms from events where machine_id = ${on} and seq < ${seq}
        and type in ('thread.completed', 'thread.interrupted') and thread_id is null and data #>> '{data,threadId}' = ${threadId}
        order by seq desc limit 1)
      order by seq desc limit 1`;
    if (before && Number(last.created_ms) <= Number(before.created_ms)) return;
  }
  const later = working || (await queued(tx, last.id)) || (await takenSince(tx, { machineId: on, threadId }, last.id, seq));
  await tx`insert into lead_unanswered (machine_id, project_id, message_id, seq) values (${r.machineId}, ${r.projectId}, ${last.id}, ${later ? -seq : seq})
    on conflict (team_id, machine_id, project_id) do update set message_id = excluded.message_id, seq = excluded.seq`;
  if (later) return;
  await wakeLead(tx, clock, r, { kind: "line", line: "unanswered", text: askLine({ messageId: last.id, text: last.text ?? "" }) });
}

/**
 * The chat's line when the lead's own turn was cut off again after carrying on once, before it replied to the person's
 * message: that it ended without a reply, why, and that steps of it may have run, so the person checks what it did
 * first. Not "send it again": a repeat could redo a step that already ran.
 */
/** Why a turn was cut off, in the person's words by its kind (fleetd's cut_off `death`): never the runner's own output. */
export const cutOffReason = (kind: DeathKind): string =>
  ({
    node_lost: "the lead's computer stopped or restarted",
    exited: "the agent exited",
    unreachable: "the connection to the model was lost",
    no_sandbox: "its sandbox couldn't start",
    signed_out: "its sign-in was refused",
    declined: "the model declined",
    context_full: "its context is full",
    cut: "it was stopped for a message that then never ran",
  })[kind as string] ?? "it failed";

export const cutOffLine = (text: string, why: string) =>
  `The lead's turn ended without replying to your message “${oneLine(text, 120) || "(files only)"}”: it was cut off again after carrying on once (${oneLine(why, 160)}). Some of its steps may have run, so check what it did before you ask for anything again.`;

/**
 * A lead's own turn cut off once more after it carried on once (./follow.ts, `lead_carried` already kept): nothing wakes
 * it again, so the person's last message, when that turn or the one before it took it and left it with no reply, gets
 * one line saying so (`cutOffLine`) that ends its wait. Kept under the message's own source (`unanswered:<id>`, as
 * NO_REPLY_LINE is): one line per message whichever way it went unanswered, never a nag. Nothing is said for a message
 * that a reply answers, that a turn already completed after (the completed turn's ask is ./mirror.ts's), that came
 * after this end, or that still waits as its own input (in the write queue, or a hosted run not yet over): the turn
 * that takes it may still answer. `working`: a next turn already runs; its end decides. True when the line was added.
 */
export async function cutOffUnanswered(
  tx: Tx, clock: Clock, r: ProjectRef, thread: ThreadRef, seq: number, why: string | { undelivered: string }, working: boolean,
): Promise<boolean> {
  if (working || await recoveryPending(tx, r, thread, seq)) return false;
  const [bound] = await tx<{ ids: string[] }[]>`select input::jsonb -> 'asked' as ids from lead_run_inputs
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and thread_machine = ${thread.machineId} and thread_id = ${thread.threadId}
      and run_id = ${typeof why === "string" ? tx`(select data #>> '{data,runId}' from events where seq = ${seq})` : sendRunId(thread, why.undelivered)}
      and input::jsonb ? 'asked'`;
  if (!bound && typeof why !== "string") return false;
  const [last] = await tx<{ seq: string; held: string; created_ms: string; id: string; text: string | null; run: string | null; mention_from: unknown; mentions: unknown }[]>`
    with candidates as (
      select seq, held, created_ms, data ->> 'messageId' as id, data ->> 'text' as text, delivery_run_id as run, data -> 'mentionFrom' as mention_from, data -> 'mentions' as mentions
      from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId} and data ->> 'author' = 'human' and data -> 'history' is null and not data ? 'turnStopped'
        ${bound ? tx`and data ->> 'messageId' = any(${tx.array(bound.ids, "text")})` : tx`order by seq desc limit 1`}
    ) select seq, held, created_ms, id, text, run, mention_from, mentions from candidates
    where not exists (select 1 from chat_messages where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and seq > candidates.seq and data ->> 'author' = 'lead' and data -> 'history' is null and ${answers(tx, tx`candidates.id`)})
    order by seq desc limit 1`;
  if (!last || Number(last.held) !== 0 || (last.mention_from === null && Array.isArray(last.mentions) && last.mentions.length > 0)) return false;
  const [ended] = await tx<{ created_ms: string }[]>`select created_ms from events where seq = ${seq}`;
  if (!ended || Number(last.created_ms) > Number(ended.created_ms)) return false;
  // A later end of the thread already logged (a follower catching up): that turn may have answered it, and its end decides.
  const [later] = await tx`select 1 from events where machine_id = ${thread.machineId} and thread_id = ${thread.threadId} and seq > ${seq}
    and type in ('thread.completed', 'thread.failed', 'thread.interrupted') limit 1`;
  if (later) return false;
  // A completed turn since took it, unless that turn's end left it unanswered and asked about it (that ask's turn was
  // the one cut off): nothing else will say it.
  const [completed] = await tx<{ created_ms: string }[]>`select created_ms from events where machine_id = ${thread.machineId}
    and thread_id = ${thread.threadId} and seq < ${seq} and type = 'thread.completed' order by seq desc limit 1`;
  const [asked] = await tx`select 1 from lead_unanswered where machine_id = ${r.machineId} and project_id = ${r.projectId} and message_id = ${last.id}`;
  if (completed && !asked && !bound && Number(last.created_ms) <= Number(completed.created_ms)) return false;
  if (await queued(tx, last.id)) return false;
  if (last.run !== null) {
    const [waits] = await tx`select 1 from ${computerRuns(tx)} r where run_id = ${last.run} and info ->> 'status' in ('queued', 'starting', 'running', 'waiting') limit 1`;
    if (waits) return false;
  }
  const text = typeof why === "string" ? cutOffLine(last.text ?? "", why)
    : `The lead's turn was cut off before it replied to “${oneLine(last.text ?? "", 120) || "(files only)"}”. Its continuation could not be delivered. Check what already ran before asking again.`;
  if (asked) await tx`delete from lead_unanswered where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  const said = await recordActivity(tx, clock, r, { kind: "lead", tone: "warning", label: text, text, source: `unanswered:${last.id}`, endsWait: true });
  return said.created;
}

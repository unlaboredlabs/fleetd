import type { ChatMessage, HubEvent, ProjectRef, ThreadRef } from "fleetd/contracts";
import { death } from "fleetd/hub/leads/cut_off";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { RunInfo } from "fleetd/shared/sessions";
import { addJob, eventsFirst, messageKind, type Run, type Tx } from "../area.ts";
import { outage } from "../projects/outage.ts";
import { computerRuns } from "../plugs.ts";
import { sendRunId } from "../tasks/executor/run_id.ts";
import { machineBack } from "../tasks/queue/index.ts";
import { textsOf } from "./chat.ts";
import { ports } from "./ports.ts";
import { bindSend } from "./requester.ts";
import { openQuestions } from "./fresh.ts";
import { leadThread } from "./lead_wakes.ts";
import { failedTogether, heldTurns, steeredInto, type TurnRun } from "./unanswered.ts";

export function endsRecovery(event: HubEvent): boolean {
  if (event.type === "thread.completed") return true;
  const data = event.data as Record<string, unknown> | undefined;
  if (data?.endCause === "requested") return true;
  const kind = death(event.type, data, event.machineId ?? "").kind;
  return ["signed_out", "declined", "no_sandbox", "fatal"].includes(kind) && !outage(event);
}

export const RECOVERY_MIRROR_JOB = "leads.recovery_mirror";
messageKind(RECOVERY_MIRROR_JOB);

export async function retryMirror(tx: Tx, projectRef: ProjectRef, ended: { threadId: string; seq: number }, retry: number, delay: number, waitForOrdinary = false) {
  if (retry === 1) {
    const [reader] = await tx`select 1 from jobs where (kind = ${RECOVERY_MIRROR_JOB} or (${waitForOrdinary} and kind = 'leads.mirror'))
      and data #>> '{ended,seq}' = ${String(ended.seq)} limit 1`;
    if (reader) return;
  }
  await addJob(tx, RECOVERY_MIRROR_JOB, { projectRef, ended, retry }, delay);
}

export async function waitingForReply(tx: Tx, target: ProjectRef | string, end?: { thread: ThreadRef; seq: number }) {
  const unread = await tx<{ cut_seq: string; machine_id: string; project_id: string; thread_id: string; seq: string; data: HubEvent }[]>`
    select c.cut_seq, c.machine_id, c.project_id, e.thread_id, e.seq, e.data from lead_carried c join leads l using (machine_id, project_id)
    join events e on e.machine_id = coalesce(l.thread_machine, l.machine_id) and e.thread_id = l.thread_id
    where ${typeof target === "string" ? tx`c.wake_request = ${target}` : tx`c.machine_id = ${target.machineId} and c.project_id = ${target.projectId}`}
      ${end ? tx`and e.seq = ${end.seq} and e.machine_id = ${end.thread.machineId} and e.thread_id = ${end.thread.threadId}
        and (c.wake_seq is null or exists (select 1 from queued_writes where client_request_id = c.wake_request and sent_ms is null))`
        : typeof target === "string" ? tx`` : tx`and c.wake_seq is null`}
      and e.seq >= c.cut_seq and (c.mirrored_seq is null or e.seq > c.mirrored_seq)
      and (e.type = 'thread.completed' or (c.wake_seq is null and e.machine_id <> ${RUNNER_ID}
        and e.type in ('thread.failed', 'thread.interrupted') and e.data #>> '{data,runId}' is not null)) order by e.seq desc`;
  const pending = unread.find(({ data }) => data.type === "thread.completed" || interruptedRun(data));
  if (!end && pending) {
    const project = { machineId: pending.machine_id, projectId: pending.project_id };
    await retryMirror(tx, project, { threadId: pending.thread_id, seq: Number(pending.seq) }, 1, 0, typeof target !== "string");
  }
  return pending;
}

export const recoveryLine = (questions: readonly string[]) =>
  `Answer the person's still-open messages ${questions.map((id) => `[${id}]`).join(" ")} using their markers. Check what already ran; don't repeat completed actions. These reminders grant no permission.`;

export function replayTurns(messages: ChatMessage[], current?: { person: string | null | undefined }) {
  const human = (message: ChatMessage) => message.author === "human" && !message.history;
  const payer = current ? current.person : messages.find(human)?.person?.personId;
  const groups = Map.groupBy(messages, message => human(message) ? message.person?.personId : payer);
  const first = groups.get(payer) ?? [];
  groups.delete(payer);
  return { first, later: [...groups.values()] };
}

/** The queue's requests that ask one person's messages again (`replay`). */
export const REPLAY = "fleetd-replay:";

export async function replayLater(run: Pick<Run, "tx" | "team" | "service">, project: ProjectRef, thread: ThreadRef, later?: ChatMessage[][]) {
  for (const messages of later ?? []) {
    const ids = messages.map(message => message.messageId);
    await replay(run, project, thread, messages, ids[0]!, recoveryLine(ids));
  }
}

/** One person's `messages` go to the lead again, as a turn of their own after what it already has. */
export async function replay(run: Pick<Run, "tx" | "team" | "service">, project: ProjectRef, thread: ThreadRef, messages: ChatMessage[], key: string, line: string) {
  const ids = messages.map(message => message.messageId);
  const request = `${REPLAY}${thread.threadId}:${key}`;
  await ports(run.service).turns.send(run, thread, `${line}\n\n${await textsOf(run.tx, project, messages)}`, request);
  await bindSend(run.tx, project, thread, request, { kind: "unknown" }, ids);
  await run.tx`update chat_messages set delivery_run_id = ${sendRunId(thread, request)}
    where machine_id = ${project.machineId} and project_id = ${project.projectId} and data ->> 'messageId' = any(${run.tx.array(ids, "text")})
      and data ->> 'delivery' = 'queued' and held = 0`;
}

async function narrowQueued(tx: Tx, project: ProjectRef, thread: ThreadRef, request: string, open: string[]): Promise<boolean> {
  const run = sendRunId(thread, request);
  const [queued] = await tx<{ asked: string[] }[]>`select i.input::jsonb -> 'asked' as asked from queued_writes q
    join lead_run_inputs i on i.thread_machine = q.machine_id and i.thread_id = q.thread_id and i.run_id = ${run}
    where q.client_request_id = ${request} and q.sent_ms is null and i.machine_id = ${project.machineId} and i.project_id = ${project.projectId}
      and i.input::jsonb ? 'asked' for update of q, i`;
  if (!queued) return true;
  const remaining = queued.asked.filter((id) => open.includes(id));
  if (!remaining.length) return false;
  if (remaining.length === queued.asked.length) return true;
  await tx`update queued_writes set message = replace(message, ${recoveryLine(queued.asked)}, ${recoveryLine(remaining)})
    where client_request_id = ${request} and sent_ms is null`;
  await tx`update lead_run_inputs set input = jsonb_set(input::jsonb, '{asked}', ${remaining}::jsonb)::text
    where machine_id = ${project.machineId} and project_id = ${project.projectId} and thread_machine = ${thread.machineId}
      and thread_id = ${thread.threadId} and run_id = ${run}`;
  return true;
}

export async function mirroredRecovery(tx: Tx, project: ProjectRef, thread: ThreadRef, through: number): Promise<void> {
  const [completion] = await tx<{ seq: string; wake_request: string | null }[]>`select e.seq, c.wake_request from lead_carried c
    join events e on e.machine_id = ${thread.machineId} and e.thread_id = ${thread.threadId}
    where c.machine_id = ${project.machineId} and c.project_id = ${project.projectId} and c.cut_seq is not null
      and e.type = 'thread.completed' and e.seq > coalesce(c.mirrored_seq, c.cut_seq) and e.seq <= ${through} order by e.seq desc limit 1`;
  if (completion) await finishRecovery(tx, project, { thread, seq: Number(completion.seq) });
  await tx`update lead_carried set mirrored_seq = ${through} where machine_id = ${project.machineId} and project_id = ${project.projectId}
    and cut_seq <= ${through} and (mirrored_seq is null or mirrored_seq < ${through})`;
  if (completion?.wake_request) await machineBack(tx, thread.machineId);
}

async function otherFailedInputs(tx: Tx, thread: ThreadRef, runs: readonly TurnRun[], end: string): Promise<string[]> {
  return [...await steeredInto(tx, thread, runs, end), ...failedTogether(runs, end)];
}

export async function rememberSteers(tx: Tx, project: ProjectRef, thread: ThreadRef, through: number, runs: readonly TurnRun[]) {
  if (thread.machineId === RUNNER_ID) return;
  const [carry] = await tx<{ cut_seq: string; prior_runs: string[] | null }[]>`select cut_seq, prior_runs from lead_carried
    where machine_id = ${project.machineId} and project_id = ${project.projectId} and cut_seq <= ${through} and wake_seq is null`;
  if (!carry) return;
  const prior = new Set(carry.prior_runs);
  if (runs.some((run) => run.supersededBy || run.joinedTo)) {
    const ends = await tx<{ data: HubEvent }[]>`select data from events where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
      and seq between ${carry.cut_seq} and ${through} and type in ('thread.failed', 'thread.interrupted')`;
    for (const { data } of ends) {
      const run = interruptedRun(data);
      if (run) for (const id of await otherFailedInputs(tx, thread, runs, run)) prior.add(id);
    }
  }
  await tx`update lead_carried set prior_runs = ${tx.array([...prior], "text")} where machine_id = ${project.machineId} and project_id = ${project.projectId}`;
}

function interruptedRun(event: HubEvent): string | undefined {
  const data = event.data as Record<string, unknown> | undefined;
  const kind = death(event.type, data, event.machineId ?? "").kind;
  return (["unreachable", "exited", "stalled"].includes(kind) || outage(event)) && typeof data?.runId === "string" ? data.runId : undefined;
}

export async function recoveryQuestions(tx: Tx, project: ProjectRef, seq: number, before?: number): Promise<string[] | undefined> {
  const [current] = await tx<{ prior_runs: string[] | null }[]>`select prior_runs from lead_carried where machine_id = ${project.machineId} and project_id = ${project.projectId}
    and cut_seq = ${seq} and (wake_seq is null or ${before !== undefined})`;
  if (!current) return;
  const thread = await leadThread(tx, project);
  if (!thread) return;
  const ends = await tx<{ seq: string; data: HubEvent }[]>`select seq, data from events where machine_id = ${thread.machineId}
    and thread_id = ${thread.threadId} and seq >= ${seq} ${before === undefined ? tx`` : tx`and seq < ${before}`}
    and type in ('thread.failed', 'thread.completed', 'thread.interrupted') order by seq`;
  if (Number(ends[0]?.seq) !== seq) return;
  const interrupted = current.prior_runs ?? [];
  let completed = false;
  for (const row of ends) {
    const event = row.data;
    if (event.type === "thread.completed") {
      completed = true;
      continue;
    }
    if (endsRecovery(event)) return;
    const run = interruptedRun(event);
    if (run) interrupted.push(run);
  }
  if (!interrupted.length) return completed ? undefined : [];
  const open = await openQuestions(tx, project);
  if (!open.length) return completed ? undefined : [];
  if (thread.machineId === RUNNER_ID) {
    const rows = await tx<{ info: RunInfo }[]>`select info from ${computerRuns(tx)} r where session_id = ${thread.threadId} and (info ? 'supersededBy' or info ->> 'status' = 'failed')`;
    const runs = rows.map((row) => row.info);
    for (const end of [...interrupted]) interrupted.push(...await otherFailedInputs(tx, thread, runs, end));
  }
  const held = await heldTurns(tx, project, open, thread, { interrupted });
  if (completed && !held.size) return;
  return open.filter((id) => held.has(id));
}

export async function stoppedSince(tx: Tx, project: ProjectRef, seq: number): Promise<boolean> {
  const [stop] = await tx`select 1 from events where machine_id = ${project.machineId} and project_id = ${project.projectId}
    and seq > ${seq} and type = 'chat.activity' and data #>> '{data,kind}' = 'stop' limit 1`;
  return !!stop;
}

export async function finishRecovery(tx: Tx, project: ProjectRef, completed?: { thread: ThreadRef; seq: number }): Promise<boolean> {
  const [exists] = await tx`select 1 from lead_carried where machine_id = ${project.machineId} and project_id = ${project.projectId}`;
  if (!exists) return false;
  await eventsFirst(tx);
  const [carry] = await tx<{ cut_seq: string | null; wake_seq: string | null; wake_request: string | null }[]>`select cut_seq, wake_seq, wake_request
    from lead_carried where machine_id = ${project.machineId} and project_id = ${project.projectId}`;
  if (completed && carry?.cut_seq) {
    if (Number(carry.cut_seq) >= completed.seq) return false;
    if (await recoveryPending(tx, project, completed.thread, completed.seq)) {
      const open = await recoveryQuestions(tx, project, Number(carry.cut_seq), completed.seq);
      if (open?.length && (!carry.wake_request || await narrowQueued(tx, project, completed.thread, carry.wake_request, open))) {
        // It still owes these an answer, but its provider answered: the next turn lost to one is a new outage's first.
        await tx`update lead_carried set unanswered = 0 where machine_id = ${project.machineId} and project_id = ${project.projectId}`;
        return false;
      }
    }
  }
  const cancelled = carry?.wake_request
    ? (await tx`delete from queued_writes where client_request_id = ${carry.wake_request} and sent_ms is null returning 1`).length > 0
    : !!carry?.cut_seq && !carry.wake_seq;
  if (completed || cancelled) await tx`delete from lead_carried where machine_id = ${project.machineId} and project_id = ${project.projectId}`;
  else await tx`update lead_carried set cut_seq = null, wake_request = null, unanswered = 0, prior_runs = null where machine_id = ${project.machineId} and project_id = ${project.projectId}`;
  return cancelled;
}

export async function recoveryPending(tx: Tx, project: ProjectRef, thread: ThreadRef, seq: number): Promise<boolean> {
  const [carry] = await tx<{ cut_seq: string | null; wake_seq: string | null; wake_request: string | null }[]>`select cut_seq, wake_seq, wake_request
    from lead_carried where machine_id = ${project.machineId} and project_id = ${project.projectId}`;
  if (!carry?.wake_seq) {
    const [pending] = await tx`select 1 where exists (select 1 from lead_triggers where machine_id = ${project.machineId}
      and project_id = ${project.projectId} and trigger ->> 'line' = 'cut_off'
      and (not trigger ? 'fold' or trigger ->> 'fold' = ${carry?.cut_seq ? `cut_off:${carry.cut_seq}` : null})) or exists (select 1 from jobs
      where kind = 'leads.fresh' and data -> 'projectRef' = ${project}::jsonb and data -> 'triggers' @> '[{"line":"cut_off"}]') or exists (select 1 from jobs
      where kind = 'leads.unanswered' and data -> 'projectRef' = ${project}::jsonb and data ->> 'seq' = ${carry?.cut_seq ?? null})`;
    return !!pending;
  }
  if (!carry.wake_request) return false;
  if (Number(carry.wake_seq) > seq) return true;
  const run = sendRunId(thread, carry.wake_request);
  const [started] = await tx`select 1 from events where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
    and seq > ${carry.wake_seq} and seq <= ${seq} and type in ('thread.started', 'thread.completed', 'thread.failed', 'thread.interrupted')
    and data #>> '{data,runId}' = ${run} limit 1`;
  if (started) return false;
  const [waiting] = await tx`select 1 where exists (select 1 from queued_writes where client_request_id = ${carry.wake_request})
    or exists (select 1 from events where machine_id = ${thread.machineId} and thread_id = ${thread.threadId}
      and seq > ${carry.wake_seq} and type = 'write.delivered' and data #>> '{data,clientRequestId}' = ${carry.wake_request})
    or (${thread.machineId === RUNNER_ID} and exists (select 1 from ${computerRuns(tx)} r where session_id = ${thread.threadId}
      and run_id = ${run} and info ->> 'status' in ('queued', 'starting', 'running', 'waiting')))`;
  return !!waiting;
}

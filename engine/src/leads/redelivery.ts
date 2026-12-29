import type { ThreadRef } from "fleetd/contracts";
import type { RunInfo } from "fleetd/shared/sessions";
import { allows, type Tx } from "../area.ts";
import { getKey } from "../keys/index.ts";
import { machineLink } from "../link/area.ts";
import { sendRunId } from "../tasks/executor/run_id.ts";
import { REDELIVERY, usageHold } from "../tasks/queue/index.ts";

const DAY = 24 * 60 * 60_000;

export async function redelivery(tx: Tx, messageId: string, now: number, target: { bot: string } | { thread: ThreadRef; run: string; runs: RunInfo[] }) {
  const checks: Record<string, boolean> = {};
  const number = Number(messageId.slice(1));
  if (!Number.isSafeInteger(number) || number < 1 || `m${number}` !== messageId) return { checks: { messageId: false } };
  const [message] = await tx<{ machine: string; project: string; created: string; person: string; device: string; direct: boolean }[]>`
    select c.machine_id as machine, c.project_id as project, c.created_ms as created, c.data #>> '{person,personId}' as person,
      split_part(c.request, ':', 1) as device, c.held = 0 and c.source is null and c.data ->> 'author' = 'human'
      and c.data ->> 'client' in ('app','cli') and c.data ->> 'state' = 'final' and c.data ->> 'delivery' in ('turn','steer','now')
      and not (c.data ?| array['history','mentionFrom','turnFailed']) and c.data ->> 'messageId' = ${messageId}
      and c.data #>> '{projectRef,machineId}' = c.machine_id and c.data #>> '{projectRef,projectId}' = c.project_id
      and c.data ->> 'clientRequestId' = c.request and (c.data ->> 'createdAt')::timestamptz = to_timestamp(c.created_ms / 1000.0)
      and exists (select 1 from people where person_id = c.data #>> '{person,personId}' and removed_ms is null) as direct
    from chat_messages c join projects using (team_id, machine_id, project_id) where c.n = ${number}`;
  checks.bot = !!message && (!("bot" in target) || message.project === target.bot);
  if (!message || !checks.bot) return { checks };
  const project = { machineId: message.machine, projectId: message.project };
  const created = Number(message.created);
  checks.within24h = created <= now && now - created <= DAY;
  checks.direct = message.direct === true && !!message.person;
  if (!checks.direct || !checks.within24h) return { checks };
  const device = await getKey(tx, message.device);
  checks.senderCanOperate = device?.kind === "human" && device.person?.personId === message.person && allows(device, "operate", project.machineId);
  const orders = await tx<{ id: string; sameRequest: boolean; agentsStarted: number }[]>`
    select 'W' || w.n as id, coalesce(w.requested_basis = 'chat' and w.requested_ms = ${created}
      and w.data #>> '{startedBy,personId}' = ${message.person}, false) as "sameRequest",
      (select count(*)::int from tasks where workstream_id = 'W' || w.n and thread_id is not null) as "agentsStarted"
    from workstreams w where w.machine_id = ${project.machineId} and w.project_id = ${project.projectId}
      and (w.requested_ms = ${created} or w.data ->> 'createdAt' >= ${new Date(created).toISOString()}) order by w.n limit 10`;
  checks.noOrderSince = orders.length === 0;
  const [lead] = await tx<{ machine: string; id: string; latest: string; idle: boolean }[]>`
    select t.machine_id as machine, l.thread_id as id, t.last_run_id as latest, l.switch_due = 0 and t.data @> '{"status":"completed","stale":false}'
      and not exists (select 1 from queued_writes where machine_id = t.machine_id and thread_id = t.thread_id
        and client_request_id <> ${REDELIVERY + messageId}) as idle
    from leads l join threads t on t.machine_id = coalesce(l.thread_machine, l.machine_id) and t.thread_id = l.thread_id
    where l.machine_id = ${project.machineId} and l.project_id = ${project.projectId}`;
  checks.idleLead = lead?.idle === true;
  if (!lead) return { checks, orders };
  const thread = { machineId: lead.machine, threadId: lead.id };
  const request = REDELIVERY + messageId;
  const run = sendRunId(thread, request);
  const sending = "thread" in target;
  checks.sameLead = !sending || (target.thread.machineId === lead.machine && target.thread.threadId === lead.id && target.run === run);
  checks.ready = (await machineLink(tx, lead.machine))?.ready === true && !await usageHold(tx, { now: () => now }, thread);
  const inputs = await tx<{ run: string; sole: boolean }[]>`
    select run_id as run, thread_machine = ${lead.machine} and thread_id = ${lead.id} and input::jsonb = ${{ kind: "chat", messageIds: [messageId] }}::jsonb as sole
    from lead_run_inputs where machine_id = ${project.machineId} and project_id = ${project.projectId}
      and (run_id = ${run} or input::jsonb -> 'messageIds' ? ${messageId}) limit 3`;
  const originals = inputs.filter(input => input.run !== run);
  const original = originals[0]?.run ?? "";
  const [end, start, prior] = original ? await tx<{ type: string; run: string; ms: string; late: boolean }[]>`
    select type, data #>> '{data,runId}' as run, created_ms as ms, data @> '{"data":{"late":true}}' as late
    from events where machine_id = ${lead.machine} and thread_id = ${lead.id}
      and type in ('thread.started','thread.completed','thread.interrupted','thread.failed','thread.usage_limited')
      and seq <= (select max(seq) from events where machine_id = ${lead.machine} and thread_id = ${lead.id}
        and type = 'thread.completed' and data #>> '{data,runId}' = ${original})
    order by seq desc limit 3` : [];
  checks.oneOriginalTurn = originals.length === 1 && inputs.every(input => input.sole)
    && end?.type === "thread.completed" && !end.late && end.run === original
    && start?.type === "thread.started" && start.run === original && Number(start.ms) >= created
    && prior?.type === "thread.completed" && !!prior.run && prior.run !== original && Number(prior.ms) < created
    && !(await tx`select 1 from lead_run_inputs where thread_machine = ${lead.machine} and thread_id = ${lead.id}
      and run_id not in (${original}, ${run}) and recorded_at between to_timestamp(${prior.ms}::bigint / 1000.0)
      and to_timestamp((${end.ms}::bigint + 1) / 1000.0) limit 1`).length;
  if (sending) {
    const runs = target.runs.sort((left, right) => left.ordinal - right.ordinal);
    const index = runs.findIndex(input => input.id === original);
    const completed = runs[index];
    const began = Date.parse(completed?.startedAt ?? "");
    const ended = Date.parse(completed?.endedAt ?? "");
    checks.nodeConfirmsTurn = !!completed && began < ended && runs.at(-1)?.id === lead.latest && runs.every((input, pos) => input.ordinal === pos + 1)
      && completed.status === "completed" && completed.carriedRunIds?.length === 0 && !completed.supersededBy
      && runs[index - 1]?.id === prior?.run && runs[index - 1]?.status === "completed"
      && !runs.some(input => input.supersededBy === original || input.carriedRunIds?.includes(original))
      && runs.every(input => input === completed || Date.parse(input.endedAt ?? "") < began || Date.parse(input.startedAt ?? "") > ended);
  }
  checks.once = inputs.some(input => input.run === run) === sending && (sending || !(await tx`select 1 from queued_writes where client_request_id = ${request}`).length);
  checks.noStop = !(await tx`select 1 from chat_activity where machine_id = ${project.machineId} and project_id = ${project.projectId}
    and kind = 'stop' and n > ${number} limit 1`).length;
  checks.noLaterPerson = !(await tx`select 1 from chat_messages where machine_id = ${project.machineId} and project_id = ${project.projectId}
    and n > ${number} and data ->> 'author' = 'human' limit 1`).length;
  const eligible = Object.values(checks).every(Boolean) ? { project, thread, request } : undefined;
  return { checks, orders, eligible };
}

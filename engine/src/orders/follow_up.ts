import type { ProjectRef } from "fleetd/contracts";
import type { LineKind } from "fleetd/hub/api/lead_lines";
import { projectKey } from "fleetd/hub/approvals/request";
import { linkEmpty, linkLive } from "fleetd/hub/checklist/list";
import { STALLED_MS } from "fleetd/hub/leads/stalled_rules";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import { TERMINAL_STATES } from "fleetd/hub/train/states";
import { clip } from "fleetd/hub/train/text";
import type { Clock } from "fleetd/shared/clock";
import type { Tx } from "../area.ts";
import { FRESH_JOB } from "../leads/fresh.ts";
import { type Trigger, wakeLead } from "../leads/lead_wakes.ts";
import { orderMotion } from "../tasks/tasks.ts";
import { read } from "./checklist.ts";
import { present } from "./checklist_rules.ts";
import { linkStatus } from "./checklist_status.ts";

const line = "follow_up" as LineKind;
export type Evidence = { obligation: string; evidence: string };
type Due = Evidence & { label: string };

export async function followUpPage(tx: Tx, after: string | undefined, limit: number): Promise<ProjectRef[]> {
  const [machine, project] = after ? JSON.parse(after) as [string, string] : ["", ""];
  return tx<ProjectRef[]>`select l.machine_id as "machineId", l.project_id as "projectId"
    from leads l join projects p using (machine_id, project_id) left join project_settings s using (machine_id, project_id)
    where (l.machine_id, l.project_id) > (${machine}, ${project}) and s.archived_ms is null and (
      exists (select 1 from workstreams w where w.machine_id = l.machine_id and w.project_id = l.project_id
        and w.state = 'open' and w.data->'brief' is not null)
      or exists (select 1 from checklists c where c.machine_id = l.machine_id and c.project_id = l.project_id))
    order by l.machine_id, l.project_id limit ${limit}`;
}

type Order = { id: string; title: string; updated: string; briefed: boolean; held: boolean; last: string | null; task: string | null };

async function due(tx: Tx, ref: ProjectRef, now: number): Promise<Due[]> {
  const { machineId, projectId } = ref;
  const cutoff = now - STALLED_MS;
  const [held] = await tx`select 1 from leads l where l.machine_id = ${machineId} and l.project_id = ${projectId} and (
    exists (select 1 from project_erases where machine_id = ${machineId} and project_id = ${projectId})
    or exists (select 1 from threads where machine_id = coalesce(l.thread_machine, l.machine_id) and thread_id = l.thread_id
      and data->>'status' = 'waiting' and data->>'stale' is distinct from 'true')
    or exists (select 1 from wakes where machine_id = coalesce(l.thread_machine, l.machine_id) and thread_id = l.thread_id
      and state = 'active' and data->>'once' = 'true'))`;
  if (held) return [];
  const requests = await tx<{ id: string | null; state: string }[]>`select state, coalesce(data->>'workstreamId', (
      select t.workstream_id from tasks t where t.machine_id = ${machineId} and t.project_id = ${projectId}
        and t.thread_id = q.data#>>'{permission,threadId}' order by t.n desc limit 1)) as id from requests q
    where project_key = ${projectKey(ref)} and (state = 'open'
      or (state = 'approved' and (data->'gated' is not null or data->'taskGated' is not null))
      or (state = 'denied' and data->>'workstreamId' is not null and not exists (
        select 1 from requests newer where newer.project_key = q.project_key and newer.n > q.n
        and newer.data->>'workstreamId' = q.data->>'workstreamId' and newer.state in ('approved', 'ran'))))`;
  if (requests.some(({ id }) => !id)) return [];
  const waiting = new Set(requests.map(({ id }) => id));
  const orders = await tx<Order[]>`with open_orders as materialized (
      select n, 'W' || n as id, data from workstreams where machine_id = ${machineId} and project_id = ${projectId} and state = 'open'
    )
    select w.id, w.data->>'title' as title,
      coalesce(w.data->>'updatedAt', w.data->>'createdAt') as updated, w.data->'brief' is not null as briefed,
      w.data->'brief'->'incident' is not null or exists (select 1 from lead_owed where workstream_id = w.id)
        or (select true from tasks t where t.workstream_id = w.id and t.state = 'done' and
          (t.asked_ms is not null or exists (select 1 from task_questions where task_id = 'T' || t.n)) limit 1) is true as held,
      last_task.state as last, last_task.n as task
    from open_orders w left join lateral (select state, n from tasks where workstream_id = w.id
      order by ended_at desc nulls last, n desc limit 1) last_task on true
    order by w.n`;
  const motion = await orderMotion(tx, ref, orders.map(({ id }) => id), isoMs(now));
  const byOrder = new Map(motion.map((row) => [row.workstreamId, row]));
  const candidates: Due[] = [];
  for (const order of orders) {
    const state = byOrder.get(order.id);
    if (order.held || order.last === "cancelled" || state?.busy) waiting.add(order.id);
    if (!order.briefed || waiting.has(order.id)) continue;
    const moved = [order.updated, state?.taskEnded, state?.changeMoved].map((stamp) => parseMs(stamp ?? "") ?? 0);
    if (!moved[0] || Math.max(...moved) >= cutoff) continue;
    candidates.push({ obligation: order.id, evidence: JSON.stringify([order.task, state?.taskEnded, state?.changeMoved]),
      label: `${order.id} (${order.last ? `last agent ${order.last}` : "no agent started"}): ${order.title}` });
  }

  const list = await read(tx, ref);
  const live = await linkStatus(tx, ref, list, now);
  const unlinked = list.items.some((item) => item.state === "doing" && (!item.link || linkEmpty(item.link)));
  const activeWait = requests.some(({ state }) => state !== "denied") || orders.some(({ id }) => waiting.has(id));
  const idle = unlinked && !activeWait && !(await tx`select 1 where exists (
    select 1 from tasks where machine_id = ${machineId} and project_id = ${projectId} and state in ('running', 'queued', 'idle'))
    or exists (select 1 from changes where machine_id = ${machineId} and project_id = ${projectId}
      and state <> all(string_to_array(${TERMINAL_STATES.join(",")}, ',')))`).length;
  for (const item of present(list, live).items) {
    const { link, state } = item;
    const edited = parseMs(item.updatedAt);
    if (state === "done" || item.person || !edited || edited >= cutoff) continue;
    let evidence: string;
    if (!link || linkEmpty(link)) {
      if (state !== "doing" || !idle) continue;
      evidence = "unlinked";
    } else {
      if (live.waiting(link) || linkLive(link, live) || [...waiting].some((id) => id && (link.workstreamId === id || live.belongs(link, id)))) continue;
      const outcome = live.outcome(link);
      const ended = parseMs(outcome ?? "");
      if (!ended || edited > ended || ended >= cutoff) continue;
      evidence = JSON.stringify([link.workstreamId, link.taskId, link.pr, outcome]);
    }
    candidates.push({ obligation: `checklist:${item.id}`, evidence,
      label: `Checklist ${item.id} (${link ? "linked work ended" : "doing, no visible owner"}): ${item.text}` });
  }
  if (!candidates.length) return [];
  const sent = await tx<Evidence[]>`select obligation, evidence from lead_follow_up where machine_id = ${machineId}
    and project_id = ${projectId} and obligation = any(${tx.array(candidates.map((row) => row.obligation), "text")})
    and request is distinct from ''`;
  const seen = new Map(sent.map((row) => [row.obligation, row.evidence]));
  return candidates.filter((row) => seen.get(row.obligation) !== row.evidence);
}

function reminder(rows: Due[]): Trigger {
  const labels = rows.slice(0, 8).map((row) => clip(row.label.replace(/\s+/g, " "), 110));
  let count = labels.length;
  let more = "";
  while (count < rows.length) {
    const next = (more ? ", " : "Also check ") + rows[count]!.obligation;
    if (more.length + next.length > 640) break;
    more += next;
    count++;
  }
  if (more) labels.push(more);
  const action = "Check current ownership and results. Reconcile verified outcomes with `checklist`; ending work alone is not proof. Identify the next permitted step or blocker. Respect holds; do not retry denied actions, duplicate work or repeat a message.";
  return { kind: "line", line, fold: line, text: `Follow up: ${labels.join("; ")}. ${action}`,
    followUp: rows.slice(0, count).map(({ obligation, evidence }) => ({ obligation, evidence })) };
}

export async function followUp(tx: Tx, clock: Clock, ref: ProjectRef): Promise<void> {
  const { machineId, projectId } = ref;
  const [lead] = await tx`select 1 from leads where machine_id = ${machineId} and project_id = ${projectId} for no key update skip locked`;
  if (!lead) return;
  const [pending] = await tx`select 1 where exists (select 1 from lead_triggers where machine_id = ${machineId}
    and project_id = ${projectId} and not quiet) or exists (select 1 from jobs where kind = ${FRESH_JOB}
      and data->'projectRef' = ${ref}::jsonb)`;
  if (pending) return;
  const rows = await due(tx, ref, clock.now());
  if (rows.length) await wakeLead(tx, clock, ref, reminder(rows));
}

export async function currentFollowUp(tx: Tx, ref: ProjectRef, now: number, inputs: Trigger[]): Promise<Trigger[]> {
  if (!inputs.some((input) => input.followUp)) return inputs;
  if (inputs.some((input) => input.kind === "intent" || input.workstreamId || input.changeId || ["human", "cut_off", "unanswered"].includes(input.line))) {
    return inputs.filter((input) => !input.followUp);
  }
  const rows = await due(tx, ref, now);
  const others = inputs.filter((input) => !input.followUp);
  return rows.length ? [...others, reminder(rows)] : others;
}

export async function followUpSent(tx: Tx, ref: ProjectRef, rows: Evidence[], request: string): Promise<void> {
  await tx`insert into lead_follow_up (machine_id, project_id, obligation, evidence, request)
    select ${ref.machineId}, ${ref.projectId}, obligation, evidence, ${request || null}
    from jsonb_to_recordset(${rows}::jsonb) as sent(obligation text, evidence text)
    on conflict (team_id, machine_id, project_id, obligation) do update set evidence = excluded.evidence,
      request = case when lead_follow_up.evidence = excluded.evidence then null else excluded.request end`;
}

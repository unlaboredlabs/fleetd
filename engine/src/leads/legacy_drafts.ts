import type { ProjectRef, ThreadRef } from "fleetd/contracts";
import { acquireLease, addJob, eventsFirst, perInstance, releaseLease, type Job, type Service, type Tx } from "../area.ts";
import { recordActivity } from "../chat/activity.ts";
import { finishDraft } from "../orders/draft_delivery.ts";
import { draftReaders } from "../plugs/leads.ts";
import { sendRunId } from "../tasks/executor/run_id.ts";
import { bindSend, type Origin } from "./requester.ts";

export const legacyDrafts = perInstance(() => ({ enabled: false }));

async function mark(tx: Tx, service: Service, bot: ProjectRef, id: string, owner: string | null, uncertain = false) {
  const [draft] = await tx`select draft_event, exists (select 1 from lead_run_inputs where machine_id = ${bot.machineId}
      and project_id = ${bot.projectId} and ${id} = any(launch_intents)) as included,
      exists (select 1 from events opened join events launched on launched.seq > opened.seq
        and launched.machine_id = opened.machine_id and launched.project_id = opened.project_id
        where opened.type = 'workstream.created' and opened.data #>> '{data,workstreamId}' = ${id}
          and opened.machine_id = ${bot.machineId} and opened.project_id = ${bot.projectId}
          and launched.type = 'lead.started' and launched.data #>> '{data,ahead}' is distinct from 'true'
          and not exists (select 1 from lead_run_inputs i where i.machine_id = launched.machine_id and i.project_id = launched.project_id
            and i.thread_id = launched.thread_id and i.launch_intents is not null)) as unknown
    from workstreams where machine_id = ${bot.machineId} and project_id = ${bot.projectId} and 'W' || n = ${id}
      and state = 'open' and not draft_retired and not (data ? 'brief') for update`;
  if (!draft || draft.draft_event) return;
  const activity = await recordActivity(tx, service.clock, bot, { source: `draft:${id}`, kind: "lead", label: `Order ${id} is waiting for its lead.` });
  if (!activity.created) throw new Error("Draft activity already exists without its receipt");
  await tx`update workstreams set draft_event = (select value from counters where name = 'events'), draft_owner = ${owner} where 'W' || n = ${id}`;
  if (draft.included || uncertain || draft.unknown) await finishDraft(tx, id, draft.included ? "accepted" : "uncertain");
  else return true;
}

export const stoppedDraft = (tx: Tx) => tx`exists (select 1 from events opened join events stopped
  on stopped.machine_id = opened.machine_id and stopped.project_id = opened.project_id and stopped.seq > opened.seq
  where opened.machine_id = workstreams.machine_id and opened.project_id = workstreams.project_id
    and opened.type = 'workstream.created' and opened.data #>> '{data,workstreamId}' = 'W' || workstreams.n
    and stopped.type = 'chat.activity' and stopped.data #>> '{data,kind}' = 'stop')`;

async function identifiedWrites(tx: Tx, target: ProjectRef | string, mode: "stop" | "adopt" | "tagged", writeId?: string) {
  const prefix = tx`('fleetd-wake:' || l.machine_id || '/' || l.project_id || ':')`;
  const current = tx`(${prefix} || l.session_generation || ':')`;
  const generation = tx`substring(substr(q.client_request_id, length(${prefix}) + 1) from '^([1-9][0-9]*):')`;
  const wakes = tx`select seq, thread_id, data from events e where e.machine_id = l.machine_id and e.project_id = l.project_id and e.type = 'lead.woken'`;
  return tx<{ write_id: string; id: string; mixed: boolean; seq: string; original: string; home: string; project: string; machine_id: string; thread_id: string; client_request_id: string }[]>`
    select q.write_id, q.machine_id, q.thread_id, q.client_request_id, min(e.seq) as seq, min(e.thread_id) as original, min(l.machine_id) as home, min(l.project_id) as project,
      min(e.data #>> '{data,workstreamIds,0}') as id,
      bool_and(e.data #> '{data,triggers}' ? 'factory') as mixed from queued_writes q
    join leads l on ${mode === "stop" ? tx`starts_with(q.client_request_id, ${prefix})` : tx`l.thread_id = q.thread_id and coalesce(l.thread_machine, l.machine_id) = q.machine_id`}
    join lateral (${wakes} and e.thread_id = l.thread_id
        and starts_with(q.client_request_id, ${current}) and q.client_request_id = ${current} || (e.data ->> 'at')
      ${mode === "stop" ? tx`union all ${wakes} and e.thread_id <> l.thread_id and ${generation}::numeric < l.session_generation
        and q.client_request_id = ${prefix} || ${generation} || ':' || (e.data ->> 'at')` : tx``}
      offset 0) e on true
    left join workstreams w on w.machine_id = l.machine_id and w.project_id = l.project_id and 'W' || w.n = e.data #>> '{data,workstreamIds,0}'
    where q.client_request_id like 'fleetd-wake:%' ${typeof target === "string" ? tx`and q.write_id = ${target}` : tx`and l.machine_id = ${target.machineId} and l.project_id = ${target.projectId}`}
      and (q.draft_id is not null) = ${mode === "tagged"} ${writeId ? tx`and q.write_id = ${writeId}` : tx``}
    group by q.team_id, q.write_id having count(*) = 1 and bool_and(w.n is not null and not (w.data ? 'brief')
      and (e.data #> '{data,triggers}') - 'factory' = '["intent"]'::jsonb
      and e.data #> '{data,workstreamIds}' = jsonb_build_array(e.data #>> '{data,workstreamIds,0}'))`;
}

/** Only what the asker sees: whoever gives a bot's order works for that bot, and the write is of its lead. */
export async function stopLegacyWrites(tx: Tx, service: Service, target: ProjectRef | string) {
  const retry = typeof target === "string";
  const eligible = tx`w.draft_event is null and w.state in ('open', 'stopped') and not (w.data ? 'brief')`;
  const [candidate] = retry ? await tx`select 1 from (
      select w.machine_id, w.project_id, q.client_request_id, array_agg('W' || w.n) as ids
      from workstreams w join queued_writes q on starts_with(q.client_request_id, 'fleetd-wake:' || w.machine_id || '/' || w.project_id || ':')
      where q.write_id = ${target} and ${eligible}
      group by w.machine_id, w.project_id, q.client_request_id
    ) drafts where exists (select 1 from events e where e.machine_id = drafts.machine_id and e.project_id = drafts.project_id
      and e.type = 'lead.woken' and e.data #> '{data,triggers}' ? 'intent'
      and right(drafts.client_request_id, length(e.data ->> 'at') + 1) = ':' || (e.data ->> 'at')
      and e.data #>> '{data,workstreamIds,0}' = any(drafts.ids)) limit 1`
    : await tx`select 1 from workstreams w where ${eligible} and w.machine_id = ${target.machineId} and w.project_id = ${target.projectId} limit 1`;
  if (!candidate) return;
  const writes = await identifiedWrites(tx, target, "stop");
  let stopped;
  for (const { write_id, id, mixed, seq, original, home, project, machine_id, thread_id, client_request_id } of writes) {
    const bot = { machineId: home, projectId: project };
    const run = sendRunId({ machineId: machine_id, threadId: thread_id }, client_request_id);
    const origin = mixed ? { kind: "background", continuations: [id], funding: [] } : { kind: "order", workstreamId: id };
    if (original !== thread_id) {
      const bindings = await tx<{ thread_machine: string; run_id: string }[]>`select thread_machine, run_id from lead_run_inputs where machine_id = ${home} and project_id = ${project}
        and thread_id = ${original} and input::jsonb = ${origin}::jsonb`;
      if (bindings.filter((row) => row.run_id === sendRunId({ machineId: row.thread_machine, threadId: original }, client_request_id)).length !== 1) continue;
    }
    const [write] = await tx`select q.sent_ms from queued_writes q join workstreams on workstreams.machine_id = ${home} and workstreams.project_id = ${project} and 'W' || workstreams.n = ${id}
      join lead_run_inputs i on i.machine_id = workstreams.machine_id and i.project_id = workstreams.project_id and i.thread_machine = q.machine_id and i.thread_id = q.thread_id
        and i.run_id = ${run} and (i.input::jsonb = ${origin}::jsonb or (${original !== thread_id} and i.input::jsonb = '{"kind":"unknown"}'::jsonb))
      where q.write_id = ${write_id} and q.draft_id is null and q.machine_id = ${machine_id} and q.thread_id = ${thread_id} and q.client_request_id = ${client_request_id}
        and q.steer_id is null and q.wake_id is null and (${retry} or q.sent_ms is null)
        and workstreams.draft_event is null and workstreams.state in ('open', 'stopped') and not (workstreams.data ? 'brief')
        and (not ${retry} or workstreams.state = 'stopped' or ${stoppedDraft(tx)} or exists (select 1 from events where machine_id = ${home} and project_id = ${project}
          and seq > ${seq} and type = 'chat.activity' and data #>> '{data,kind}' = 'stop')) for update of q`;
    if (!write) continue;
    if (write.sent_ms === null) {
      await tx`delete from queued_writes where write_id = ${write_id}`;
      const label = `Order ${id} stopped.` + (mixed ? " The other news in that message was skipped." : "");
      await recordActivity(tx, service.clock, bot, { source: `draft:${id}`, kind: "lead", tone: "quiet", label });
    }
    stopped = { bot, id };
  }
  return stopped;
}

export async function batchedDrafts(tx: Tx, bot: ProjectRef) {
  return new Map((await identifiedWrites(tx, bot, "tagged")).filter((row) => row.mixed).map((row) => [row.id, row.write_id]));
}

export async function adoptWrites(tx: Tx, service: Service, bot: ProjectRef, writeId: string | undefined, uncertain = false) {
  const writes = await identifiedWrites(tx, bot, "adopt", writeId);
  for (const { write_id, id, mixed } of writes) {
    let holder: string | undefined;
    if (writeId) {
      if (!(await draftReaders(tx, service))) throw Object.assign(new Error("Waiting for draft readers"), { retryAtMs: service.clock.now() + 5000 });
      if (!(await fenceLaunch(tx, bot))) {
        const [lease] = await tx`select holder from leases where name = ${`lead:${bot.machineId}/${bot.projectId}`}`;
        holder = lease!.holder;
      }
    }
    const [write] = await tx`update queued_writes set draft_id = ${id} where write_id = ${write_id} and draft_id is null returning sent_ms`;
    if (!write) continue;
    const owner = holder && mixed ? `factory:${write_id}` : null;
    const pending = await mark(tx, service, bot, id, owner, uncertain);
    if (holder && pending && write.sent_ms === null) {
      await tx`update queued_writes set machine_id = ${`launch:${holder}:`} || machine_id where write_id = ${write_id}`;
      await addJob(tx, "tasks.queue_expiry", { writeId: write_id }, 120);
    }
  }
  return writes[0]?.id;
}

export async function releaseLaunch(tx: Tx, bot: ProjectRef, attempt: { holder: string; dispatched: boolean }) {
  const [released] = await tx`delete from leases where name = ${`lead:${bot.machineId}/${bot.projectId}`}
    and holder = ${attempt.holder} returning expires_at > statement_timestamp() as live`;
  if (!released) return;
  const [source] = await tx`select coalesce(l.thread_machine, l.machine_id) as machine, l.thread_id from leads l
    where l.machine_id = ${bot.machineId} and l.project_id = ${bot.projectId} and exists (select 1 from queued_writes q
      where q.machine_id = ${`launch:${attempt.holder}:`} || coalesce(l.thread_machine, l.machine_id) and q.thread_id = l.thread_id)`;
  if (source) await settleParked(tx, bot, attempt.holder, { machineId: source.machine, threadId: source.thread_id },
    released.live && !attempt.dispatched ? "unsent" : "unknown");
}

export async function settleParked(tx: Tx, bot: ProjectRef, holder: string, source: ThreadRef, outcome: "unsent" | "unknown" | {
  target: ThreadRef; run: string; drafts: string[]; intents: string[];
}) {
  const rows = await tx<{ write_id: string; client_request_id: string; draft_id: string; draft_owner: string | null; eligible: boolean; stopped: boolean }[]>`
    select q.write_id, q.client_request_id, q.draft_id, w.draft_owner, w.state = 'open' and not w.draft_retired and not (w.data ? 'brief') as eligible,
      w.state = 'stopped' or coalesce(w.draft_owner like 'stop:%', false) as stopped
    from queued_writes q join workstreams w on 'W' || w.n = q.draft_id and w.machine_id = ${bot.machineId} and w.project_id = ${bot.projectId}
    where q.machine_id = ${`launch:${holder}:${source.machineId}`} and q.thread_id = ${source.threadId} and q.sent_ms is null
      and (${typeof outcome === "string"} or exists (select 1 from leases where name = ${`lead:${bot.machineId}/${bot.projectId}`}
        and holder = ${holder} and expires_at > statement_timestamp())) for update`;
  if (!rows.length) return;
  const launch = typeof outcome === "object" ? outcome : undefined;
  const [receipt] = launch ? await tx`select launch_intents, launch_intents = ${tx.array(launch.intents, "text")} as complete
    from lead_run_inputs where machine_id = ${bot.machineId} and project_id = ${bot.projectId}
    and thread_machine = ${launch.target.machineId} and thread_id = ${launch.target.threadId} and run_id = ${launch.run}` : [];
  for (const row of rows) {
    const { write_id, client_request_id: request, draft_id: id } = row;
    const mixed = row.draft_owner === `factory:${write_id}` || row.draft_owner === `stop:factory:${write_id}`;
    const included = receipt?.launch_intents?.includes(id);
    const unsent = outcome === "unsent" || (receipt?.complete && !included && !launch?.drafts.includes(id));
    if (unsent && row.eligible && !row.stopped) {
      const target = launch?.target ?? source;
      const expected = mixed ? { kind: "background", continuations: [id], funding: [] } : { kind: "order", workstreamId: id };
      const [input] = await tx<{ origin: Origin }[]>`select input::jsonb as origin from lead_run_inputs
        where machine_id = ${bot.machineId} and project_id = ${bot.projectId} and thread_machine = ${source.machineId}
          and thread_id = ${source.threadId} and run_id = ${sendRunId(source, request)} and input::jsonb = ${expected}::jsonb
          and not exists (select 1 from lead_run_inputs where ${!!launch} and machine_id = ${bot.machineId} and project_id = ${bot.projectId}
            and thread_machine = ${target.machineId} and thread_id = ${target.threadId} and run_id = ${sendRunId(target, request)}) for update`;
      if (input) {
        if (launch) await bindSend(tx, bot, target, request, input.origin);
        await tx`update queued_writes set machine_id = ${target.machineId}, thread_id = ${target.threadId} where write_id = ${write_id}`;
        await addJob(tx, "tasks.queue_flush", { machineId: target.machineId });
        continue;
      }
    }
    await tx`delete from queued_writes where write_id = ${write_id}`;
    if (included) await finishDraft(tx, id, mixed ? "accepted_batch" : "accepted");
    else if (unsent && row.stopped) await finishDraft(tx, id, mixed ? "stopped_batch" : "stopped");
    else await finishDraft(tx, id, "uncertain");
  }
}

async function fenceLaunch(tx: Tx, bot: ProjectRef) {
  const lease = `lead:${bot.machineId}/${bot.projectId}`;
  const holder = crypto.randomUUID();
  if (!(await acquireLease(tx, lease, holder, 1))) return false;
  await releaseLease(tx, lease, holder);
  return true;
}

export async function adoptDrafts(tx: Tx, service: Service, bot: ProjectRef, caller: Job | "wake" | "waiting" | "launch" | "retire") {
  if (!legacyDrafts(service).enabled) return true;
  const pending = await tx`select 1 from workstreams w where machine_id = ${bot.machineId} and project_id = ${bot.projectId}
    and state = 'open' and not (data ? 'brief') and draft_event is null and (
      exists (select 1 from lead_triggers t where t.machine_id = w.machine_id and t.project_id = w.project_id
        and trigger ->> 'kind' = 'intent' and trigger ->> 'workstreamId' = 'W' || w.n)
      or exists (select 1 from jobs j where kind = 'leads.fresh' and j.data -> 'projectRef' = ${bot}::jsonb
        and j.data -> 'triggers' @> jsonb_build_array(jsonb_build_object('kind', 'intent', 'workstreamId', 'W' || w.n)))
      or exists (select 1 from queued_writes q join leads l on l.thread_id = q.thread_id and coalesce(l.thread_machine, l.machine_id) = q.machine_id
        where l.machine_id = w.machine_id and l.project_id = w.project_id and q.draft_id is null and q.client_request_id like 'fleetd-wake:%')) limit 1`;
  if (!pending.length) return true;
  await eventsFirst(tx);
  const job = typeof caller === "object" ? caller : undefined;
  const uncertain = caller !== "launch" && !(await fenceLaunch(tx, bot));
  if (!(await draftReaders(tx, service)) || (uncertain && caller !== "retire")) {
    if (caller === "wake") return false;
    if (job && "claim" in job) {
      await tx`update jobs set started_at = null, attempts = attempts - (started_at is not null)::int, claim = null,
        leased_until = now() + interval '5 seconds' where job_id = ${job.jobId} and claim = ${job.claim}`;
      return false;
    }
    throw Object.assign(new Error("Waiting for draft readers"), { retryAtMs: service.clock.now() + 5000 });
  }
  await adoptWrites(tx, service, bot, undefined, uncertain);
  const jobs = await tx`select job_id, data -> 'triggers' as triggers, claim, attempts, leased_until > now() as live,
      (error_kind is null and ((attempts = 0 and started_at is null) or
        (attempts = 1 and started_at is not null and claim is not null and leased_until > now()))) as first
    from jobs where kind = 'leads.fresh' and data -> 'projectRef' = ${bot}::jsonb
      and data -> 'triggers' @> '[{"kind":"intent"}]'::jsonb for update`;
  for (const row of jobs) {
    const own = job !== undefined && job.jobId === row.job_id;
    if (own && (!("claim" in job) || !row.live || row.claim !== job.claim || job.attempts !== row.attempts)) continue;
    const first = row.first && (!own || ("died" in job && job.died === false));
    for (const trigger of row.triggers) if (trigger.kind === "intent" && trigger.workstreamId) {
      await mark(tx, service, bot, trigger.workstreamId, `fresh:${row.job_id}`, uncertain || !first);
    }
  }
  const wakes = await tx`select n, trigger ->> 'workstreamId' as id from lead_triggers where machine_id = ${bot.machineId}
    and project_id = ${bot.projectId} and trigger ->> 'kind' = 'intent' and not (trigger ? 'freshJobId') for update`;
  for (const { n, id } of wakes) {
    const key = `trigger:${n}`;
    if (id && await mark(tx, service, bot, id, `wake:${key}`, uncertain)) {
      await tx`update lead_triggers set trigger = trigger || ${{ freshJobId: key }}::jsonb where n = ${n}`;
    }
  }
  return true;
}

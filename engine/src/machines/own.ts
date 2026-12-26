import type { ProjectRef, ThreadRef } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { numberOf, type Tx } from "../area.ts";
import { computerRuns, computerSessions, computerStarts } from "../plugs.ts";
import { botSettingsPath } from "../settings_path.ts";

export async function ownMachinesOnly(tx: Tx, bot: ProjectRef): Promise<boolean> {
  const [row] = await tx`select 1 from project_settings where machine_id = ${bot.machineId} and project_id = ${bot.projectId} and own_machines_only`;
  return !!row;
}

export const homeOnly = (bot: ProjectRef) => bot.machineId === RUNNER_ID
  ? `This bot is set to run only on its own machine, which was removed. For it to run on fleetd's computers, an owner or admin turns off "Use only this bot's machine" in ${botSettingsPath(undefined, "General")}.`
  : `This bot can only run agents, its lead and machine tools on ${bot.machineId}.`;

export async function outsideHome(tx: Tx, bot: ProjectRef, target: string): Promise<boolean> {
  return (target === RUNNER_ID || target !== bot.machineId) && await ownMachinesOnly(tx, bot);
}

export async function requireHome(tx: Tx, bot: ProjectRef, target: string): Promise<void> {
  if (await outsideHome(tx, bot, target)) throw new ToolError("forbidden", homeOnly(bot));
}

const admission = (tx: Tx) => tx`hashtextextended('hosted admission ' || current_setting('fleetd.team'), 0)`;

export async function requireHostedOrder(tx: Tx, orderId: string | undefined): Promise<void> {
  if (!orderId) return;
  const [bot] = await tx<ProjectRef[]>`select machine_id as "machineId", project_id as "projectId", pg_advisory_xact_lock_shared(${admission(tx)})
    from workstreams where n = ${numberOf("W", orderId) ?? 0}`;
  if (bot) await requireHome(tx, bot, RUNNER_ID);
}

export async function requireHostedIdle(tx: Tx, bot: ProjectRef): Promise<void> {
  await tx`select pg_advisory_xact_lock(${admission(tx)})`;
  const [starting] = await tx`select 1 from tasks t join leases l on l.name = 'start:T' || t.n
    left join slot_claims c on c.holder = 'T' || t.n
    where t.machine_id = ${bot.machineId} and t.project_id = ${bot.projectId} and l.expires_at >= now()
      and (c.place is distinct from 'local' or t.data #>> '{threadRef,machineId}' = ${RUNNER_ID}) limit 1`;
  if (starting) throw new ToolError("invalid", "An agent is starting on fleetd's computers. Wait for it to finish before turning this on.");
  const [active] = await tx`select 1 from ${computerSessions(tx)} s
    where (s.state <> 'stopped' or s.monitors <> '[]'::jsonb
      or exists (select 1 from ${computerStarts(tx)} st where st.session_id = s.session_id)
      or exists (select 1 from queued_writes where machine_id = ${RUNNER_ID} and thread_id = s.session_id)
      or exists (select 1 from ${computerRuns(tx)} r where r.session_id = s.session_id and r.info ->> 'status' in ('queued', 'starting', 'running', 'waiting')))
    and (exists (select 1 from workstreams w where w.machine_id = ${bot.machineId} and w.project_id = ${bot.projectId} and 'W' || w.n = s.launch ->> 'orderId')
      or exists (select 1 from tasks t where t.machine_id = ${bot.machineId} and t.project_id = ${bot.projectId}
        and t.thread_id = s.session_id and t.data #>> '{threadRef,machineId}' = ${RUNNER_ID})) limit 1`;
  if (active) throw new ToolError("invalid", "An agent can still run on fleetd's computers. Wait for its session to stop before turning this on.");
}

export async function offHomeAgent(tx: Tx, thread: ThreadRef): Promise<string | undefined> {
  const [bot] = await tx<ProjectRef[]>`select t.machine_id as "machineId", t.project_id as "projectId"
    from tasks t join project_settings s using (team_id, machine_id, project_id)
    where t.thread_id = ${thread.threadId} and t.data #>> '{threadRef,machineId}' = ${thread.machineId}
      and (t.machine_id <> ${thread.machineId} or t.machine_id = ${RUNNER_ID}) and s.own_machines_only limit 1`;
  return bot && homeOnly(bot);
}

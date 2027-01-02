import type { ProjectRef } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import { checkMachineRun, machineActivity, machineOutput, machineStatus, parseMachineRun } from "fleetd/shared/machine_run";
import { CAP_MACHINE_RUN, type MachineResult, type MachineRun } from "fleetd/shared/node_link";
import { CAP_RUNNER, RUNNER_ID } from "fleetd/shared/sandbox";
import { CAP_MAC_TOOL } from "fleetd/shared/screens_wire";
import { failure, type Service, type Tx } from "../area.ts";
import { recordActivity } from "../chat/activity.ts";
import { forEveryBot } from "../hidden.ts";
import { peopleCanRun } from "../keys/index.ts";
import type { LeadOp } from "../leads/calls.ts";
import { links } from "../link/links.ts";
import { machine, machineLink } from "../link/rows.ts";
import { DEAD_SECONDS } from "../liveness.ts";
import { lacking } from "./node_requires.ts";
import { requireHome } from "./own.ts";
import { keepPruned } from "./places.ts";
import { rolesOf, toolOn } from "./roles.ts";

const KEEP_MS = 30 * 60_000;

async function permitted(tx: Tx, bot: ProjectRef, target: string, reading: boolean) {
  await requireHome(tx, bot, target);
  const [found, link, [active]] = await Promise.all([
    machine(tx, target),
    machineLink(tx, target),
    tx`select 1 from projects p left join project_settings s using (team_id, machine_id, project_id)
      where p.machine_id = ${bot.machineId} and p.project_id = ${bot.projectId} and s.archived_ms is null`,
  ]);
  if (!active) throw new ToolError("forbidden", "Only an active bot can run machine commands.");
  const enabled = found?.agentsMac ? await toolOn(tx) : (await rolesOf(tx, target)).agents;
  checkMachineRun(target, {
    member: !!found,
    runner: target === RUNNER_ID || !!link?.capabilities.includes(CAP_RUNNER),
    allowed: enabled && (await peopleCanRun(tx, bot.machineId, target)),
    reason: enabled ? "not everyone using this bot has the same access there" : found?.agentsMac ? "the agents' Mac is turned off" : "this machine runs screens only",
    online: reading || (found?.status !== "offline" && !!link?.linked),
    capable: reading || (!!link && !lacking(CAP_MACHINE_RUN, link) && (!found?.agentsMac || link.capabilities.includes(CAP_MAC_TOOL))),
  });
  return link;
}

const lost = (target: string) => new ToolError("machine_offline", `Lost the command's result from ${target}. It may have run; check before retrying.`);

async function read(tx: Tx, bot: ProjectRef, target: string, handle: string, now: number) {
  const [row] = await tx<{ result: Record<string, unknown> | null; live: boolean }[]>`
    select result, exists (select 1 from instances i where i.instance_id = r.instance_id and i.seen_at > now() - make_interval(secs => ${DEAD_SECONDS})) as live
    from machine_runs r where handle = ${handle} and bot_machine = ${bot.machineId} and project_id = ${bot.projectId}
      and target_machine = ${target} and expires_ms > ${now}`;
  if (!row) throw new ToolError("not_found", `No such background command on ${target} for this bot. Results expire after 30 minutes.`);
  if (row.result?.lost || (!row.result && !row.live)) throw lost(target);
  if (row.result) return { handle, running: false, ...row.result };
  return { handle, running: true };
}

async function execute(service: Service, team: string, bot: ProjectRef, target: string, linkId: number, run: Omit<MachineRun, "id">, handle?: string) {
  const { clock, db } = service;
  const completed = await links(service).request(team, target, { t: "machine_run", id: "", ...run }, { linkId, waitSec: run.timeoutSec + 5 })
    .then((frame) => {
      const { id, stdout, stderr, exitCode, timedOut, truncated, error } = frame;
      if (typeof stdout !== "string" || typeof stderr !== "string" || (exitCode !== null && typeof exitCode !== "number") ||
        typeof timedOut !== "boolean" || typeof truncated !== "boolean" || (error !== undefined && typeof error !== "string")) return undefined;
      const reply: MachineResult = { id, stdout, stderr, exitCode, timedOut, truncated, ...(error ? { error } : {}) };
      return { result: machineOutput(reply, run.timeoutSec), status: machineStatus(reply) };
    })
    .catch(() => undefined);
  await db.transaction(team, async (tx) => {
    let current = bot;
    if (handle) {
      const [row] = await tx<{ bot_machine: string }[]>`update machine_runs set result = ${completed?.result ?? { lost: true }}::jsonb,
        expires_ms = ${clock.now() + KEEP_MS} where handle = ${handle} returning bot_machine`;
      if (row) current = { ...bot, machineId: row.bot_machine };
    }
    await recordActivity(tx, clock, current, machineActivity(target, run.command, completed?.status ?? "result lost"));
  });
  if (!completed) throw lost(target);
  return completed.result;
}

export const machineRun: LeadOp = async (service, team, caller, call) => {
  if (caller.agent.kind !== "lead") throw new ToolError("forbidden", "Only a bot's lead can run commands on a machine.");
  const bot = caller.projectRef;
  const { clock, db } = service;
  const parsed = parseMachineRun(call);
  const target = parsed.machine;
  if ("handle" in parsed) return db.transaction(team, async (tx) => {
    await permitted(tx, bot, target, true);
    return read(tx, bot, target, parsed.handle, clock.now());
  });
  const { run, background } = parsed;
  const handle = background ? crypto.randomUUID() : undefined;
  const linkId = await db.transaction(team, async (tx) => {
    const link = await permitted(tx, bot, target, false);
    if (!link) throw new ToolError("machine_offline", `${target} is offline.`);
    if (handle) {
      await tx`select pg_advisory_xact_lock(hashtextextended(${`machine_runs ${team}`}, 0))`;
      const [full] = await forEveryBot(tx, "the list's room is the whole workspace's", () => tx`select 1 from machine_runs where expires_ms > ${clock.now()} offset 127 limit 1`.execute());
      if (full) throw new ToolError("failed", "The workspace's background command list is full. Try again when older results expire.");
      await tx`insert into machine_runs (handle, bot_machine, project_id, target_machine, instance_id, expires_ms)
        values (${handle}, ${bot.machineId}, ${bot.projectId}, ${target}, ${service.instance.id}, ${clock.now() + (run.timeoutSec + 30) * 1000})`;
      await keepPruned(tx);
    }
    await recordActivity(tx, clock, bot, machineActivity(target, run.command, "started"));
    return link.linkId;
  });
  const done = execute(service, team, bot, target, linkId, run, handle);
  if (!handle) return done;
  void done.catch((error: unknown) => {
    if (!(error instanceof ToolError)) console.error(`machines: could not keep a background command result: ${failure(error)}`);
  });
  return { handle, running: true };
};

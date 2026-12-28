// Where a bot's lead runs now, and whose lead a thread is: a bot keeps its key (`leads.machine_id`, `project_id`) while
// its lead moves (`leads.thread_machine`), into a checkout of its own on the machine it moved to (`project_checkouts`,
// repo_name ''). An approved command runs on the bot's own machine all the same (`homeRun`). The hub's approvals
// `runTarget`, `resolveBot` and `threadMachine` (approvals/wire.ts), over Postgres.
import type { ProjectRef, ProjectRepo } from "fleetd/contracts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Tx } from "../area.ts";
import { computersAt, providedLimits } from "../plugs.ts";
import { botFolderThere } from "../plugs/leads.ts";
import { type AgentsOn, pickOf } from "../plugs/tasks.ts";

/** The machine the bot's lead runs on now, and the bot's id there: the bot itself while its lead never moved. */
export async function leadTarget(tx: Tx, r: ProjectRef): Promise<ProjectRef> {
  const [row] = await tx<{ machine_id: string; node_project_id: string | null }[]>`
    select l.run as machine_id, c.node_project_id
    from (select coalesce((select coalesce(thread_machine, machine_id) from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}), ${r.machineId}) as run) l
    left join project_checkouts c on c.bot_machine_id = ${r.machineId} and c.bot_project_id = ${r.projectId} and c.run_machine_id = l.run and c.repo_name = ''`;
  return { machineId: row?.machine_id ?? r.machineId, projectId: row?.node_project_id ?? r.projectId };
}

/** The bot's checkouts set up on `on`, a computer that isn't its own: their folders by the project each is of. */
async function checkoutsOn(tx: Tx, r: ProjectRef, on: string): Promise<Map<string, string>> {
  const rows = await tx<{ id: string; path: string }[]>`select node_project_id as id, workspace_root as path from project_checkouts
    where bot_machine_id = ${r.machineId} and bot_project_id = ${r.projectId} and run_machine_id = ${on} and updated_ms > 0`;
  return new Map(rows.map((row) => [row.id, row.path]));
}

/** The bot's `list` of repos, each with its folder on `on`, where the bot's lead runs, when it was set up there. */
export async function reposOn(tx: Tx, r: ProjectRef, list: ProjectRepo[], on: string): Promise<ProjectRepo[]> {
  if (on === r.machineId) return list;
  const there = await checkoutsOn(tx, r, on);
  return list.map((repo) => {
    const path = there.get(repo.checkout.projectId);
    return path === undefined ? repo : { ...repo, path };
  });
}

/** Whether fleetd's computers take no agent of a team with this pick and these limits, so that one of a bot with no
 * computer of its own runs where the bot's lead does. */
export const noneOfOurs = (pick: AgentsOn, limits: readonly { max: number }[]): boolean =>
  pick === "own_only" || (pick === "own_first" && !limits.some((l) => l.max > 0));

export async function followsLead(tx: Tx): Promise<boolean> {
  if (!computersAt.filled()) return true;
  const pick = await pickOf(tx);
  return noneOfOurs(pick, pick === "own_first" ? await providedLimits(tx, Date.now()) : []);
}

/**
 * Where an agent in `checkout` works, the bot's own folder or that of a repo added to it: there, or, for a bot with no
 * computer of its own (it was removed) that fleetd's computers don't take, in the bot's checkout of it on the computer
 * the lead runs on (`path`). `thread`: the computer its thread is on, which it stays on wherever the lead went.
 */
export async function worksIn(tx: Tx, r: ProjectRef, checkout: ProjectRef, thread?: string): Promise<{ checkout: ProjectRef; path?: string }> {
  if (checkout.machineId !== RUNNER_ID) return { checkout };
  const on = thread ?? (await leadTarget(tx, r)).machineId;
  if (on === RUNNER_ID) return { checkout };
  const path = (await checkoutsOn(tx, r, on)).get(checkout.projectId);
  return path === undefined || !(thread !== undefined || (await followsLead(tx))) ? { checkout } : { checkout: { machineId: on, projectId: checkout.projectId }, path };
}

/**
 * Where a lead's approved command (`gated_run`) runs: the bot's own machine, in the bot's workspace there, wherever its
 * lead session runs now. A lead moved to fleetd's computers or to another machine still asks for its bot's machine,
 * whose sinks and checkout the command is for; while that machine is down the command waits for it, then is refused
 * naming it. The hub's approvals `runTarget`.
 */
export async function homeRun(tx: Tx, r: ProjectRef): Promise<ProjectRef & { workspaceRoot?: string }> {
  const [p] = await tx<{ root: string | null }[]>`select data ->> 'workspaceRoot' as root from projects where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  const target = { machineId: r.machineId, projectId: r.projectId };
  if (p?.root) return { ...target, workspaceRoot: p.root };
  if (r.machineId !== RUNNER_ID) return target;
  // A bot on fleetd's computers with no folder on record yet: ask the `botFolderThere` plug.
  const root = botFolderThere(r.projectId);
  return root ? { ...target, workspaceRoot: root } : target;
}

/** The machine `threadId` of the bot `r` runs on: where its lead runs when it is the bot's lead, else the bot's own. */
export async function threadMachine(tx: Tx, r: ProjectRef, threadId: string): Promise<string> {
  const [row] = await tx<{ m: string }[]>`select coalesce(thread_machine, machine_id) as m from leads
    where machine_id = ${r.machineId} and project_id = ${r.projectId} and thread_id = ${threadId} limit 1`;
  return row?.m ?? r.machineId;
}

/** The bot whose thread `threadId` runs on `runMachine` under the node's project id `nodeProjectId`. */
export async function botOfThread(tx: Tx, runMachine: string, nodeProjectId: string, threadId: string): Promise<ProjectRef> {
  const [lead] = await tx<{ machine_id: string; project_id: string }[]>`select machine_id, project_id from leads
    where coalesce(thread_machine, machine_id) = ${runMachine} and thread_id = ${threadId} order by machine_id, project_id limit 1`;
  if (lead) return { machineId: lead.machine_id, projectId: lead.project_id };
  const [checkout] = await tx<{ bot_machine_id: string; bot_project_id: string }[]>`select bot_machine_id, bot_project_id from project_checkouts
    where run_machine_id = ${runMachine} and node_project_id = ${nodeProjectId} and repo_name = '' order by bot_machine_id, bot_project_id limit 1`;
  if (checkout) return { machineId: checkout.bot_machine_id, projectId: checkout.bot_project_id };
  return { machineId: runMachine, projectId: nodeProjectId };
}

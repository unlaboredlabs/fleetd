import type { HumanRequest, ProjectRef, Task, Workstream } from "fleetd/contracts";
import { nOf } from "fleetd/hub/approvals/request";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { LOCAL } from "fleetd/hub/slots/board";
import { ToolError } from "fleetd/shared/errors";
import { CAP_AGENTS_MAC, CAP_GATED_RESUME, CAP_GATED_TASK_RUN } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { allows, type Caller, numberOf, type Tx } from "../area.ts";
import { requireOrderAccount } from "../leads/requester.ts";
import { getKey } from "../keys/index.ts";
import { type MachineLink, machineLink, nodeKey } from "../link/area.ts";
import { lacking, requirement } from "../machines/node_requires.ts";
import { releasedCmp } from "../machines/node_update.ts";
import { outsideHome } from "../machines/own.ts";
import { ownRunners } from "../machines/own_runners.ts";
import { pickOf } from "../plugs/tasks.ts";
import { stopLease } from "../tasks/tasks.ts";

/** The refusal; `why` names the check that failed, as the agent detail's linked approval note does. */
export const unavailable = (why?: string) => new ToolError("forbidden",
  `The agent's linked computer, working folder or permissions could not be verified${why ? ` (${why.replace(/\.$/, "")})` : ""}. Nothing was sent to run.`,
  "Check the open order, the writer's folder and its linked computer's support for approved commands before asking again.");
const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;
const digest = (fields: unknown[]) => new Bun.CryptoHasher("sha256").update(JSON.stringify(fields)).digest("hex");

/** Taken before and after the node's read, and again under lock before sending. A relink may
 * change the socket but never the computer, the node version, the session or its checkout. */
export async function taskLocation(tx: Tx, bot: ProjectRef, orderId: string, taskId: string, caller?: LeadCaller) {
  const at = await location(tx, bot, orderId, taskId, true, caller);
  if (typeof at === "string") throw unavailable(at);
  return at;
}

/** The thread statuses of a writer whose folder an approved command may run in. A running writer between its turns
 * (it ended one to wait on CI or a wake) shows its latest run's outcome, completed, as a finished one does; its node
 * takes both (fleetd's node/gated/target.ts). One waiting on a permission prompt is neither. */
const threadStatuses = (state: Task["state"]) => (state === "done" ? ["completed"] : ["running", "completed"]);

const placement = "placement could not be verified.";
const noStarter = "this order has no bound starter: no person opened it, so no one can approve a command in its writers' folders.";
const unverified = "linked computer or session could not be verified.";

/** Why a writer's computer can't take an approved command now: it is not linked, its runner is not ready, it is still
 * catching up after linking, or the writer's session there is not one fleetd can verify. */
async function notReady(tx: Tx, machineId: string, link: MachineLink | undefined): Promise<string> {
  const [m] = await tx<{ name: string | null; status: string | null; caught_up: boolean | null }[]>`
    select m.data ->> 'name' as name, m.data ->> 'status' as status,
      (select l.live_link = l.link_id and l.caught_up is not null from machine_links l where l.machine_id = m.machine_id) as caught_up
    from machines m where m.machine_id = ${machineId}`;
  const name = m?.name || machineId;
  if (!link?.linked) return `${name} is not linked to fleetd now.`;
  if (!link.ready) return `${name} is linked, but its runner is not ready.`;
  if (!m?.caught_up || m.status !== "online") return `${name} is still catching up after linking; ask again in a moment.`;
  return `the writer's session or folder on ${name} could not be verified.`;
}

async function location(tx: Tx, bot: ProjectRef, orderId: string, taskId: string, held: boolean, caller?: LeadCaller) {
  const [row] = await tx<{ task: Task; work: Workstream; lead: string; via: string; generation: string }[]>`
    select t.data as task, w.data as work, l.thread_id as lead, l.session_generation as generation, coalesce(l.thread_machine, l.machine_id) as via
    from workstreams w join tasks t using (team_id, machine_id, project_id)
    join leads l using (team_id, machine_id, project_id) join projects p using (team_id, machine_id, project_id)
    where w.n = ${numberOf("W", orderId) ?? 0} and w.state = 'open' and w.machine_id = ${bot.machineId} and w.project_id = ${bot.projectId}
      and t.workstream_id = ${orderId} and t.n = ${numberOf("T", taskId) ?? 0} and t.state = t.data ->> 'state' and t.thread_id = t.data #>> '{threadRef,threadId}'
      and ((t.state = 'running' and exists (select 1 from slot_claims c where c.holder = ${taskId} and c.thread_id = t.thread_id
        and c.machine_id = t.machine_id and c.project_id = t.project_id and c.state = 'held' and coalesce(c.place, ${LOCAL}) = ${LOCAL} ${held ? tx`for share` : tx``}))
        or (t.state = 'done' and t.worktree is distinct from 'removed'
          and not exists (select 1 from slot_claims c where c.holder = ${taskId} or c.thread_id = t.thread_id)))
      and not exists (select 1 from project_settings s where s.machine_id = w.machine_id and s.project_id = w.project_id and s.archived_ms is not null)
      and not exists (select 1 from project_erases e where e.machine_id = w.machine_id and e.project_id = w.project_id)
      and not exists (select 1 from repos repo where repo.checkout_machine_id = w.machine_id and repo.checkout_project_id = w.project_id
        and (repo.machine_id, repo.project_id) <> (w.machine_id, w.project_id))
    ${held ? tx`for share of w, t, l, p` : tx``}`;
  if (!row?.lead) return placement;
  const { task, work } = row;
  if (task.state === "done" && (await tx`select 1 from leases where name like ${stopLease(taskId, "%")} and expires_at >= now() limit 1`).length) return placement;
  if (task.taskId !== taskId || task.workstreamId !== orderId || task.kind !== "write" || task.helperOf || task.screens || !task.threadRef?.threadId ||
      !same(task.projectRef, bot) || !same(work.projectRef, bot) || work.workstreamId !== orderId || work.state !== "open") return placement;
  // Its approver is the person who opened the order: one no person opened (from a lead's or another bot's words) has none.
  if (!work.startedBy?.personId) return noStarter;
  if (caller) {
    if (caller.agent.kind !== "lead" || row.lead !== caller.threadId || row.via !== caller.via) throw unavailable("the call is not from this bot's current lead session");
    await requireOrderAccount(tx, work);
  }
  const { machineId, threadId } = task.threadRef;
  if (machineId === RUNNER_ID || await outsideHome(tx, bot, machineId)) return placement;
  let projectId = bot.projectId;
  if (task.repoId !== undefined) {
    const [repo] = await tx<{ checkout_project_id: string }[]>`select checkout_project_id from repos where machine_id = ${bot.machineId}
      and project_id = ${bot.projectId} and 'R' || n = ${task.repoId} and checkout_machine_id = ${machineId} ${held ? tx`for share` : tx``}`;
    if (!repo) return placement;
    projectId = repo.checkout_project_id;
  } else if (bot.machineId !== machineId) return placement;
  const key = await nodeKey(tx, machineId, held);
  if (!key?.fingerprint || !key.pubKey) return unverified;
  const [at] = await tx<{ name: string; root: string; link_id: string }[]>`
    select m.data ->> 'name' as name, p.data ->> 'workspaceRoot' as root, l.link_id
    from machine_links l join machines m using (team_id, machine_id) join threads th using (team_id, machine_id)
    join projects p using (team_id, machine_id, project_id)
    where l.machine_id = ${machineId} and l.live_link = l.link_id and l.caught_up is not null
      and th.thread_id = ${threadId} and th.project_id = ${projectId}
      and m.data ->> 'status' = 'online' and coalesce(m.data ->> 'runner', 'false') = 'false'
      and th.data ->> 'status' = any(${tx.array(threadStatuses(task.state), "text")}) and th.data ->> 'stale' = 'false'
      and not exists (select 1 from tasks other where other.thread_id = ${threadId} and other.data #>> '{threadRef,machineId}' = ${machineId} and other.n <> ${numberOf("T", taskId) ?? 0})
    ${held ? tx`for share of l, m, th, p` : tx``}`;
  const link = await machineLink(tx, machineId);
  // The writer is this bot's: its computer is named, and what it lacks, so the lead and the approver know what to wait for.
  if (!link?.ready || !at?.name || !at.root || Number(at.link_id) !== link.linkId) return await notReady(tx, machineId, link);
  if ((releasedCmp(link.nodeVersion, `${requirement(CAP_GATED_TASK_RUN).since}+00000000`) ?? -1) < 0 ||
      lacking(CAP_GATED_TASK_RUN, link) || !link.capabilities.includes(CAP_GATED_RESUME) || link.capabilities.includes(CAP_AGENTS_MAC) ||
      !(await ownRunners(tx)).includes(machineId) || (await pickOf(tx)) === "hosted_only") return `${at.name} can't take approved commands in a writer's folder (its node version or abilities, or the workspace's computer settings).`;
  const starter = work.startedBy.personId;
  const owner = [bot.machineId, bot.projectId, row.lead, row.via, row.generation, starter, taskId];
  const folder = [task.repoId, orderId, machineId, at.name, projectId, at.root, threadId, key.pubKey, key.fingerprint, link.nodeVersion];
  const identity = digest([...owner, ...folder]);
  const legacyIdentity = digest([...owner, task.attempt, ...folder]);
  return { machineId, machineName: at.name, projectId, threadId, orderId, taskId, identity, legacyIdentity, starter, linkId: link.linkId, lead: row.lead, via: row.via, finished: task.state === "done" };
}

export async function linkedApprovalNote(tx: Tx, task: Task, work: Workstream): Promise<string> {
  if (!work.startedBy?.personId) return noStarter;
  if (task.state !== "running" && task.state !== "done") return "writer is not running or finished.";
  const at = await location(tx, task.projectRef, task.workstreamId, task.taskId, false);
  return typeof at === "string" ? at : "cloud checks passed; folder and approval permissions not verified.";
}

export type Location = Awaited<ReturnType<typeof taskLocation>>;

/** Re-read the approving device, not another device of the same person, and keep it and its
 * membership live until dispatch. Chat routing and names are not authority. */
export async function authorized(tx: Tx, bot: ProjectRef, at: Location, keyId: string, personId: string | undefined): Promise<boolean> {
  if (!personId || at.starter !== personId) return false;
  const [live] = await tx`select 1 from agent_keys k join people p using (team_id, person_id)
    where k.key_id = ${keyId} and k.person_id = ${personId} and k.revoked_ms is null and p.removed_ms is null for share of p, k`;
  const caller: Caller | undefined = live && await getKey(tx, keyId);
  return caller?.kind === "human" && allows(caller, "operate", bot.machineId) && allows(caller, "operate", at.machineId);
}

type TaskCommand = NonNullable<HumanRequest["taskGated"]>;
export const stamp = (at: Location, s: TaskCommand, binding: string) =>
  digest([at.identity, s.taskId, s.machineId, s.machineName, s.cwd, binding, s.argv, s.timeoutSec, s.class, s.reason, s.confirmationId]);

export async function confirmedLocation(tx: Tx, r: HumanRequest, keyId?: string, personId?: string): Promise<Location & { binding: string }> {
  const s = r.taskGated;
  if (!s || r.gated || !r.workstreamId) throw unavailable();
  const at = await taskLocation(tx, r.projectRef, r.workstreamId, s.taskId);
  const [asked] = await tx<{ target_binding: string | null; target_stamp: string | null }[]>`
    select target_binding, target_stamp from chat_gated_asked where request_n = ${nOf(r.requestId) ?? 0} and asked_on = ${at.machineId} for share`;
  if (!asked?.target_binding || (asked.target_stamp !== stamp(at, s, asked.target_binding) &&
      asked.target_stamp !== stamp({ ...at, identity: at.legacyIdentity }, s, asked.target_binding))) throw unavailable();
  if (keyId !== undefined && !(await authorized(tx, r.projectRef, at, keyId, personId))) throw unavailable();
  return { ...at, binding: asked.target_binding };
}

// project_remove: removes the checkouts of its repos with it, erases
// the project (project_lead/erase.rs, one rule for every project since D310), and asks each hub it is linked to to revoke its
// link. A project whose machine the hub no longer has is only forgotten in the hub.
import type { ProjectRef, ProjectRemoveInput } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { CAP_PROJECT_ERASE, CAP_PROJECT_SETTINGS } from "../../shared/node_link.ts";
import { botPeople, requireBotAdmin } from "../api/bot_admin.ts";
import { requireRole, whoOf } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import { offline, unknownProject } from "../api/refusals.ts";
import type { Caller } from "../api/registry.ts";
import { executors } from "../executor/index.ts";
import { projectRemove } from "../executor/projects.ts";
import { fromExecutor } from "../executor/tools.ts";
import { link } from "../link/index.ts";
import { asked, erase } from "../project_lead/erase.ts";
import * as repos from "../repos/store.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { otherCheckouts } from "./repos.ts";
import { tooOld } from "./settings.ts";

const ERASED =
  "Erased: its chat, memory, skills, approvals and purchases, asks and decisions, orders and tasks, automations, kept browser " +
  "sign-ins, transcripts, attachments and screen recordings";

export async function remove(hub: Hub, caller: Caller, input: ProjectRemoveInput): Promise<{ ok: true; next: string }> {
  const m = input.machineId;
  requireRole(caller, "operate", m);
  const r = { machineId: m, projectId: input.projectId };
  requireBotAdmin(hub, caller, r, "remove");
  const project = store(hub).projectGet(r);
  if (!project) {
    if (store(hub).machineGet(m) && !executors(hub).isConnected(m)) throw offline(m);
    throw unknownProject(r);
  }
  // Read now: its node's answer below already takes it out of the list, and its chat with it.
  const tell = teller(hub, caller, r);
  // Collect all machines holding a checkout of this bot (its original machine if still present, plus any machine it moved to).
  const checkoutsByMachine = new Map<string, { projectId: string; own: boolean }[]>();
  for (const ck of store(hub).checkoutList(r)) {
    const list = checkoutsByMachine.get(ck.runMachineId) ?? [];
    if (!list.some((x) => x.projectId === ck.nodeProjectId)) {
      list.push({ projectId: ck.nodeProjectId, own: ck.repoName === "" });
    }
    checkoutsByMachine.set(ck.runMachineId, list);
  }
  if (store(hub).machineGet(m)) {
    const list = checkoutsByMachine.get(m) ?? [];
    if (!list.some((x) => x.projectId === input.projectId)) list.unshift({ projectId: input.projectId, own: true });
    for (const checkout of otherCheckouts(hub, r)) {
      if (repos.holders(hub.db.conn, checkout).every((h) => h.project.machineId === r.machineId && h.project.projectId === r.projectId)) {
        if (!list.some((x) => x.projectId === checkout.projectId)) list.push({ projectId: checkout.projectId, own: false });
      }
    }
    checkoutsByMachine.set(m, list);
  }
  // If no machine holding a checkout of this bot still exists in the workspace, forget and erase in the hub directly.
  const existingMachines = [...checkoutsByMachine.keys()].filter((id) => store(hub).machineGet(id) !== undefined);
  if (existingMachines.length === 0) {
    const gone = forgetGone(hub, r);
    tell();
    return gone;
  }
  // Primary machine to check capability/connectivity: the machine currently running its lead if present, else the first existing machine.
  const leadMachine = hub.db.conn
    .query<{ m: string }, [string, string]>("SELECT coalesce(thread_machine, machine_id) AS m FROM leads WHERE machine_id = ? AND project_id = ?")
    .get(r.machineId, r.projectId)?.m;
  const primary = (leadMachine && existingMachines.includes(leadMachine) ? leadMachine : existingMachines[0])!;
  if (!executors(hub).isConnected(primary)) throw offline(primary);
  const removeWorktrees = input.removeWorktrees === true;
  if (removeWorktrees && !link(hub).can(primary, CAP_PROJECT_SETTINGS)) throw tooOld(primary);
  const removeFolder = input.removeFolder === true;
  if (!link(hub).can(primary, CAP_PROJECT_ERASE)) {
    throw new ToolError(
      "invalid",
      `Update fleetd on ${primary} first: its node is too old to erase a bot, so nothing was deleted`,
      `Run fleetd update on ${primary}, then delete it again.`,
    );
  }
  const title = project.title;
  // Marked first: should the node remove it but its answer never come, the hub still erases it (project_lead/erase.ts `run`).
  asked(hub, r);
  const pending: { machineId: string; projectId: string; own: boolean }[] = [];
  for (const machineId of existingMachines) {
    if (machineId !== primary && (!executors(hub).isConnected(machineId) || !link(hub).can(machineId, CAP_PROJECT_ERASE))) continue;
    for (const item of checkoutsByMachine.get(machineId) ?? []) {
      pending.push({ machineId, projectId: item.projectId, own: item.own });
    }
  }
  const once = async () => {
    while (pending.length > 0) {
      const item = pending[0]!;
      await projectRemove(hub, item.machineId, item.projectId, removeWorktrees, item.own, removeFolder && item.own).catch((e) => {
        if (item.machineId === primary) throw fromExecutor(e);
      });
      pending.shift();
    }
    erase(hub, r, `${whoOf(caller)} removed the bot ${title === undefined ? `${input.projectId}` : `"${title}"`}`);
    // If the original identity machine was already gone, the node's `project_removed` on `primary` didn't drop `r`.
    if (store(hub).projectGet(r) !== undefined) {
      store(hub).machineProjectForget(r);
      events(hub).append({
        at: isoMs(hub.clock.now()),
        type: "project.removed",
        machineId: r.machineId,
        projectId: r.projectId,
        summary: `Bot "${title}" was removed`,
        data: { title },
      });
    }
    tell();
  };
  const next = removeFolder
    ? `${ERASED}, and its folder with everything in it.`
    : `${ERASED}. Its folder, files and branches stay on the machine.`;
  const work = once();
  const quick = await Promise.race([work.then(() => true), pause(removeTiming.answerWithinMs).then(() => false)]);
  if (!quick) void inBackground(work, once, primary, title ?? input.projectId);
  return { ok: true, next };
}

/** How long Delete waits on the bot's node before it answers, the rest going on in the background; and the wait before
 * each background try after the first (times its count). Tests shorten them. */
export const removeTiming = { answerWithinMs: 5_000, retryMs: 15_000 };
/** The background tries of a delete its node didn't finish. */
const BACKGROUND_TRIES = 3;

const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms).unref?.());

/** A delete that goes on after its answer: its first try, then up to BACKGROUND_TRIES - 1 more. Never throws. */
async function inBackground(first: Promise<void>, again: () => Promise<void>, m: string, name: string): Promise<void> {
  let attempt: Promise<void> = first;
  for (let tries = 1; ; tries++) {
    try {
      await attempt;
      return;
    } catch (error) {
      if (tries >= BACKGROUND_TRIES) {
        console.warn(`deleting the bot ${name} on ${m} didn't finish after ${tries} tries: ${(error as Error).message}`);
        return;
      }
      await pause(removeTiming.retryMs * tries);
      attempt = again();
    }
  }
}

/**
 * What tells the bot's other people (who wrote in its chat or started its orders, read before it goes) who deleted it,
 * once it is gone: `project.erased`, which their apps and phones notify.
 */
function teller(hub: Hub, caller: Caller, r: ProjectRef): () => void {
  const title = store(hub).projectGet(r)?.title ?? r.projectId;
  const people = botPeople(hub, r, caller.person?.personId);
  const name = caller.person?.name ?? caller.name;
  return () =>
    events(hub).append({
      at: isoMs(hub.clock.now()),
      type: "project.erased",
      machineId: r.machineId,
      summary: `${name} deleted the bot ${title}`,
      attention: "loud",
      data: { projectId: r.projectId, title, people, ...(caller.person ? { by: caller.person } : {}) },
    });
}

/**
 * A project of a machine the hub no longer has (removed before `machine remove` forgot its rows): no node holds its
 * files to stop or remove, so the hub erases what it holds of it (as for every project) and forgets its rows
 * (`machineProjectForget`), and says so with project.removed. Another machine's project under the same id stays.
 */
function forgetGone(hub: Hub, r: ProjectRef): { ok: true; next: string } {
  const project = store(hub).projectGet(r);
  if (!project) throw unknownProject(r);
  erase(hub, r);
  store(hub).machineProjectForget(r);
  events(hub).append({
    at: isoMs(hub.clock.now()),
    type: "project.removed",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: `Bot "${project.title}" on ${r.machineId} was forgotten: its machine was removed`,
    data: { title: project.title },
  });
  return {
    ok: true,
    next: `${r.machineId} is no longer in the workspace, so no machine held its files: fleetd forgot the bot, its chat and its settings.`,
  };
}

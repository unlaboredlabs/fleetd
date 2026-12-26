// project_remove: removes the checkouts of its repos with it, erases
// the project (project_lead/erase.rs, one rule for every project since D310), and asks each hub it is linked to to revoke its
// link. A project whose machine the hub no longer has is only forgotten in the hub.
//
// Delete answers at once: the bot is marked (project_lead/erase.ts `asked`), which takes it out of every list
// (`projectsShown`), and `project.removed` has every app read its list again. Its machines stop its agents (a busy one
// takes its claude's few seconds to stop) and take it out in the background, then the hub erases it. A delete a
// restart or a lost machine cut off picks up again with the same ask once its machine is linked (`follow`).
import type { ProjectRef, ProjectRemoveInput } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { CAP_PROJECT_ERASE, CAP_PROJECT_SETTINGS } from "../../shared/node_link.ts";
import { botPeople, requireBotAdmin } from "../api/bot_admin.ts";
import { requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import { offline, unknownProject } from "../api/refusals.ts";
import type { Caller } from "../api/registry.ts";
import { executors } from "../executor/index.ts";
import { projectRemove } from "../executor/projects.ts";
import { fromExecutor } from "../executor/tools.ts";
import { link } from "../link/index.ts";
import { asked, beingDeleted, erase, type EraseAsk, stillAsked } from "../project_lead/erase.ts";
import * as repos from "../repos/store.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { projectAt } from "./discover.ts";
import { otherCheckouts } from "./repos.ts";
import { tooOld } from "./settings.ts";

const ERASED =
  "Erased: its chat, memory, skills, variables, approvals and purchases, asks and decisions, orders and tasks, automations, kept browser " +
  "sign-ins, MCP sign-ins, transcripts, attachments and screen recordings";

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
  const ask: EraseAsk = {
    removeWorktrees: input.removeWorktrees === true,
    removeFolder: input.removeFolder === true,
    by: { name: caller.person?.name ?? caller.name, ...(caller.person ? { personId: caller.person.personId } : {}) },
  };
  const next = ask.removeFolder ? `${ERASED}, and its folder with everything in it.` : `${ERASED}. Its folder, files and branches stay on the machine.`;
  // A second Delete of a bot already going: the first one goes on.
  if (inFlight.has(key(r))) return { ok: true, next };
  const where = plan(hub, r);
  // If no machine holding a checkout of this bot still exists in the workspace, forget and erase in the hub directly.
  if (where === undefined) {
    // Read now: forgetting it takes it out of the list, and its chat with it.
    const tell = teller(hub, r, ask.by);
    const gone = forgetGone(hub, r, ask.by);
    tell();
    return gone;
  }
  if (!executors(hub).isConnected(where.primary)) throw offline(where.primary);
  if (ask.removeWorktrees && !link(hub).can(where.primary, CAP_PROJECT_SETTINGS)) throw tooOld(where.primary);
  if (!link(hub).can(where.primary, CAP_PROJECT_ERASE)) {
    throw new ToolError(
      "invalid",
      `Update fleetd on ${where.primary} first: its node is too old to erase a bot, so nothing was deleted`,
      `Run fleetd update on ${where.primary}, then delete it again.`,
    );
  }
  // Marked first, with what was asked: from here on it is in no list, and should the node remove it but its answer never
  // come, or the hub restart before it does, the delete is finished later (`resume`, project_lead/erase.ts `run`).
  asked(hub, r, ask);
  // Every app reads its list again now and finds the bot gone, and its open chat says who deleted it; its machine stops its agents and takes it out after.
  events(hub).append({
    at: isoMs(hub.clock.now()),
    type: "project.removed",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: `Bot "${project.title}" was deleted`,
    data: { title: project.title, by: ask.by },
  });
  start(hub, r, ask);
  return { ok: true, next };
}

/** The deletes this hub process is finishing, by `key`: one at a time for a bot. */
const inFlight = new Map<string, Promise<void>>();

/** Settles once every delete this process is finishing now has finished or given up; for tests. */
export const deletesSettled = async (): Promise<void> => void (await Promise.all(inFlight.values()));
const key = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

/**
 * Where a bot's delete goes: every machine still in the workspace holding a checkout of it, each with the node projects
 * to take out there (its own first on its own machine, with the checkouts of its other repos no other bot holds), and
 * the machine whose answer counts (the one running its lead, else the first). Undefined when no such machine is left.
 */
function plan(hub: Hub, r: ProjectRef): { primary: string; machines: string[]; checkouts: Map<string, { projectId: string; own: boolean }[]> } | undefined {
  const m = r.machineId;
  const checkouts = new Map<string, { projectId: string; own: boolean }[]>();
  for (const ck of store(hub).checkoutList(r)) {
    const list = checkouts.get(ck.runMachineId) ?? [];
    if (!list.some((x) => x.projectId === ck.nodeProjectId)) {
      list.push({ projectId: ck.nodeProjectId, own: ck.repoName === "" });
    }
    checkouts.set(ck.runMachineId, list);
  }
  if (store(hub).machineGet(m)) {
    const list = checkouts.get(m) ?? [];
    if (!list.some((x) => x.projectId === r.projectId)) list.unshift({ projectId: r.projectId, own: true });
    for (const checkout of otherCheckouts(hub, r)) {
      if (repos.holders(hub.db.conn, checkout).every((h) => h.project.machineId === r.machineId && h.project.projectId === r.projectId)) {
        if (!list.some((x) => x.projectId === checkout.projectId)) list.push({ projectId: checkout.projectId, own: false });
      }
    }
    checkouts.set(m, list);
  }
  const machines = [...checkouts.keys()].filter((id) => store(hub).machineGet(id) !== undefined);
  if (machines.length === 0) return undefined;
  const leadMachine = hub.db.conn
    .query<{ m: string }, [string, string]>("SELECT coalesce(thread_machine, machine_id) AS m FROM leads WHERE machine_id = ? AND project_id = ?")
    .get(r.machineId, r.projectId)?.m;
  const primary = (leadMachine && machines.includes(leadMachine) ? leadMachine : machines[0])!;
  return { primary, machines, checkouts };
}

/**
 * Finishes a delete asked for, in the background: its machines stop its agents and take it out, then the hub erases
 * it and tells its other people. Never throws; a delete that doesn't finish keeps its mark and is picked up again
 * (`resume`) when its machine comes back or the hub starts.
 */
function start(hub: Hub, r: ProjectRef, ask: EraseAsk): void {
  const k = key(r);
  if (inFlight.has(k)) return;
  // Read now: once its node has taken it out, its chat goes with it.
  const tell = teller(hub, r, ask.by);
  const title = store(hub).projectGet(r)?.title ?? r.projectId;
  const where = plan(hub, r);
  const pending: { machineId: string; projectId: string; own: boolean }[] = [];
  for (const machineId of where?.machines ?? []) {
    if (machineId !== where!.primary && (!executors(hub).isConnected(machineId) || !link(hub).can(machineId, CAP_PROJECT_ERASE))) continue;
    for (const item of where!.checkouts.get(machineId) ?? []) pending.push({ machineId, projectId: item.projectId, own: item.own });
  }
  const once = async () => {
    while (pending.length > 0) {
      const item = pending[0]!;
      await projectRemove(hub, item.machineId, item.projectId, ask.removeWorktrees, item.own, ask.removeFolder && item.own).catch((e) => {
        if (item.machineId === where?.primary) throw fromExecutor(e);
      });
      pending.shift();
    }
    erase(hub, r, `${ask.by?.name ?? "Someone"} removed the bot "${title}"`);
    // If the original identity machine was already gone, the node's `project_removed` on `primary` didn't drop `r`.
    if (store(hub).projectGet(r) !== undefined) {
      store(hub).machineProjectForget(r);
      events(hub).append({
        at: isoMs(hub.clock.now()),
        type: "project.removed",
        machineId: r.machineId,
        projectId: r.projectId,
        summary: `Bot "${title}" was removed`,
        data: { title, by: ask.by },
      });
    }
    tell();
  };
  inFlight.set(
    k,
    inBackground(once, where?.primary ?? r.machineId, title).finally(() => inFlight.delete(k)),
  );
}

/**
 * Picks up the deletes a restart or a lost machine cut off: each bot whose delete was asked for and that the hub still
 * has, once the machine whose answer counts is linked. At the hub's start and each time a machine comes online.
 */
export function resume(hub: Hub): number {
  let n = 0;
  for (const { r, ask } of stillAsked(hub)) {
    if (inFlight.has(key(r))) continue;
    const where = plan(hub, r);
    // No machine of it is left (removed from the workspace while its delete waited): no node holds its files any more,
    // so the hub finishes it alone, as a delete of a bot on a removed machine does.
    if (where === undefined) {
      const tell = teller(hub, r, ask.by);
      forgetGone(hub, r, ask.by);
      tell();
      n++;
      continue;
    }
    if (!executors(hub).isConnected(where.primary) || !link(hub).can(where.primary, CAP_PROJECT_ERASE)) continue;
    start(hub, r, ask);
    n++;
  }
  return n;
}

/**
 * Runs `resume` at the hub's start, each time a machine links (`machine.online`, `machine.degraded`) and each time one
 * leaves the workspace (`machine.removed`), until the hub stops.
 */
export function follow(hub: Hub): void {
  const again = () => {
    try {
      const n = resume(hub);
      if (n > 0) console.info(`projects: picked up ${n} bot deletes that hadn't finished`);
    } catch (error) {
      console.warn(`projects: unfinished bot deletes weren't picked up: ${(error as Error).message}`);
    }
  };
  const unsubscribe = events(hub).subscribe((event) => {
    if (event.type === "machine.removed") queueMicrotask(again);
    // Degraded is linked too: its runner's trouble doesn't keep its node from taking a bot out. The machine is announced
    // before its node has taken the hub's subscription (`isConnected`), and no second announcement follows once it has:
    // the pickup waits for that.
    if ((event.type === "machine.online" || event.type === "machine.degraded") && event.machineId !== undefined) {
      executors(hub)
        .awaitLive(event.machineId, hub.shutdown.signal)
        .then(again, () => undefined);
    }
  });
  hub.shutdown.signal.addEventListener("abort", unsubscribe, { once: true });
  again();
}

/** How long adding a folder again waits for the delete of the bot that had it to finish. */
const READD_WAIT_MS = 30_000;

/**
 * Before `path` on `m` is added as a bot: when the bot that has it is being deleted, waits for that delete to finish
 * (its agents take a few seconds to stop), so the folder becomes a new bot rather than the one going. A delete that
 * doesn't finish in time (its machine went away) is refused, nothing added.
 */
export async function untilDeleted(hub: Hub, m: string, path: string): Promise<void> {
  const projectId = projectAt(hub, m, path);
  if (projectId === undefined) return;
  const r = { machineId: m, projectId };
  if (!beingDeleted(hub, r)) return;
  const title = store(hub).projectGet(r)?.title ?? projectId;
  const going = inFlight.get(key(r));
  if (going !== undefined) await Promise.race([going, pause(READD_WAIT_MS)]);
  const now = projectAt(hub, m, path);
  if (now !== undefined && beingDeleted(hub, { machineId: m, projectId: now })) {
    throw new ToolError(
      "invalid",
      `${path} on ${m} is still the bot ${title}, which is being deleted, so nothing was added`,
      `Add the folder again once ${m} has finished deleting ${title}.`,
    );
  }
}

/** The wait before each background try after the first (times its count). Tests shorten it. */
export const removeTiming = { retryMs: 15_000 };
/** The background tries of a delete before it waits for its machine to come back or the hub to start again. */
const BACKGROUND_TRIES = 3;

const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms).unref?.());

/** A delete that goes on after its answer: up to BACKGROUND_TRIES tries. Never throws. */
async function inBackground(again: () => Promise<void>, m: string, name: string): Promise<void> {
  for (let tries = 1; ; tries++) {
    try {
      await again();
      return;
    } catch (error) {
      if (tries >= BACKGROUND_TRIES) {
        console.warn(`deleting the bot ${name} on ${m} didn't finish after ${tries} tries: ${(error as Error).message}`);
        return;
      }
      await pause(removeTiming.retryMs * tries);
    }
  }
}

/**
 * What tells the bot's other people (who wrote in its chat or started its orders, read before it goes) who deleted it,
 * once it is gone: `project.erased`, which their apps and phones notify.
 */
function teller(hub: Hub, r: ProjectRef, by: EraseAsk["by"]): () => void {
  const title = store(hub).projectGet(r)?.title ?? r.projectId;
  const people = botPeople(hub, r, by?.personId);
  const name = by?.name ?? "Someone";
  return () =>
    events(hub).append({
      at: isoMs(hub.clock.now()),
      type: "project.erased",
      machineId: r.machineId,
      summary: `${name} deleted the bot ${title}`,
      attention: "loud",
      data: { projectId: r.projectId, title, people, ...(by?.personId !== undefined ? { by: { personId: by.personId, name: by.name } } : {}) },
    });
}

/**
 * A project of a machine the hub no longer has (removed before `machine remove` forgot its rows): no node holds its
 * files to stop or remove, so the hub erases what it holds of it (as for every project) and forgets its rows
 * (`machineProjectForget`), and says so with project.removed. Another machine's project under the same id stays.
 */
function forgetGone(hub: Hub, r: ProjectRef, by: EraseAsk["by"]): { ok: true; next: string } {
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
    data: { title: project.title, by },
  });
  return {
    ok: true,
    next: `${r.machineId} is no longer in the workspace, so no machine held its files: fleetd forgot the bot, its chat and its settings.`,
  };
}

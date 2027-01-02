// project_remove (the hub's hub/projects/remove.ts): removes the checkouts of its repos with it, erases the project
// (./erase.ts) and has each hub it is linked to revoke its link. A project whose machine the team no longer has is
// only forgotten.
//
// Delete answers at once, as the hub's: the bot is marked with what was asked (./erase.ts `asked`), which takes it
// out of every list (store.ts `projectsList` with `shown`), `project.removed` has every app read its list again, and
// a job (`DELETE_JOB`) does the rest: its node stops its agents and takes it out (a busy one takes its claude's few
// seconds to stop; on hosted sandboxes its computers and stored copies go too), then
// the hub erases it. The job is a row, so a delete an instance's restart cut off goes on on another, and one whose
// node is offline goes on once it is back; a mark with no job (from before) gets one at the projects loop's pass
// (`resumeDeletes`).
//
// What differs from the hub: once the node has answered, the cache drops the project and `project.removed` is told
// in the erase's own transaction, where the hub waits for the node's `project_removed` report: so the project is
// gone on every instance when the job ends, and the report that follows finds nothing left to tell. In that
// transaction the erase goes first, then the cache and the events (./erase.ts, lock order).
import { posix } from "node:path";
import { offline } from "fleetd/hub/api/refusals";
import type { ProjectRef, ProjectRemoveInput } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { CAP_FOLDER_CHECKED, CAP_PROJECT_ERASE, CAP_PROJECT_SETTINGS } from "fleetd/shared/node_link";
import { jsPrefix } from "fleetd/shared/text";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, append, bySystem, type Caller, failure, type NewEvent, type OutsideJob, outsideJob, requireRole, soonKind, type Tx, unknownProject, viewing } from "../area.ts";
import { type Ctx, fromMachine, inTx, linkOf, nodeCall } from "./discover.ts";
import { addedErased, askOf, asked, awaitErase, elsewhere, erase, type EraseAsk, erasedSummary, type Leave, tellErased, thin } from "./erase.ts";
import { otherCheckouts } from "./repos.ts";
import { type Seams, STAND_INS } from "./seams.ts";
import { settleTrains, tooOld } from "./settings.ts";
import { LEAVE_JOB, projectForget, projectGet, repos, takenAt } from "./store.ts";

/** A project's removal on its node: its worktrees and folder go only when asked. */
export const REMOVE_TIMEOUT_MS = 70_000;

/** How a delete's job tries its node again within one try, before the job's own backoff. Tests set shorter ones. */
export const REMOVE_WAIT = { tries: 3, againMs: 10_000 };

const ERASED =
  "Erased: its chat, memory, skills, variables, approvals and purchases, asks and decisions, orders and tasks, automations, kept browser " +
  "sign-ins, MCP sign-ins, transcripts, attachments and screen recordings";

/** The cache drops the project, and `project.removed` says so (executor `pruneProjects`): an erased one's without its name. */
async function removed(tx: Tx, c: Pick<Ctx, "clock">, r: ProjectRef, erased: boolean): Promise<NewEvent> {
  const title = (await projectGet(tx, r))?.title ?? r.projectId;
  await projectForget(tx, r);
  return {
    at: isoMs(c.clock.now()),
    type: "project.removed",
    machineId: r.machineId,
    projectId: r.projectId,
    ...(erased ? { summary: erasedSummary(r.machineId) } : { summary: jsPrefix(`Bot "${title}" on ${r.machineId} was removed`, 200), data: { title } }),
  };
}

/**
 * The bot's people other than `except`, still on the team: who wrote in its chat or started one of its orders (the
 * hub's bot_admin.ts `botPeople`). Read before it is erased, to tell them.
 */
async function botPeople(tx: Tx, r: ProjectRef, except: string | undefined): Promise<string[]> {
  const rows = await tx<{ p: string }[]>`
    select distinct x.p from (
      select data #>> '{person,personId}' as p from chat_messages
        where machine_id = ${r.machineId} and project_id = ${r.projectId} and data ->> 'author' = 'human'
      union
      select data #>> '{startedBy,personId}' as p from workstreams where machine_id = ${r.machineId} and project_id = ${r.projectId}
    ) x join people on people.person_id = x.p and people.removed_ms is null
    where x.p is not null order by x.p`;
  return rows.map((row) => row.p).filter((p) => p !== except);
}

/** The job that finishes a bot's delete after its answer: `{ machineId, projectId }`, what it asked kept with its mark. */
export const DELETE_JOB = "projects.delete";
// Its nodes' part starts as Delete commits, not at the next round of the jobs loop.
soonKind(DELETE_JOB);
soonKind(LEAVE_JOB);

// A machine removal must see every delete already accepted before it moves the surviving bots.
// Also serializes forgetGone for two bots that share a checkout. Take before any erase turn or row.
async function lockForget(tx: Tx): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended('fleetd.forget ' || current_setting('fleetd.team'), 0))`;
}

export async function remove(c: Ctx, caller: Caller, input: ProjectRemoveInput): Promise<{ ok: true; next: string }> {
  const m = input.machineId;
  requireRole(caller, "operate", m);
  const r = { machineId: m, projectId: input.projectId };
  const machines = await inTx(c, (tx) => c.seams.machines.list(tx));
  if (!machines.some((x) => x.machineId === m)) {
    if ((await inTx(c, (tx) => projectGet(tx, r))) === undefined) throw unknownProject(r);
    // For the whole workspace: a bot the caller doesn't see may hold one of its repos too, which then stays.
    return await viewing(bySystem("what a deleted bot leaves goes from every bot, also one its remover doesn't see"), () =>
      inTx(c, async (tx) => {
        await lockForget(tx);
        const ask = await askFor(tx, c, caller, r, { removeWorktrees: input.removeWorktrees === true, removeFolder: input.removeFolder === true });
        // For the other computers it worked on, which the erase has told (./erase.ts).
        await asked(tx, c.clock, r, ask);
        const gone = await forgetGone(tx, c, r, ask);
        await tellErased(tx, r, ask);
        return gone;
      }),
    );
  }
  const link = await linkOf(c, m);
  if (!link.linked) throw offline(m);
  const removeWorktrees = input.removeWorktrees === true;
  if (removeWorktrees && !link.can(CAP_PROJECT_SETTINGS)) throw tooOld(m);
  // Every project is erased on its node too, which must know how; its folder goes only
  // if asked.
  const hosted = m === RUNNER_ID;
  const removeFolder = input.removeFolder === true;
  if (!link.can(CAP_PROJECT_ERASE)) {
    throw new ToolError("invalid", `Update fleetd on ${m} first: its node is too old to erase a bot, so nothing was deleted`, `Run fleetd update on ${m}, then delete it again.`);
  }
  // Nor is its folder kept behind a delete that went through, where its node can't tell whether another bot works in it.
  if (removeFolder && !hosted && !link.can(CAP_FOLDER_CHECKED)) {
    throw new ToolError("invalid", `Update fleetd on ${m} first: it is too old to check that no other bot works in this folder, so nothing was deleted`, `Run fleetd update on ${m}, then delete it again, or delete the bot without its folder.`);
  }
  // Marked first, with what was asked and who to tell (its name and people read now, before its node takes it out):
  // from here on it is in no list, and the job finishes it. A second Delete while one goes on adds nothing.
  const ask = await inTx(c, async (tx) => {
    await lockForget(tx);
    if ((await projectGet(tx, r)) === undefined) throw unknownProject(r);
    const first = (await askOf(tx, r)) === undefined;
    const ask = await askFor(tx, c, caller, r, { removeWorktrees, removeFolder });
    await asked(tx, c.clock, r, ask);
    await queueDelete(tx, r);
    if (first) {
      // Who, and the name it had, for the apps that have it open now: the erase takes both out of the log.
      await append(tx, c.clock, { at: isoMs(c.clock.now()), type: "project.removed", machineId: m, projectId: r.projectId, summary: erasedSummary(m), data: { title: ask.title, ...byOf(ask) } });
    }
    return ask;
  });
  // On the team's hosted sandboxes nothing of the bot is left for a person to reach: its folder goes too.
  const next = hosted
    ? `${ERASED}, its computers, and its folder on fleetd's computers with everything in it. It can't be brought back.${staysOn(ask.folderStays)}`
    : removeFolder
      ? `${ERASED}, and its folder with everything in it.`
      : `${ERASED}. Its folder, files and branches stay on the machine.`;
  return { ok: true, next };
}

/** How soon a delete whose node is offline looks again. */
const OFFLINE_AGAIN_MS = 60_000;
/** How soon a leave waits again while its reconnected node finishes sending its snapshot and `caught_up`. */
const CATCHUP_AGAIN_MS = 5_000;

/** How long adding a folder again waits for the delete of the bot that had it to finish. */
export const READD_WAIT = { ms: 30_000, everyMs: 250 };

/**
 * Before `path` on `m` is added as a bot: when the bot that has it is being deleted, waits for that delete to finish
 * (its agents take a few seconds to stop), so the folder becomes a new bot rather than the one going. A delete that
 * doesn't finish in time (its machine went away) is refused, nothing added.
 */
export async function untilDeleted(c: Ctx, m: string, path: string): Promise<void> {
  for (let waited = 0; ; waited += READD_WAIT.everyMs) {
    const going = await inTx(c, async (tx) => {
      const projectId = await takenAt(tx, m, path);
      if (projectId === undefined) return undefined;
      const ask = await askOf(tx, { machineId: m, projectId });
      return ask === undefined ? undefined : (ask.title ?? projectId);
    });
    if (going === undefined) return;
    if (waited >= READD_WAIT.ms) {
      throw new ToolError(
        "invalid",
        `${path} on ${m} is still the bot ${going}, which is being deleted, so nothing was added`,
        `Add the folder again once ${m} has finished deleting ${going}.`,
      );
    }
    await Bun.sleep(READD_WAIT.everyMs);
  }
}

/** Who asked for the delete, as `project.removed` names them: a person, or a script's key by its name alone. */
const byOf = ({ by }: EraseAsk) => (by ? { by: by.person ?? { name: by.name } } : {});

/** What a delete's answer says of the computers its folder stays on though its removal was asked. */
const staysOn = (computers: readonly string[] = []) =>
  computers.length === 0 ? "" : ` Its folder on ${computers.join(" and ")} stays: fleetd is too old there to check that no other bot works in it.`;

/** The other computers with a folder of the bot whose node, as it last said, can't tell whether another bot works in it. */
async function unchecked(tx: Tx, c: Ctx, r: ProjectRef): Promise<string[]> {
  const team = await c.seams.machines.list(tx);
  const out = new Set<string>();
  for (const { machineId, folder } of await elsewhere(tx, r)) {
    if (folder === undefined || !team.some((x) => x.machineId === machineId)) continue;
    if (!(await c.seams.machines.link(tx, machineId))?.capabilities.includes(CAP_FOLDER_CHECKED)) out.add(machineId);
  }
  return [...out];
}

/** What a delete asks, with who asked and the bot's name, other people and added repos, read before it goes. */
async function askFor(tx: Tx, c: Ctx, caller: Caller, r: ProjectRef, what: { removeWorktrees: boolean; removeFolder: boolean }): Promise<EraseAsk> {
  return {
    ...what,
    by: { name: caller.person?.name ?? caller.name, ...(caller.person ? { person: caller.person } : {}) },
    title: (await projectGet(tx, r))?.title ?? r.projectId,
    people: await botPeople(tx, r, caller.person?.personId),
    // Asked for again, with those that went since.
    added: [...new Set([...((await askOf(tx, r))?.added ?? []), ...(await otherCheckouts(tx, r)).map((x) => x.projectId)])],
    ...(what.removeFolder && r.machineId === RUNNER_ID ? { folderStays: await unchecked(tx, c, r) } : {}),
  };
}

const refOf = (data: unknown): ProjectRef | undefined => {
  const d = data as { machineId?: unknown; projectId?: unknown } | null;
  return typeof d?.machineId === "string" && typeof d.projectId === "string" ? { machineId: d.machineId, projectId: d.projectId } : undefined;
};

/** Queues the job that finishes `r`'s delete, unless one is queued already. */
async function queueDelete(tx: Tx, r: ProjectRef): Promise<void> {
  const queued = await tx`select 1 from jobs where kind = ${DELETE_JOB} and data ->> 'machineId' = ${r.machineId} and data ->> 'projectId' = ${r.projectId}`;
  if (queued.length === 0) await addJob(tx, DELETE_JOB, { machineId: r.machineId, projectId: r.projectId });
}

/**
 * Gives each delete still asked for whose bot is still here and that no job finishes a job: a mark from before
 * deletes answered at once. From the projects loop's pass. How many it queued.
 */
export async function resumeDeletes(tx: Tx): Promise<number> {
  const rows = await tx<{ machine_id: string; project_id: string }[]>`
    select e.machine_id, e.project_id from project_erases e
    where exists (select 1 from projects p where p.machine_id = e.machine_id and p.project_id = e.project_id)
      and not exists (select 1 from jobs j where j.kind = ${DELETE_JOB} and j.data ->> 'machineId' = e.machine_id and j.data ->> 'projectId' = e.project_id)`;
  for (const row of rows) await addJob(tx, DELETE_JOB, { machineId: row.machine_id, projectId: row.project_id });
  return rows.length;
}

/**
 * The delete's job: its node takes it out, then the hub erases it and tells its other people. A node that fails is
 * tried REMOVE_WAIT.tries times in a try, then the job's own backoff (src/jobs.ts) tries again, for as long as the
 * delete is asked for: once its node is back, or on another instance after a restart. Each step is safe to run again.
 */
export function deleteJob(seams: Seams): OutsideJob {
  return outsideJob(
    async ({ service, team }, job) => {
      const r = refOf(job.data);
      if (r === undefined) return;
      const c: Ctx = { service, team, seams, clock: service.clock };
      const ask = await inTx(c, (tx) => askOf(tx, r));
      // Finished already: a pass erased it once its node's word that it was gone came.
      if (ask === undefined) return;
      await finishDelete(c, r, ask);
    },
    { key: (job) => { const r = refOf(job.data); return r === undefined ? DELETE_JOB : `${DELETE_JOB} ${r.machineId}/${r.projectId}`; } },
  );
}

/**
 * The checkouts of the bot's added repos that no other bot holds, by their ids: they go with it. One being deleted too
 * holds none any more, or of two deleted at once each would leave them to the other.
 */
async function heldAlone(tx: Tx, r: ProjectRef): Promise<string[]> {
  const out: string[] = [];
  for (const checkout of await otherCheckouts(tx, r)) {
    let alone = true;
    for (const { project } of await repos.holders(tx, checkout)) {
      if (!(project.machineId === r.machineId && project.projectId === r.projectId) && (await askOf(tx, project)) === undefined) alone = false;
    }
    if (alone) out.push(checkout.projectId);
  }
  return out;
}

/**
 * Tries at the worktrees of an erased bot's sessions that their computer won't remove yet: a command still runs in one, or
 * it has commits that are nowhere else, which a node keeps for seven days before it puts them aside. A minute apart,
 * then twice as long each time, at most a day: about ten days in all.
 */
const WORKTREE_TRIES = 20;
const DAY_SECONDS = 24 * 60 * 60;

/** Whether `path` is the folder `root` or in it, however each is written. A link is known to their computer alone. */
const isWithin = (root: string, path: string): boolean => {
  const from = posix.relative(root, path);
  return from !== ".." && !from.startsWith("../");
};

/**
 * Takes an erased bot off another computer it worked on: its sessions, variables and what fleetd kept of it there. One
 * that is offline is told once it is back, and one that left the team has nothing to tell. What a living bot has there
 * under the same id (its own, or a repo both have) stays, and only the erased one's sessions are stopped; so does a
 * folder another bot works in. A job without a `projectId` is of sessions alone.
 */
export function leaveJob(seams: Seams): OutsideJob {
  return outsideJob(
    async ({ service, team }, job) => {
      const { machineId, projectId, folder, threads, removeWorktrees, removeFolder, tries = 0 } = job.data as Leave;
      const c: Ctx = { service, team, seams, clock: service.clock };
      const go = await inTx(c, async (tx) => {
        if (machineId !== RUNNER_ID && !(await c.seams.machines.list(tx)).some((x) => x.machineId === machineId)) return undefined;
        if (projectId === undefined) return { stays: true, used: false, caughtUp: true };
        // A repo taken out of a bot leaves that bot's checkout of it behind, which holds it no longer.
        const living = await tx`select 1 from projects where machine_id = ${machineId} and project_id = ${projectId}
          union all select 1 from repos where checkout_machine_id = ${machineId} and checkout_project_id = ${projectId}
          union all select 1 from project_checkouts c where run_machine_id = ${machineId} and node_project_id = ${projectId} and (repo_name = ''
            or exists (select 1 from repos k where k.machine_id = c.bot_machine_id and k.project_id = c.bot_project_id and k.checkout_project_id = c.node_project_id))`;
        const others = await tx<{ root: string }[]>`select data ->> 'workspaceRoot' as root from projects where machine_id = ${machineId}
          union all select workspace_root from project_checkouts where run_machine_id = ${machineId} and node_project_id <> ${projectId}`;
        // Wait for the node's reconnect snapshot to commit before removing the leave job, or a stale snapshot arriving
        // right after `leaveJob` finishes would no longer see the job in `leaving()` and would recreate the erased bot.
        const caughtUp = machineId === RUNNER_ID || (await tx`select 1 from machine_links where machine_id = ${machineId} and live_link = link_id and caught_up is not null`).length > 0;
        return { stays: living.length > 0, used: folder !== undefined && others.some(({ root }) => isWithin(folder, root)), caughtUp };
      });
      if (!go || (go.stays && threads.length === 0)) return;
      const link = await linkOf(c, machineId);
      if (!link.linked) throw Object.assign(offline(machineId), { retryAtMs: c.clock.now() + OFFLINE_AGAIN_MS });
      if (projectId !== undefined && !go.stays) {
        if (!go.caughtUp) throw Object.assign(new Error(`${machineId} is still catching up`), { retryAtMs: c.clock.now() + CATCHUP_AGAIN_MS });
        const files = { ...(removeWorktrees ? { removeWorktrees } : {}), ...(removeFolder && !go.used && link.can(CAP_FOLDER_CHECKED) ? { removeFolder } : {}) };
        await nodeCall(c, machineId, "project", { op: "project_remove", projectId, erase: true, ...files }, REMOVE_TIMEOUT_MS);
        return;
      }
      // Loaded when it runs: it reaches areas that load this one.
      const { stopThread } = await import("../tasks/follow.ts");
      // A session's worktree goes only once nothing runs in it.
      const known: string[] = [];
      for (const threadId of threads) if (await stopThread(service, team, { machineId, threadId }, false, false, true)) known.push(threadId);
      if (!removeWorktrees) return;
      const asked = await Promise.allSettled(known.map((threadId) => stopThread(service, team, { machineId, threadId }, true)));
      const kept = known.filter((_, i) => asked[i]!.status === "rejected");
      if (kept.length === 0) return;
      const why = failure(asked.find((x) => x.status === "rejected")!.reason);
      console.warn(`projects: an erased bot's worktrees stay on ${machineId}${tries < WORKTREE_TRIES ? " for now" : ""} (${kept.join(", ")}): ${why}`);
      // A job of its own, for what is left: a wait, not a failing job, and the bots' repo there is no business of it.
      if (tries < WORKTREE_TRIES) await inTx(c, (tx) => addJob(tx, LEAVE_JOB, { machineId, threads: kept, removeWorktrees, tries: tries + 1 } satisfies Leave, Math.min(60 * 2 ** tries, DAY_SECONDS)));
    },
    { key: (job) => { const { machineId, projectId, threads } = job.data as Leave; return `${LEAVE_JOB} ${machineId}/${projectId ?? threads.join()}`; } },
  );
}

async function finishDelete(c: Ctx, r: ProjectRef, ask: EraseAsk): Promise<void> {
  const m = r.machineId;
  const machines = await inTx(c, (tx) => c.seams.machines.list(tx));
  // Its machine left the team while its delete waited: no node holds its files any more, so it is forgotten here.
  if (!machines.some((x) => x.machineId === m)) {
    await inTx(c, async (tx) => {
      await lockForget(tx);
      if (!(await awaitErase(tx, r))) return;
      if ((await projectGet(tx, r)) !== undefined) await forgetGone(tx, c, r, ask);
      else {
        await erase(tx, c.seams.erasing, r);
        await addedErased(tx, c.seams.erasing, r, ask.added);
        await settleTrains(tx, [r]);
      }
      await tellErased(tx, r, ask);
    });
    return;
  }
  // Its node is offline: the job looks again in a minute, as a wait rather than a failed try, so the delete goes on
  // soon after the node is back, however long it was away.
  const link = await linkOf(c, m);
  if (!link.linked) throw Object.assign(offline(m), { retryAtMs: c.clock.now() + OFFLINE_AGAIN_MS });
  // The checkouts of its other repos go with it, each a node project of its own, unless another project also holds
  // one. Whether it ran on fleetd's computers too is read before the erase deletes those rows; the team's other
  // computers it worked on are told after the erase (`leaveJob`).
  const { checkouts, onHosted } = await inTx(c, async (tx) => {
    const there = m === RUNNER_ID ? [] : await tx`select 1 from leads where machine_id = ${m} and project_id = ${r.projectId} and thread_machine = ${RUNNER_ID}
      union all select 1 from project_checkouts where bot_machine_id = ${m} and bot_project_id = ${r.projectId} and run_machine_id = ${RUNNER_ID}`;
    return { checkouts: await heldAlone(tx, r), onHosted: there.length > 0 };
  });
  const callOf = (projectId: string) => {
    const own = projectId === r.projectId;
    return {
      op: "project_remove" as const,
      projectId,
      ...(ask.removeWorktrees ? { removeWorktrees: true } : {}),
      ...(own ? { erase: true } : {}),
      ...(ask.removeFolder && own && (m === RUNNER_ID || link.can(CAP_FOLDER_CHECKED)) ? { removeFolder: true } : {}),
    };
  };
  // Each try asks only for what is still left. The bot goes last: once it is gone a pass erases it with its mark, and no
  // later try would know of a checkout still left.
  const left = [...checkouts, r.projectId];
  const take = async () => {
    while (left.length > 0) {
      await nodeCall(c, m, "project", callOf(left[0]!), REMOVE_TIMEOUT_MS);
      left.shift();
    }
    if (onHosted && (await linkOf(c, RUNNER_ID)).linked) {
      await nodeCall(c, RUNNER_ID, "project", { op: "project_remove", projectId: r.projectId, erase: true }, REMOVE_TIMEOUT_MS).catch((e: unknown) =>
        console.warn(`projects: ${r.projectId}'s hosted sessions weren't erased during delete: ${failure(e)}`),
      );
    }
  };
  for (let attempt = 1; ; attempt++) {
    try {
      await take();
      break;
    } catch (e) {
      if (attempt >= REMOVE_WAIT.tries) throw fromMachine(e);
      console.warn(`projects: ${r.projectId}'s delete on ${m} failed, try ${attempt}: ${failure(e)}; tried again in ${REMOVE_WAIT.againMs / 1000} s`);
      await Bun.sleep(REMOVE_WAIT.againMs);
    }
  }
  // A pass of the projects loop may have the erase under way: the node's word that the bot is gone sets one off on
  // every instance. Then this waits for it, and erases the bot itself if that erase failed (./erase.ts `awaitErase`):
  // the removal and its project.erased are told only once the bot is erased.
  await thin((work) => inTx(c, work), r);
  await inTx(c, async (tx) => {
    const ours = await awaitErase(tx, r);
    if (ours) await erase(tx, c.seams.erasing, r);
    // The loop or machine removal already sent project.erased. A machine still here
    // can have checkouts left for this job to forget.
    else if (!(await c.seams.machines.list(tx)).some((x) => x.machineId === m)) return;
    const tell = await finishErasure(tx, c, r, ask, checkouts, ours);
    await tell();
  });
}

// The machine may go before its delete job gets here. Finish under the original key, while the
// rows that identify its other checkouts and stored objects are still here.
async function finishErasure(tx: Tx, c: Pick<Ctx, "clock" | "seams">, r: ProjectRef, ask: EraseAsk, checkouts: string[], notify = true) {
  const others = checkouts.map((projectId) => ({ machineId: r.machineId, projectId }));
  const events: NewEvent[] = [];
  // As erased, the last word on each: what is left of one is then known for a deleted bot's.
  for (const other of others) events.push(await removed(tx, c, other, true));
  events.push(await removed(tx, c, r, true));
  await addedErased(tx, c.seams.erasing, r, ask.added ?? checkouts);
  // A machine removal still has other bots' tasks to lock. Take the events counter after them.
  return async () => {
    for (const event of events) await append(tx, c.clock, event);
    await settleTrains(tx, [r, ...others]);
    if (notify) await tellErased(tx, r, { ...ask, added: ask.added?.filter((projectId) => !checkouts.includes(projectId)) });
  };
}

/** Take the same turns as the delete jobs, before the settings lock or any rows. If a job
 * already has its turn we wait for it to commit, then find its mark gone. */
export async function lockDeletes(tx: Tx, machineId: string): Promise<ProjectRef[]> {
  await lockForget(tx);
  const rows = await tx<{ project_id: string }[]>`select project_id from project_erases where machine_id = ${machineId} order by project_id`;
  const pending: ProjectRef[] = [];
  for (const { project_id: projectId } of rows) {
    const r = { machineId, projectId };
    if (await awaitErase(tx, r)) pending.push(r);
  }
  return pending;
}

/** The node is leaving. Finish any deletes it hasn't answered before moving the rest. */
export async function finishDeletes(tx: Tx, clock: Ctx["clock"], pending: ProjectRef[]) {
  const notices = [];
  for (const r of pending) {
    const ask = await askOf(tx, r);
    if (!ask) continue;
    const checkouts = await heldAlone(tx, r);
    await erase(tx, STAND_INS.erasing, r);
    notices.push(await finishErasure(tx, { clock, seams: STAND_INS }, r, ask, checkouts));
  }
  return notices;
}

/**
 * A project of a machine the team no longer has: no node holds its files, so what is kept of it is erased and its
 * rows forgotten, and project.removed says so. Another machine's project under the same id stays.
 */
async function forgetGone(tx: Tx, c: Ctx, r: ProjectRef, ask: EraseAsk): Promise<{ ok: true; next: string }> {
  const project = await projectGet(tx, r);
  if (!project) throw unknownProject(r);
  const checkouts = await heldAlone(tx, r);
  const team = await c.seams.machines.list(tx);
  const others = [...new Set((await elsewhere(tx, r)).map((x) => x.machineId))].filter((m) => team.some((x) => x.machineId === m));
  await erase(tx, c.seams.erasing, r);
  for (const projectId of checkouts) await append(tx, c.clock, await removed(tx, c, { machineId: r.machineId, projectId }, false));
  await projectForget(tx, r);
  await addedErased(tx, c.seams.erasing, r, ask.added ?? checkouts);
  await settleTrains(tx, [r, ...checkouts.map((projectId) => ({ machineId: r.machineId, projectId }))]);
  await append(tx, c.clock, {
    at: isoMs(c.clock.now()),
    type: "project.removed",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: `Bot "${project.title}" on ${r.machineId} was forgotten: its machine was removed`,
    data: { title: project.title, ...byOf(ask) },
  });
  if (others.length > 0) {
    const files = ask.removeFolder && others.some((x) => !ask.folderStays?.includes(x)) ? "with its folder there unless another bot works in it" : "where its folder stays";
    return { ok: true, next: `fleetd forgot the bot, its chat and its settings, and takes it off ${others.join(" and ")}, ${files}, as soon as that is online.${staysOn(ask.folderStays)}` };
  }
  return { ok: true, next: `${r.machineId} is no longer in the workspace, so no machine held its files: fleetd forgot the bot, its chat and its settings.` };
}

// Regenerating instead of bouncing (the hub's hub/train/regen.ts). A repo that commits `.fleetd/regenerate.json` on
// its base names its generated files, the commands that make them and its migrations directory. A ready PR that
// conflicts with its base, or adds a migration that sorts before the base's newest, is then rebased by the train in a
// scratch worktree of the repo's checkout on the team's machine, its generated files made again, and the result pushed
// to the PR as the train's own commit (./regen_script.ts, the hub's script). The new head goes through review and CI
// as any push does (the step's moved head: a patch that changed is reviewed again). A conflict anywhere else, a command
// that fails or output that differs each time goes back to the author, as a conflict does without a config. So does a
// migration named as one the base took since the branch forked, with other content (`AUTHORS`).
//
// What guards it on the hub, and what does here:
// - Its `train_waits` row of kind `regen` per Change (running, pushed, failed at a head): the same rows here, so a
//   failed one isn't tried again and an export carries them as the hub's.
// - Its background task, one at a time per checkout (`regenTurns`). Here the keyed outside job `train.regen`, keyed by
//   the checkout, so two never run in one checkout on any instance, and a long run holds no transaction. What the job
//   needs beside the hub's row is a row of `train_regens`, gone once it ends.
// - Its machine reached in-process. Here through the node link by whichever instance holds the machine
//   (./checkout.ts `rebaseIn`, the hub's `commands.run`). A machine that is offline, or whose link drops mid-run,
//   isn't a failure here: the run waits (`offline_after`, the team's newest event then) and is queued again by the
//   machine's next `machine.linked` or `machine.online` (`wake`, the area's `events` hook), never polled; a step that
//   finds the machine linked again queues it too, for a notice that was lost. It waits at most UNREACHABLE_MS (a job
//   due then): still offline, it ends as the hub's run ends on a machine it can't reach, and the PR goes back.
// - A regeneration running when the hub stopped is tried again: here its job is, by the frame. One whose machine is
//   removed loses its row with the machine's (src/machines/forget.ts) and ends as failed at the step's next look.
import { isOwn } from "fleetd/shared/git_host";
import type { Change } from "fleetd/contracts";
import { UNREACHABLE_MS } from "fleetd/hub/tasks/recovery";
import { isoMs } from "fleetd/hub/store/time";
import { fixYourPr } from "fleetd/hub/train/prompts";
import { short } from "fleetd/hub/train/rules";
import { WAIT_REGEN } from "fleetd/hub/train/states";
import { addJob, append, failure, outsideJob, perInstance, type Service, type Tx } from "../area.ts";
import { type Looks, lookAgain } from "../follower.ts";
import { access, onGithub } from "../hosts/index.ts";
import { holder } from "../link/rows.ts";
import { type TrainDeps, update } from "./changes.ts";
import { Away, type Checkout, checkoutAt, checkoutOf, rebaseIn } from "./checkout.ts";
import { type FileSpec, repoFile } from "./files.ts";
import { GithubUnavailable, type Pull } from "./host.ts";
import * as records from "./records.ts";
import * as prompts from "./prompts.ts";
import { CONFIG_PATH, earlyMigrations, parseRegenerate, type Regenerate } from "./regen_script.ts";
import { wake as wakeLead } from "./wake.ts";
import { warnHourly } from "./warn.ts";

export const REGEN_JOB = "train.regen";
/** Where a regeneration of a Change at a head stands (the hub's `Regen`). */
type Regen = "running" | "pushed" | "failed";
/** What the train does with a Change that conflicts with its base (the hub's `Conflict`). */
export type Conflict = "regenerating" | "bounced";
/** The note a Change carries while the train regenerates it (the hub's `REGENERATING`). */
export const REGENERATING = "the train is rebasing it and regenerating its generated files";
/**
 * How the script's refusal of a migration begins that is named as one the base took, with other content: only its author
 * can settle it, so the PR goes back even where it conflicts with nothing. Left in line, it would merge with both.
 */
const AUTHORS = "it adds ";
/** The `train_waits` kind that keeps the head whose added migrations were read (the hub's `migrationsRead`). */
const READ_WAIT = "regen_read";
/** The machine events a waiting run goes again at. */
const BACK = ["machine.linked", "machine.online"];

/** What the repo's train asks for once the Change may go on: the repo's step (./merge.ts `scheduleStep`). */
export type Kick = (tx: Tx, repo: string, atMs: number) => Promise<void>;

const CONFIG: FileSpec<Regenerate> = {
  path: CONFIG_PATH,
  parse: parseRegenerate,
  unusable: (repo, base, why) => `train: the regenerate config of ${repo} ${base} is not used: ${why}`,
  unread: (repo, base, why) => `train: the regenerate config of ${repo} ${base} not read: ${why}`,
};

/** The base's `.fleetd/regenerate.json` (the hub's `regenerateConfig`): undefined without one, null on a failed or unusable read. */
export async function regenerateConfig(deps: TrainDeps, service: Service, team: string, repo: string, base: string): Promise<Regenerate | undefined | null> {
  const read = await repoFile(deps.github, service, team, repo, base, CONFIG);
  return read?.kind === "used" ? read.value : read?.kind === "none" ? undefined : null;
}

/** Where the regeneration of the Change at its current head stands, if one began. */
async function regenOf(tx: Tx, c: Change): Promise<Regen | undefined> {
  const [w] = await tx<{ head: string; state: string }[]>`select head, state from train_waits where change_id = ${c.changeId} and kind = ${WAIT_REGEN}`;
  return w && w.head === c.headSha && ["running", "pushed", "failed"].includes(w.state) ? (w.state as Regen) : undefined;
}

/**
 * Where the regeneration of the Change stands, read for a step: a run waiting for its machine is queued again when
 * the machine is linked now, for a `machine.linked` notice that never came.
 */
async function looked(service: Service, team: string, c: Change): Promise<Regen | undefined> {
  return await service.db.transaction(team, async (tx) => {
    const r = await regenOf(tx, c);
    if (r !== "running") return r;
    const [waiting] = await tx<{ machine_id: string; checkout: string; offline_after: string | null }[]>`
      select machine_id, checkout, offline_after from train_regens where change_id = ${c.changeId} and head = ${c.headSha} for update`;
    if (!waiting) {
      // Its machine was removed (src/machines/forget.ts takes its row): it can't run, so it ended, as one refused.
      await tx`update train_waits set state = 'failed' where change_id = ${c.changeId} and kind = ${WAIT_REGEN} and head = ${c.headSha} and state = 'running'`;
      console.info(`train: could not regenerate ${c.changeId}: the machine of its checkout was removed`);
      return "failed";
    }
    if (waiting.offline_after !== null && (await holder(tx, waiting.machine_id))) {
      await tx`update train_regens set offline_after = null, offline_since_ms = null where change_id = ${c.changeId}`;
      await addJob(tx, REGEN_JOB, { changeId: c.changeId, head: c.headSha, checkout: waiting.checkout });
    }
    return r;
  });
}

/**
 * The Change conflicts with its base (`why` completes "it ..."): "regenerating" when the train regenerates it, or does
 * already; "bounced" when it doesn't (no usable config, a fork's branch, a regeneration that failed at this head), and
 * the caller sends it back as it does any conflict.
 */
export async function conflicted(deps: TrainDeps, service: Service, team: string, change: Change, pull: Pull, why: string): Promise<Conflict> {
  // Checkout regeneration force-pushes to the PR branch. A direct change leaves its writer’s branch alone.
  if (isOwn(change.prNumber)) return "bounced";
  const r = await looked(service, team, change);
  if (r === "running" || r === "pushed") return "regenerating";
  if (r === undefined && (await startRegen(deps, service, team, change, pull, why, true))) return "regenerating";
  return "bounced";
}

/** Before a ready Change is taken: one whose PR adds a migration that sorts too early is regenerated first (true), or returned to the writer (the reason). */
export async function earlyMigration(deps: TrainDeps, service: Service, team: string, change: Change, pull: Pull): Promise<boolean | string> {
  const r = await looked(service, team, change);
  if (r === "running" || r === "pushed") return true;
  if (r === "failed") return false;
  const [read] = await service.db.transaction(team, (tx) => tx`select 1 from train_waits where change_id = ${change.changeId} and kind = ${READ_WAIT} and head = ${change.headSha}`);
  if (read) return false;
  const repo = change.repo;
  const base = pull.base.ref;
  const config = await regenerateConfig(deps, service, team, repo, base);
  if (config?.migrations === undefined) return false;
  const dir = config.migrations;
  let added: string[];
  try {
    added = await deps.github.addedFiles(service, team, repo, change.prNumber);
  } catch (error) {
    if (error instanceof GithubUnavailable) throw error;
    warnHourly(service, `${team} files ${change.changeId}`, (error as Error).message, `train: the PR's files not read for ${change.changeId}: ${(error as Error).message}`);
    return false;
  }
  const prefix = `${dir.replace(/\/+$/, "")}/`;
  let early: string[] = [];
  if (added.some((p) => p.startsWith(prefix))) {
    try {
      early = earlyMigrations(config, added, await deps.github.fileNames(service, team, repo, dir, base));
    } catch (error) {
      if (error instanceof GithubUnavailable) throw error;
      warnHourly(service, `${team} migrations ${change.changeId}`, (error as Error).message, `train: the base's migrations not read for ${change.changeId}: ${(error as Error).message}`);
      return false;
    }
  }
  if (early.length && isOwn(change.prNumber)) return `adds ${early.join(", ")} that sorts before ${base}'s newest migration`;
  await service.db.transaction(team, (tx) => tx`
    insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${change.changeId}, ${READ_WAIT}, ${repo}, ${change.headSha}, ${service.clock.now()}, 'read')
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms`);
  if (early.length === 0) return false;
  return startRegen(deps, service, team, change, pull, `adds ${early.join(", ")} that sorts before ${base}'s newest migration`, false);
}

/** Starts the Change's regeneration at its head, as a job; false when its repo has no usable config. */
async function startRegen(deps: TrainDeps, service: Service, team: string, change: Change, pull: Pull, why: string, bounce: boolean): Promise<boolean> {
  const sameRepo = pull.head.repo?.full_name.toLowerCase() === change.repo.toLowerCase();
  if (!sameRepo || pull.head.sha.toLowerCase() !== change.headSha) return false;
  const config = await regenerateConfig(deps, service, team, change.repo, pull.base.ref);
  if (!config) return false;
  const { clock } = service;
  return await service.db.transaction(team, async (tx) => {
    // One that began at this head already is that one.
    const began = await tx`
      insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${change.changeId}, ${WAIT_REGEN}, ${change.repo}, ${change.headSha}, ${clock.now()}, 'running')
      on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state where train_waits.head <> excluded.head
      returning 1`;
    if (began.length === 0) return true;
    const at = await checkoutOf(tx, change.repo, change.projectRef);
    const checkout = `${at.machineId}/${at.projectId}`;
    await tx`
      insert into train_regens (change_id, head, why, bounce, checkout, machine_id) values (${change.changeId}, ${change.headSha}, ${why}, ${bounce}, ${checkout}, ${at.machineId})
      on conflict (team_id, change_id) do update set head = excluded.head, why = excluded.why, bounce = excluded.bounce, checkout = excluded.checkout, machine_id = excluded.machine_id, offline_after = null, offline_since_ms = null`;
    console.info(`train: regenerating ${change.changeId} instead of sending it back: ${why}`);
    await update(tx, clock, change.changeId, undefined, (c) => ({ ...c, lastError: records.errorText(`it ${why}; ${REGENERATING}`) }));
    await addJob(tx, REGEN_JOB, { changeId: change.changeId, head: change.headSha, checkout });
    return true;
  });
}

/** A run's job; `since` makes it the end of the wait for its machine found offline then (`offline_since_ms`). */
type RegenData = { changeId: string; head: string; checkout: string; since?: number };
type Run = Checkout & { change: Change; why: string; bounce: boolean; away: boolean };
type Outcome = { ok: true; sha: string; pull: Pull } | { ok: false; why: string };
/** The states of a Change still in line, which a regeneration may change (the hub's `ours`). */
const LINE: Change["state"][] = ["queued", "reviewing", "ready", "rebasing"];

/**
 * `train.regen`: the Change's regeneration on its checkout's machine, one at a time per checkout (the job's key), no
 * transaction open while the machine runs it. What it found is written once, by the run whose row it still is.
 */
export const regenJob = (deps: TrainDeps, kick: Kick) =>
  outsideJob(
    async ({ team, service }, job) => {
      const data = job.data as RegenData;
      const run = await service.db.transaction(team, async (tx): Promise<Run | undefined> => {
        const [row] = await tx<{ why: string; bounce: boolean; machine_id: string; checkout: string; offline_after: string | null; offline_since_ms: string | null }[]>`
          select why, bounce, machine_id, checkout, offline_after, offline_since_ms from train_regens where change_id = ${data.changeId} and head = ${data.head}`;
        const [w] = await tx<{ head: string; state: string }[]>`select head, state from train_waits where change_id = ${data.changeId} and kind = ${WAIT_REGEN}`;
        // Gone, moved on, or waiting for its machine: another run's, or none.
        if (!row || row.checkout !== data.checkout || w?.head !== data.head || w.state !== "running") return undefined;
        // Waiting for its machine: only the end of that wait goes on, once it is due; a run queued meanwhile waits.
        const waiting = row.offline_after !== null;
        if (waiting !== (data.since !== undefined)) return undefined;
        if (waiting) {
          if (Number(row.offline_since_ms) !== data.since) return undefined;
          const left = (data.since as number) + UNREACHABLE_MS - service.clock.now();
          if (left > 0) {
            // Run early (a test, or a clock behind): it is due again when the wait is over.
            await addJob(tx, REGEN_JOB, data, Math.ceil(left / 1000));
            return undefined;
          }
        }
        const now = await records.get(tx, data.changeId);
        if (!now) return undefined;
        // The Change as the run was queued for it, at its head then (the hub keeps the Change it started with): a push
        // since is that head's own, and a run that finds it so ends without touching it.
        const change = now.headSha === data.head ? now : { ...now, headSha: data.head };
        const projectId = data.checkout.slice(data.checkout.indexOf("/") + 1);
        const at = await checkoutAt(tx, { machineId: row.machine_id, projectId });
        return { change, why: row.why, bounce: row.bounce, ...at, away: waiting };
      });
      if (!run) return;
      const { change } = run;
      let outcome: Outcome;
      try {
        const pull = await deps.github.pull(service, team, change.repo, change.prNumber);
        if (!LINE.includes(change.state) || pull.state !== "open") outcome = { ok: false, why: "the PR left the train while it waited its turn" };
        else if (change.headSha !== data.head || pull.head.sha.toLowerCase() !== data.head) outcome = { ok: false, why: "the PR moved while it waited its turn" };
        // Offline for as long as the train waits: it ends as the hub's does when the machine can't be reached (its words).
        else if (run.away) outcome = { ok: false, why: `${run.machineName}, where the repo's checkout is, is offline` };
        else outcome = { ok: true, sha: await regenerate(deps, service, team, run, pull), pull };
      } catch (error) {
        // GitHub not answering is tried again with the jobs' backoff; a machine away waits for it. Anything else, a
        // refusal included, is this regeneration's end, so no run is tried for ever.
        if (error instanceof GithubUnavailable) throw error;
        if (error instanceof Away) {
          await away(service, team, data, run.machineId);
          return;
        }
        outcome = { ok: false, why: (error as Error).message };
      }
      await regenerated(deps, service, team, kick, data, run, outcome);
    },
    { key: (job) => `regen:${(job.data as RegenData).checkout}` },
  );

/**
 * The machine's link isn't there: the run waits for its next `machine.linked` or `machine.online`, at most
 * UNREACHABLE_MS (the hub's, after which a running task's lead hears its machine is offline).
 *
 * The wait is written first and the link looked at after, each in its own transaction. A link that commits before
 * that look is found by it; one that commits after has an event past the newest one read here (a team's events are
 * numbered in the order they commit), and its wake (`back`) finds the wait already written. Looked at inside the
 * wait's own transaction, a link that came between the look and the commit was missed by both.
 */
async function away(service: Service, team: string, data: RegenData, machineId: string): Promise<void> {
  const since = service.clock.now();
  await service.db.transaction(team, async (tx) => {
    const [{ seq }] = (await tx<{ seq: string }[]>`select coalesce(max(seq), 0) as seq from events`) as [{ seq: string }];
    const marked = await tx`update train_regens set offline_after = ${seq}, offline_since_ms = ${since} where change_id = ${data.changeId} and head = ${data.head} returning 1`;
    if (marked.length === 0) throw new Error(`the regeneration of ${data.changeId} at ${data.head} has no row to wait in`);
    // The end of the wait, a job due then: nothing looks at the run before it, but its machine coming back.
    await addJob(tx, REGEN_JOB, { changeId: data.changeId, head: data.head, checkout: data.checkout, since }, Math.ceil(UNREACHABLE_MS / 1000));
  });
  const again = await service.db.transaction(team, async (tx) => {
    // Linked again since the command failed: the wait is over now, queued once whether this look or a wake ends it.
    if (!(await holder(tx, machineId))) return false;
    const ended = await tx`
      update train_regens set offline_after = null, offline_since_ms = null
      where change_id = ${data.changeId} and head = ${data.head} and offline_since_ms = ${since} returning 1`;
    if (ended.length > 0) await addJob(tx, REGEN_JOB, data);
    return true;
  });
  if (!again) console.info(`train: the regeneration of ${data.changeId} waits for ${machineId}, which is offline`);
}

/** The Change rebased and its files made again on the checkout's machine (the hub's `regenerate`): the pushed head, or why not (thrown). */
async function regenerate(deps: TrainDeps, service: Service, team: string, run: Run, pull: Pull): Promise<string> {
  const { change } = run;
  if (run.root === undefined) throw new Error("the repo's checkout is gone");
  if (!run.agents) throw new Error(`${run.machineName}, where the repo's checkout is, takes no agent work`);
  const base = pull.base.ref;
  const config = await regenerateConfig(deps, service, team, change.repo, base);
  if (!config) throw new Error(`${CONFIG_PATH} is no longer usable on ${base}`);
  const token = onGithub(change.repo) ? undefined : await access(service).hosts.gitToken?.(service, team, change.repo, run.machineId);
  const rebase = { repo: change.repo, base, branch: pull.head.ref, head: change.headSha, title: pull.title ?? "", config, ...(token === undefined ? {} : { token }) };
  return rebaseIn(service, team, run, rebase, (sha) => {
    if (sha === change.headSha) throw new Error(`it is already on origin/${base} with its generated files current, so there is nothing to regenerate`);
    return false;
  });
}

/**
 * After a regeneration (the hub's `regenerated`): pushed, the PR's new head goes through as any push does; else the
 * Change may go back to its author. Written once, while the regeneration is still this run's; its author is told after.
 */
async function regenerated(deps: TrainDeps, service: Service, team: string, kick: Kick, data: RegenData, run: Run, outcome: Outcome): Promise<void> {
  const { clock } = service;
  const { change, why } = run;
  const ours = (c: Change) => c.headSha === change.headSha && LINE.includes(c.state);
  // Whether the PR moved meanwhile, read before the write: one that moved isn't sent back for a head it no longer has.
  let moved = false;
  if (!outcome.ok) {
    try {
      moved = (await deps.github.pull(service, team, change.repo, change.prNumber)).head.sha.toLowerCase() !== change.headSha;
    } catch {}
  }
  const tell: { text: string; c: Change }[] = [];
  await service.db.transaction(team, async (tx) => {
    const done = await tx`
      update train_waits set state = ${outcome.ok ? "pushed" : "failed"} where change_id = ${data.changeId} and kind = ${WAIT_REGEN} and head = ${data.head} and state = 'running'
      returning 1`;
    // Another run recorded it already (a late pass of a dead instance's): nothing more.
    if (done.length === 0) return;
    await tx`delete from train_regens where change_id = ${data.changeId} and head = ${data.head}`;
    const current = await records.get(tx, change.changeId, true);
    if (outcome.ok) {
      console.info(`train: ${change.changeId} regenerated and pushed ${outcome.sha}`);
      const note =
        `it ${why}; the train rebased it onto ${outcome.pull.base.ref}, regenerated its generated files and pushed ${short(outcome.sha)}, which goes ` +
        "through review and CI as any push does";
      if (current && ours(current)) await update(tx, clock, change.changeId, undefined, (c) => (ours(c) ? { ...c, lastError: records.errorText(note) } : c));
      const text = pushedText(change, outcome.pull, outcome.sha);
      if (text) tell.push({ text, c: change });
    } else {
      console.info(`train: could not regenerate ${change.changeId}: ${outcome.why}`);
      if (current && ours(current)) {
        if ((run.bounce || outcome.why.startsWith(AUTHORS)) && !moved) {
          const back = await needsRebase(tx, service, current, `${why}, and the train could not regenerate its generated files: ${outcome.why}`);
          if (back) tell.push(back);
        } else {
          await update(tx, clock, current.changeId, undefined, (c) => {
            const { lastError: _, ...rest } = c;
            return rest;
          });
        }
      }
    }
    await kick(tx, change.repo, clock.now());
  });
  // Its author hears once the write is in: the tasks area writes in transactions of its own.
  for (const { text, c } of tell) {
    const writer = await service.db.transaction(team, (tx) => records.currentWriter(tx, c));
    if (writer === undefined) continue;
    void deps.reviewers.message(service, team, c.projectRef, writer, text).catch((error: unknown) => {
      warnHourly(service, `${team} told ${c.changeId}`, failure(error), `train: author ${writer} of ${c.changeId} not told: ${failure(error)}`);
    });
  }
}

/** Parks the Change as needing a rebase (the hub's `needsRebase`), and the message to its author. */
async function needsRebase(tx: Tx, service: Service, change: Change, why: string): Promise<{ text: string; c: Change } | undefined> {
  const parked = await update(tx, service.clock, change.changeId, ["rebasing", "queued", "reviewing", "ready"], (c) => {
    const out: Change = { ...c, state: "needs_rebase", lastError: records.errorText(why) };
    // Not reviewed yet: its next head goes to review even if its patch stays the same.
    if (c.state === "reviewing") delete out.patchId;
    return out;
  });
  if (!parked) return undefined;
  const r = parked.projectRef;
  await append(tx, service.clock, { at: isoMs(service.clock.now()), type: "change.needs_rebase", machineId: r.machineId, projectId: r.projectId, summary: `${parked.changeId} needs a rebase: ${why}`, data: { changeId: parked.changeId, workstreamId: parked.workstreamId } });
  if (parked.taskId === undefined) return undefined;
  return { text: fixYourPr(await prompts.forTask(tx, parked.projectRef, parked.taskId), parked, `the merge train could not rebase it: it ${why}`, ""), c: parked };
}

/** What the author task hears of the train's push to its PR's branch (the hub's `tellPushed`), so its next push builds on it. */
function pushedText(change: Change, pull: Pull, sha: string): string | undefined {
  if (change.taskId === undefined) return undefined;
  const base = pull.base.ref;
  const branch = pull.head.ref;
  const old = change.headSha;
  return (
    `The merge train pushed ${short(sha)} to your PR ${change.prUrl} (branch ${branch}): it rebased the PR onto origin/${base} and ` +
    "regenerated its generated files, so you don't need to. If you push to this PR again, first run " +
    `\`git fetch origin\` and put only your commits since ${old} on top of origin/${branch} (\`git rebase --onto ` +
    `origin/${branch} ${old}\`): a branch with merge commits now has their changes as one commit. Never ` +
    "force-push over the train's commit."
  );
}

/** Per team, the look under way on this instance, and whether another was asked for meanwhile. A droppable cache. */
const looking = perInstance((): Looks => new Map());

/**
 * The `events` hook: a run waiting for its machine goes again once the machine is linked or online past the event it
 * waited from. Looks once, and once more after for a notice that came while it looked; its end never rejects.
 */
export function wake(service: Service, team: string | undefined, types?: ReadonlySet<string>): Promise<void> {
  if (team === undefined) return Promise.resolve();
  if (types !== undefined && !BACK.some((t) => types.has(t))) return Promise.resolve();
  return lookAgain(looking(service), team, () => back(service, team), (error) => console.error(`train: following the machines for regenerations failed: ${failure(error)}`));
}

/** The waiting runs whose machine came back, queued again, each once whichever instance looks. */
async function back(service: Service, team: string): Promise<void> {
  await service.db.transaction(team, async (tx) => {
    const again = await tx<RegenData[]>`
      update train_regens r set offline_after = null, offline_since_ms = null
      where r.offline_after is not null and exists (
        select 1 from events e where e.seq > r.offline_after and e.type in (${BACK[0]!}, ${BACK[1]!}) and e.machine_id = r.machine_id)
      returning r.change_id as "changeId", r.head, r.checkout`;
    for (const data of again) await addJob(tx, REGEN_JOB, data);
  });
}

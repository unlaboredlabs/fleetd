// The check on screens (proof by use) on this train, as the hub's hub/reviews/screens.ts runs it, its rules
// imported (fleetd's hub/reviews/screens_rules.ts). Once a PR's order has user steps (its bot checks changes on screens:
// ../orders/workstreams.ts `proofSteps`) and the PR touches what its repo's `.fleetd/screen-check.json` covers, a QA
// review task tries the steps on the PR's own build, on a Linux desktop of its own, beside the diff review. It never
// sees the code: it has a desktop and its verdict, no shell (../tasks/launch.ts). Its line goes at the top of the PR and
// into the Change's status, with the link to its desktop's clip, for members only. A step that fails twice sends the PR
// back to its writer as red CI does; a flake and "couldn't run it" show on the PR and hold nothing. A PR its review
// passed waits for a check at work HOLD_MS at most.
//
// Each Change's check is a `train_waits` row of kind "screens" at its patch, its state the hub's: a new patch starts
// over. What the hub does in one call, and where it is here:
// - Its start, which reads GitHub and spawns the checker inside the gate's look. Here the look marks the row
//   `starting` and adds the job `train.screens`, which reads the PR, its base's config and its files, and spawns the
//   checker with no transaction open, then records what came of it under the gate's lock. A run once more after a
//   first that didn't pass goes the same way.
// - Its `ran`, on a checker's verdict or end, as events. Here a verdict, in the lead call that records it
//   (./reviews.ts `reviewVerdict`), and a checker's end, found by the gate's pass and by the job `train.screens_watch`,
//   due every WATCH_SECONDS while a run is at work, whatever state the Change is in.
// - Its line at the top of the PR, edited in place. Here the row keeps the line, and the job `train.screens_post` puts
//   the row's line on the PR when it runs: a later line never loses to an earlier post.
// - Its writer told at once. Here through the Change's outbox, as findings are (./reviews.ts `retryUnsent`).
import { createHash } from "node:crypto";
import type { Change, UserStep } from "fleetd/contracts";
import {
  cappedLine,
  CHECKER_PROMPT,
  checkTitle,
  clipPart,
  commands,
  CONFIG_PATH,
  type Config,
  forWriter,
  HOLD_MS,
  line,
  noVerdict,
  parseConfig,
  PATCHES_MAX,
  RUN_MAX_MS,
  runningLine,
  type Seen,
  seen,
  settle,
  type Settled,
  stepName,
  touches,
  withLine,
} from "fleetd/hub/reviews/screens_rules";
import { readFindings } from "fleetd/hub/reviews/verdict_input";
import { peopleHold } from "fleetd/hub/reviews/people_rules";
import { BLOCKED_PREFIX, peopleNote, ROUND_LIMIT_PREFIX } from "fleetd/hub/train/notes";
import { fixYourPr } from "fleetd/hub/train/prompts";
import { TERMINAL_STATES, WAIT_SCREENS } from "fleetd/hub/train/states";
import { pinned } from "fleetd/shared/ai_models";
import { addJob, outsideJob, type Service, type Tx } from "../area.ts";
import { proofSteps } from "../orders/workstreams.ts";
import { chipProfile } from "../projects/presets.ts";
import { offered, profileFor } from "../projects/picks.ts";
import { type ServedModels, servedModels } from "../projects/models.ts";
import { webAddress } from "../web/origin.ts";
import { type TrainDeps, update } from "./changes.ts";
import { note } from "./note.ts";
import { GithubUnavailable } from "./host.ts";
import { take } from "./lease.ts";
import { requireReviewOrders } from "./order_account.ts";
import { runOf } from "./plan.ts";
import { lock } from "./locks.ts";
import * as prompts from "./prompts.ts";
import * as records from "./records.ts";
import { CANCEL_JOB, schedulePass } from "./reviews.ts";

const KIND = WAIT_SCREENS;
export const SCREENS_JOB = "train.screens";
export const SCREENS_WATCH_JOB = "train.screens_watch";
export const SCREENS_POST_JOB = "train.screens_post";
/** How often a run at work is looked at while nothing else looks at the Change (it is in the train, say). */
const WATCH_SECONDS = 30;
/** How long a post that found its PR's lease held waits before it tries again. */
const BUSY_SECONDS = 5;
/** How long a base's `.fleetd/screen-check.json` is trusted before it is read again (the hub's). */
const CONFIG_TTL_MS = 10 * 60_000;
/** The most of the config read: it is a few lines. */
const CONFIG_MAX_BYTES = 64 * 1024;
/** The checker's model where the workspace offers it: it reads screens well, and costs less than a reviewer's. */
const CHECKER_MODEL = "claude-sonnet-5-5";
/** Where a Change held by a failed check says so; a new patch clears it (the hub's). */
export const SCREENS_HOLD = `${BLOCKED_PREFIX}checked on screens: `;
const ENDED = ["done", "failed", "cancelled"];

/** One run of the check: its task ("" for one that didn't start), when it started, and what it found once it ended. */
type Run = { task: string; atMs?: number; seen?: Seen; stopping?: true; stepsKey?: string };
const stepsKey = (steps: UserStep[]) => createHash("sha256").update(JSON.stringify(steps.map((step) => [step.text, !!step.hidden]))).digest("hex");
type State = {
  /** The versions of the PR checked so far, this one counted. */
  patches: number;
  counted?: boolean;
  runs: Run[];
  final?: Settled;
  /** When its review first passed while it was still at work. */
  heldSinceMs?: number;
  /** Its writer heard of its failure. */
  told?: true;
  /** It doesn't run on this patch: no steps, no covered changes or PATCHES_MAX checked. */
  skip?: "untouched" | "capped" | "noSteps";
  /** The hold ran out with it still at work. */
  lapsed?: true;
  /** Its job is starting its first run (`first`), or a run once more (`rerun`). */
  starting?: "first" | "rerun";
  /** Its first start couldn't read the PR from GitHub: the gate's next look starts it again, its count and hold kept. */
  unread?: true;
  /** The line it puts at the top of the PR, the job `train.screens_post` puts there. */
  line?: string;
};

/** One look at a Change's check: in the team's transaction, under the Change's gate lock. */
export type At = { readonly tx: Tx; readonly team: string; readonly service: Service; readonly deps: TrainDeps };
const nowMs = (at: { service: Service }) => at.service.clock.now();

const parse = (text: string): State => {
  try {
    const s = JSON.parse(text) as State;
    const runs = Array.isArray(s.runs) ? s.runs : [];
    return { ...s, runs, counted: s.counted ?? runs.length > 0, patches: typeof s.patches === "number" ? s.patches : 0 };
  } catch {
    return { patches: 0, runs: [] };
  }
};

async function stateOf(tx: Tx, changeId: string): Promise<[string, State] | undefined> {
  const [row] = await tx<{ head: string; state: string }[]>`select head, state from train_waits where change_id = ${changeId} and kind = ${KIND}`;
  return row ? [row.head, parse(row.state)] : undefined;
}

async function save(tx: Tx, change: Change, patch: string, s: State, sinceMs: number): Promise<void> {
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${change.changeId}, ${KIND}, ${change.repo}, ${patch}, ${sinceMs}, ${JSON.stringify(s)})
    on conflict (team_id, change_id, kind) do update set head = excluded.head, state = excluded.state`;
}

/** The order's steps, every one, or null (none, or its bot doesn't check on screens). */
async function stepsOf(tx: Tx, change: Change): Promise<UserStep[] | null | undefined> {
  try {
    return await proofSteps(tx, change.workstreamId);
  } catch (error) {
    console.warn(`screens: steps of ${change.workstreamId} not read: ${(error as Error).message}`);
    return undefined;
  }
}

/**
 * The gate's look at the Change's patch (the hub's `start`, before its review is read): a new patch or new steps start
 * the check over (the old check at work is stopped, and its hold goes); the same patch with the same steps has
 * what its runs found taken in, and a run past RUN_MAX_MS stopped.
 */
export async function look(at: At, change: Change, patchId: string): Promise<void> {
  const before = await stateOf(at.tx, change.changeId);
  const same = before?.[0] === patchId ? before[1] : undefined;
  if (same?.skip === "untouched" || same?.skip === "capped") return;
  const steps = await stepsOf(at.tx, change);
  if (steps === undefined) return;
  if (same?.unread && steps?.length) {
    // Its first start couldn't read GitHub: tried again now, as the hub's next evaluate tries it.
    const { unread: _, ...s } = same;
    await save(at.tx, change, patchId, { ...s, starting: "first" }, nowMs(at));
    await addJob(at.tx, SCREENS_JOB, { changeId: change.changeId, patchId });
    return;
  }
  if (same && same.skip !== "noSteps" && steps?.length) {
    const current = stepsKey(steps);
    if (same.runs.every((run) => !run.task || run.stepsKey === current)) return await progress(at, change, patchId, same);
  }
  if (before) await drop(at, change, before[0], before[1]);
  if (!steps || steps.length === 0) return;
  await save(at.tx, change, patchId, { patches: before?.[1].patches ?? 0, counted: same?.counted, runs: [], starting: "first" }, nowMs(at));
  await addJob(at.tx, SCREENS_JOB, { changeId: change.changeId, patchId });
}

/** An earlier patch's check: its run at work is stopped, its runs forgotten, and a hold it put on the Change goes. */
async function drop(at: At, change: Change, patch: string, s: State): Promise<void> {
  await stop(at, change, s, "a newer version of the PR is checked instead");
  // Kept at its patch with its count, so the next look drops nothing again.
  if (s.runs.length > 0 || s.starting !== undefined || s.unread) {
    await save(at.tx, change, patch, { patches: s.patches, counted: s.counted, runs: [], skip: "noSteps" }, nowMs(at));
  }
  if (change.lastError?.startsWith(SCREENS_HOLD)) {
    await update(at.tx, at.service.clock, change.changeId, ["reviewing"], (c) => {
      const { lastError: _, ...rest } = c;
      return rest;
    });
  }
}

/** The check's runs at work are stopped, for `reason`. */
async function stop(at: At, change: Change, s: State, reason: string): Promise<void> {
  for (const r of s.runs) {
    if (r.seen !== undefined || r.task === "" || r.stopping || !(await live(at, r.task))) continue;
    r.stopping = true;
    await addJob(at.tx, CANCEL_JOB, { taskId: r.task, projectRef: change.projectRef, reason });
  }
}

/** Not ended, or not known now: an unread task is never taken for a dead one. */
export async function live(at: At, taskId: string): Promise<boolean> {
  const t = await at.deps.host.task(at.tx, taskId);
  return t === undefined || !ENDED.includes(t.state);
}

/** What a run found: its verdict, else (it ended without one) that it couldn't run; undefined while it is at work. */
async function found(at: At, run: Run): Promise<Seen | undefined> {
  const [row] = await at.tx<{ blocking: string; data: { findings?: unknown } }[]>`
    select blocking, data from review_verdicts where task_id = ${run.task} order by n desc limit 1`;
  if (row) {
    try {
      return seen(readFindings(row.data.findings ?? []), Number(row.blocking));
    } catch {
      return seen([], Number(row.blocking));
    }
  }
  const t = await at.deps.host.task(at.tx, run.task);
  if (!t || !ENDED.includes(t.state)) return undefined;
  if (t.state !== "cancelled") return noVerdict("its checker ended without a verdict");
  const late = run.atMs !== undefined && nowMs(at) - run.atMs >= RUN_MAX_MS;
  return noVerdict(late ? `its checker took more than ${RUN_MAX_MS / 60_000} minutes` : "its checker was stopped");
}

/**
 * The check of the Change's patch, looked at (the hub's `ran` and `overdue`): what its runs found is taken in, the
 * check runs once more or settles, and the PR's line says where it stands; a run past RUN_MAX_MS is stopped, and its
 * end comes back as a run that was stopped.
 */
async function progress(at: At, change: Change, patch: string, s: State): Promise<void> {
  if (s.final || s.skip || s.starting) return;
  let changed = false;
  let took = false;
  for (const run of s.runs) {
    if (run.seen !== undefined || run.task === "") continue;
    const f = await found(at, run);
    if (f) {
      run.seen = f;
      took = true;
      continue;
    }
    if (run.stopping || run.atMs === undefined || nowMs(at) - run.atMs < RUN_MAX_MS) continue;
    run.stopping = true;
    changed = true;
    await addJob(at.tx, CANCEL_JOB, { taskId: run.task, projectRef: change.projectRef, reason: `the check on screens took more than ${RUN_MAX_MS / 60_000} minutes` });
  }
  if (!took) {
    if (changed) await save(at.tx, change, patch, s, nowMs(at));
    return;
  }
  const steps = (await stepsOf(at.tx, change)) ?? [];
  const settled = settle(s.runs.map((r) => r.seen));
  if (settled?.kind === "rerun") s.starting = "rerun";
  else if (settled) s.final = settled;
  await shown(at, change, patch, s, steps, settled);
  if (s.starting === "rerun") await addJob(at.tx, SCREENS_JOB, { changeId: change.changeId, patchId: patch });
}

/** Where the check stands now, kept and shown: its line on the PR, its status note once final, its hold once failed. */
async function shown(at: At, change: Change, patch: string, s: State, steps: UserStep[], settled: Settled | undefined): Promise<void> {
  s.line = settled ? await withClip(at, change, line(steps, settled), s) : runningLine(steps);
  await save(at.tx, change, patch, s, nowMs(at));
  await post(at.tx, change);
  if (s.final) await statusNote(at, change, line(steps, s.final));
  if (s.final?.kind === "failed") await block(at, change, patch, s, steps);
}

/**
 * What the check asks of a Change whose review passed (the hub's `hold`): `go`, `wait` (still at work, within HOLD_MS
 * of the review passing), or `blocked` (a step failed twice: it went back to its writer).
 */
export async function hold(at: At, change: Change): Promise<"go" | "wait" | "blocked"> {
  const own = await stateOf(at.tx, change.changeId);
  if (!own || own[0] !== change.patchId) return "go";
  const [patch, s] = own;
  if (s.skip) return "go";
  if (s.final?.kind === "failed") {
    await block(at, change, patch, s, (await stepsOf(at.tx, change)) ?? []);
    return "blocked";
  }
  if (s.final || s.lapsed) return "go";
  const now = nowMs(at);
  if (s.heldSinceMs === undefined) {
    s.heldSinceMs = now;
    await save(at.tx, change, patch, s, now);
    await statusNote(at, change, "its review passed; it waits for its check on screens, 10 minutes at most");
  }
  if (now - s.heldSinceMs < HOLD_MS) return "wait";
  s.lapsed = true;
  await save(at.tx, change, patch, s, now);
  await statusNote(at, change, "its check on screens didn't finish within 10 minutes of its review passing, so it goes on without it");
  return "go";
}

/** Whether the check of the Change's patch failed: the last look before it merges (the hub's `failed`). */
export async function failed(tx: Tx, change: Change): Promise<boolean> {
  const own = await stateOf(tx, change.changeId);
  return own !== undefined && own[0] === change.patchId && own[1].final?.kind === "failed";
}

export async function screenBlocker(tx: Tx, change: Change) {
  const own = await stateOf(tx, change.changeId);
  if (!own || own[0] !== change.patchId || own[1].final?.kind !== "failed") return;
  const current = stepsKey((await stepsOf(tx, change)) ?? []);
  const changed = own[1].runs.some((run) => run.stepsKey && run.stepsKey !== current);
  const unknown = !own[1].runs.length || own[1].runs.some((run) => !run.stepsKey);
  const why = changed ? "screen steps changed; reconcile the old failure against the current steps" : unknown
    ? "screen failure with unknown step revision; verify the current steps" : "screen check failed twice";
  return { key: `screens:${own[1].final.n}:${current}`, why };
}

/** The failed check's hold on the Change, and its writer told once, as red CI is (the hub's `block`). */
async function block(at: At, change: Change, patch: string, s: State, steps: UserStep[]): Promise<void> {
  const final = s.final;
  if (final?.kind !== "failed") return;
  const why = `${SCREENS_HOLD}${stepName(steps, final.n)} failed twice`;
  const now = (await records.get(at.tx, change.changeId)) ?? change;
  if (now.state === "reviewing" && now.lastError !== why) await update(at.tx, at.service.clock, now.changeId, ["reviewing"], (c) => ({ ...c, lastError: why }));
  else if (["ready", "rebasing", "ci", "merging"].includes(now.state)) {
    // Out of the train and back to review, its place in line kept (./merge.ts `toReview`), its pass under way again.
    const back = await update(at.tx, at.service.clock, now.changeId, ["ready", "rebasing", "ci", "merging"], (c) => ({ ...c, state: "reviewing", lastError: why }));
    if (back) await schedulePass(at.tx, back, nowMs(at), 0);
  }
  if (s.told) return;
  s.told = true;
  await save(at.tx, change, patch, s, nowMs(at));
  const author = now.taskId;
  if (author === undefined) return;
  const problem = `a user agent tried it on screens: ${stepName(steps, final.n)} failed twice`;
  const next =
    s.patches < PATCHES_MAX
      ? "The check runs again on your next push."
      : `The check ran on ${PATCHES_MAX} versions of this PR, its most, so your next push merges without it.`;
  const text = fixYourPr(await prompts.forTask(at.tx, now.projectRef, author), now, problem, `${forWriter(steps, final)}\n\n${next}`);
  // Sent by the gate's pass through the Change's outbox, as findings are, while the hold is what the Change says.
  await at.tx`insert into train_findings_unsent (change_id, author, waiting, text, tries, next_ms) values (${now.changeId}, ${author}, ${why}, ${text}, 0, ${nowMs(at)})
    on conflict (team_id, change_id) do update set author = excluded.author, waiting = excluded.waiting, text = excluded.text, tries = 0, next_ms = excluded.next_ms`;
}

/** The line in the Change's status, where nothing that holds it is said there now (the hub's `statusNote`). */
async function statusNote({ tx, service }: At, change: Change, text: string): Promise<void> {
  const now = await records.get(tx, change.changeId);
  const held = (e: string | undefined) => !!e && (e.startsWith(BLOCKED_PREFIX) || e.startsWith(ROUND_LIMIT_PREFIX) || e.startsWith(peopleNote(change.repo)) || e.startsWith(peopleHold(change.repo)));
  if (now && now.state === "reviewing" && !held(now.lastError)) await note(tx, service.clock, now.changeId, text);
}

/**
 * Where a person watches a run's clip: the web app's page of its desktop's session, on this team; undefined while the
 * run opened no desktop. The newest of the run's Linux desktops is the one its check ran on.
 */
export async function clipLink(tx: Tx, service: Service, team: string, taskId: string): Promise<string | undefined> {
  const [row] = await tx<{ machine_id: string; project_id: string; session_id: string }[]>`
    select machine_id, project_id, session_id from browser_sessions where data ->> 'taskId' = ${taskId} and data ->> 'kind' = 'linux_desktop'
    order by started_ms desc limit 1`;
  if (!row) return undefined;
  const path = `/#/session/${[row.machine_id, row.project_id, row.session_id].map(encodeURIComponent).join("/")}`;
  return webAddress(service.config, path, { team });
}

/** A settled line, and where to watch the clip of its newest run that ran (the hub's `withClip`). */
async function withClip(at: At, change: Change, text: string, s: State): Promise<string> {
  const run = s.runs.findLast((r) => r.task !== "" && r.seen !== undefined);
  if (!run) return text;
  const link = await clipLink(at.tx, at.service, at.team, run.task);
  return link ? `${text} ${clipPart(change.prNumber, link)}` : text;
}

/** The row's line goes on the PR, in a job of its own. */
async function post(tx: Tx, change: Change): Promise<void> {
  await addJob(tx, SCREENS_POST_JOB, { changeId: change.changeId });
}

/** Whether `taskId` is a run of a check (the hub's `owns`), and the Change whose check it is. */
export async function owner(tx: Tx, taskId: string): Promise<string | undefined> {
  const rows = await tx<{ change_id: string; state: string }[]>`
    select change_id, state from train_waits where kind = ${KIND} and strpos(state, ${`"${taskId}"`}) > 0`;
  for (const r of rows) if (parse(r.state).runs.some((run) => run.task === taskId)) return r.change_id;
  return undefined;
}

/** A run's verdict was recorded (./reviews.ts `reviewVerdict`): the Change's check is looked at now, under its lock. */
export async function verdict(at: At, changeId: string): Promise<void> {
  await lock(at.tx, `gate:${changeId}`);
  const change = await records.get(at.tx, changeId);
  const own = await stateOf(at.tx, changeId);
  if (!change || !own || change.patchId !== own[0] || TERMINAL_STATES.includes(change.state)) return;
  await progress(at, change, own[0], own[1]);
}

/** A base's config: its check, none (the repo has no check), or what is wrong with the file it has. */
type ConfigRead = Config | undefined | { why: string };

/** The base's config, read at most every CONFIG_TTL_MS per team, repo and base. */
const configs = new Map<string, [number, ConfigRead]>();

/**
 * The base's config (the hub's `config`): undefined without one, and what is wrong with one that can't be used. It
 * throws when GitHub can't be read, so the next look tries again.
 */
async function config(deps: TrainDeps, service: Service, team: string, repo: string, base: string): Promise<ConfigRead> {
  const key = `${team}\u0000${repo}\u0000${base}`;
  const now = service.clock.now();
  const cached = configs.get(key);
  if (cached && now - cached[0] < CONFIG_TTL_MS) return cached[1];
  const file = await deps.github.file(service, team, repo, CONFIG_PATH, base, CONFIG_MAX_BYTES);
  let read: ConfigRead;
  if (file === undefined) read = undefined;
  else if ("refused" in file) read = { why: file.refused };
  else {
    try {
      read = parseConfig(file.text);
    } catch (error) {
      read = { why: (error as Error).message };
    }
  }
  configs.set(key, [now, read]);
  return read;
}

/** Spawns a run of the check, with nothing locked: its task, or why it couldn't start (the hub's `spawn`). */
async function spawn(deps: TrainDeps, service: Service, team: string, change: Change, c: Config, steps: UserStep[], served?: ServedModels): Promise<string | { why: string }> {
  try {
    const pick = await service.db.transaction(team, async (tx) => {
      const { assigned } = await requireReviewOrders(tx, change.projectRef, change);
      const [chip] = (await runOf(tx, change.changeId))?.chips ?? assigned;
      if (chip) return chipProfile(tx, service.clock, chip, served);
      const profile = await profileOf(tx, service, served);
      return profile ? { profile } : {};
    });
    const task = await deps.reviewers.spawn(service, team, {
      projectRef: change.projectRef,
      workstreamId: change.workstreamId,
      taskId: change.taskId,
      title: checkTitle(change.prNumber),
      prompt: CHECKER_PROMPT,
      pr: change.prUrl,
      ...pick,
      screens: commands(c, steps),
    });
    if (task.state === "failed") return { why: `its checker didn't start: ${task.resultTail ?? "it failed to start"}` };
    return task.taskId;
  } catch (error) {
    const why = `its checker didn't start: ${(error as Error).message}`;
    console.warn(`screens: ${change.prUrl}: ${why}`);
    return { why };
  }
}

/** The checker's profile: CHECKER_MODEL at medium where the workspace offers it, else the bot's own pick. */
async function profileOf(tx: Tx, service: Service, served: ServedModels | undefined): Promise<string | undefined> {
  if (!(await offered(tx, served)).some((m) => m.id === CHECKER_MODEL)) return undefined;
  return await profileFor(tx, service.clock, pinned({ model: CHECKER_MODEL, reasoning: "medium" }));
}

/**
 * `train.screens`: starts the run a look or a run's end asked for. Its first (the hub's `start`): the PR, its base's
 * config and its files are read, and it is skipped (nothing covered touched, or PATCHES_MAX checked) or its checker
 * spawned. A run once more: its checker spawned again. Read and spawned with no transaction open; what came of it is
 * recorded under the gate's lock, while the Change is still at that patch.
 */
export const screensJob = (deps: TrainDeps) =>
  outsideJob(async ({ team, service }, job) => {
    const { changeId, patchId } = job.data as { changeId: string; patchId: string };
    const { db, clock } = service;
    // The models the workspace serves, asked before the gate's lock is taken: a machine can take a second to answer.
    const served = await servedModels(service, team, { checked: true });
    const asked = await db.transaction(team, async (tx) => {
      await lock(tx, `gate:${changeId}`);
      const own = await stateOf(tx, changeId);
      if (!own || own[0] !== patchId || !own[1].starting) return undefined;
      const change = await records.get(tx, changeId);
      if (!change || change.patchId !== patchId || TERMINAL_STATES.includes(change.state)) return undefined;
      const capped = !own[1].counted && own[1].patches >= PATCHES_MAX;
      return { change, starting: own[1].starting, capped, steps: (await stepsOf(tx, change)) ?? [] };
    });
    if (!asked) return;
    const { change, starting, capped, steps } = asked;
    let c: ConfigRead;
    try {
      const pull = await deps.github.pull(service, team, change.repo, change.prNumber);
      c = await config(deps, service, team, change.repo, pull.base.ref);
    } catch (error) {
      console.warn(`screens: ${change.prUrl} not read: ${(error as Error).message}`);
      if (starting === "first") {
        // Tried again by the gate's next look, as the hub's next evaluate tries it. Kept, with its count and when its
        // hold began: a check that never starts can't reset either.
        await db.transaction(team, async (tx) => {
          await lock(tx, `gate:${changeId}`);
          const own = await stateOf(tx, changeId);
          if (!own || own[0] !== patchId || own[1].starting !== "first") return;
          const { starting: _, ...s } = own[1];
          await save(tx, change, patchId, { ...s, unread: true }, clock.now());
        });
        return;
      }
      // A run once more is tried again by the job queue (a spent rate limit waits until it lifts), its line left as it
      // is: a step that failed once must not settle as a flake for want of its second run (the hub's next look).
      throw error;
    }
    // A first is skipped when its repo has no check, the PR touches nothing it covers, or PATCHES_MAX were checked.
    // A config it can't use says so on every PR whose order has steps, counts no check, and holds none.
    const usable = c && !("why" in c) ? c : undefined;
    let skip: State["skip"];
    if (starting === "first" && c === undefined) skip = "untouched";
    else if (starting === "first" && usable) {
      const files = await deps.github.pullFiles(service, team, change.repo, change.prNumber).catch(() => undefined);
      // Too many files to list: it touches what the config covers, as likely as not.
      if (files && !touches(usable, files.flatMap((f) => [f.path, ...(f.previousPath ? [f.previousPath] : [])]))) skip = "untouched";
      else if (capped) skip = "capped";
    }
    const task = skip
      ? undefined
      : usable
        ? await spawn(deps, service, team, change, usable, steps, served)
        : c && "why" in c
          ? c
          : { why: `${CONFIG_PATH} is gone from the base` };
    await db.transaction(team, async (tx) => {
      const at: At = { tx, team, service, deps };
      await lock(tx, `gate:${changeId}`);
      const own = await stateOf(tx, changeId);
      const now = await records.get(tx, changeId);
      if (!own || own[0] !== patchId || own[1].starting !== starting || !now || now.patchId !== patchId) {
        // Moved on meanwhile: the run it started is stopped.
        if (typeof task === "string") await addJob(tx, CANCEL_JOB, { taskId: task, projectRef: change.projectRef, reason: "a newer version of the PR is checked instead" });
        return;
      }
      const s = own[1];
      delete s.starting;
      if (skip) {
        s.skip = skip;
        if (skip === "capped") s.line = cappedLine();
        await save(tx, now, patchId, s, clock.now());
        if (skip === "capped") await post(tx, now);
      } else if (starting === "first") {
        if (usable && !s.counted) {
          s.patches += 1;
          s.counted = true;
        }
        if (typeof task === "string") s.runs.push({ task, atMs: clock.now(), stepsKey: stepsKey(steps) });
        else s.final = { kind: "couldnt", why: task!.why };
        await shown(at, now, patchId, s, steps, s.final);
      } else if (typeof task === "string") {
        // Its line says it is checked again already (`progress`).
        s.runs.push({ task, atMs: clock.now(), stepsKey: stepsKey(steps) });
        await save(tx, now, patchId, s, clock.now());
      } else {
        s.runs.push({ task: "", seen: noVerdict(task!.why) });
        const settled = settle(s.runs.map((r) => r.seen));
        if (settled && settled.kind !== "rerun") s.final = settled;
        await shown(at, now, patchId, s, steps, s.final);
      }
      if (typeof task === "string") await addJob(tx, SCREENS_WATCH_JOB, { changeId, patchId }, WATCH_SECONDS);
      // The gate looks at once: a review that passed meanwhile goes on, or waits for this run.
      if (now.state === "reviewing") await schedulePass(tx, now, clock.now(), 0);
    });
  });

/**
 * `train.screens_watch`: a run at work, looked at whatever state its Change is in (the hub's `ran` on a task's end):
 * again WATCH_SECONDS later while one is at work at the Change's patch.
 */
export const watchJob = (deps: TrainDeps) =>
  outsideJob(async ({ team, service }, job) => {
    const { changeId, patchId } = job.data as { changeId: string; patchId: string };
    await service.db.transaction(team, async (tx) => {
      const at: At = { tx, team, service, deps };
      await lock(tx, `gate:${changeId}`);
      const change = await records.get(tx, changeId);
      const own = await stateOf(tx, changeId);
      if (!change || !own || own[0] !== patchId || change.patchId !== patchId) return;
      if (TERMINAL_STATES.includes(change.state)) {
        // Merged or out of the train: its checker at work is stopped, and its writer hears nothing more of it.
        await stop(at, change, own[1], change.state === "merged" ? "its PR merged" : "its PR left the merge train");
        return await save(tx, change, patchId, own[1], service.clock.now());
      }
      await progress(at, change, patchId, own[1]);
      const after = (await stateOf(tx, changeId))?.[1];
      const working = after !== undefined && !after.final && !after.skip && !after.starting && after.runs.some((r) => r.task !== "" && r.seen === undefined);
      if (working) await addJob(tx, SCREENS_WATCH_JOB, { changeId, patchId }, WATCH_SECONDS);
    });
  });

/** `train.screens_post`: the row's line at the top of the PR's description (the hub's `post`), under the PR's lease. */
export const postJob = (deps: TrainDeps) =>
  outsideJob(async ({ team, service }, job) => {
    const { changeId } = job.data as { changeId: string };
    const { db } = service;
    const read = await db.transaction(team, async (tx) => {
      const change = await records.get(tx, changeId);
      const text = (await stateOf(tx, changeId))?.[1].line;
      if (!change || text === undefined) return undefined;
      const lease = await take(tx, service, team, `screens.post:${change.repo}#${change.prNumber}`);
      if (!lease) {
        await addJob(tx, SCREENS_POST_JOB, job.data, BUSY_SECONDS);
        return undefined;
      }
      return { change, text, lease };
    });
    if (!read) return;
    const { change, text, lease } = read;
    lease.start();
    try {
      const pull = await deps.github.pull(service, team, change.repo, change.prNumber);
      const body = withLine(pull.body, text);
      if (body !== pull.body) await deps.github.editBody(service, team, change.repo, change.prNumber, body);
    } catch (error) {
      // GitHub away is tried again; a refusal holds nothing (the hub logs it).
      if (error instanceof GithubUnavailable) throw error;
      console.warn(`screens: line not put on ${change.prUrl}: ${(error as Error).message}`);
    } finally {
      await lease.release();
    }
  });

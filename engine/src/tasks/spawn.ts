// A lead's spawn of a task (the hub's hub/tasks/index.ts `spawnNoted` and `spawnRepo`, and what hub/tasks/calls.ts
// answers `task_spawn` with): the project, its repo, its order, its starter's Claude and GitHub, its profile and a
// writer's duplicates are checked, the task is stored queued, then started.
//
// What guards it on the hub, and what does here:
// - The hub's one lock, held from the read of the workstream to the task's insert: an order closed meanwhile takes no
//   task, and the second of two like writers finds the first. Here that is one transaction, which holds the
//   workstream's row (its close waits, or the spawn finds it closed) and then the team's board, which every spawn of
//   the team takes before it checks: the duplicate check and the insert of one spawn are over before the next one's
//   begin, whichever instances they came through.
// - The launch, off the lock: `starts(service).start`, off the transaction. An instance that dies between the two
//   leaves the task queued, and the queue's next try starts it (./tasks.ts `add`); a start by two instances launches
//   it once (./launch.ts).
// - What each writer on the spawn's repo and base changed so far, asked of their nodes before the lock and checked
//   under it. Here the work area asks (./work `spawnObserve`: the writers read in a short transaction of its own,
//   their nodes asked with none open), before the spawn's transaction, which checks the writer against the rows as
//   they are then with what the nodes said; the lead's note of who else writes reuses it.
// - `binding`, the hub's memory of the projects whose repo and base are being read from their root, so a project
//   with none recorded is read by one spawn at a time while the others go on. Here that is the lease
//   `bind:<machine>/<project>`, taken in a transaction of its own before the read (the work area's `bindProject`,
//   which asks the project's node with none open) and given back when the read ends, however it ends; a spawn that
//   finds it held, through whichever instance, says the hub's "not bound yet" and is not checked. An instance that
//   died reading leaves the lease to run out.
// - The checkout's policy file, which the hub reads under its lock just before the insert, so a broken one refuses
//   the spawn now and not at its launch. Here its machine is asked before the spawn's transaction, with none open
//   (src/projects/policy.ts, which remembers the file for a minute as the hub does), once the spawn's other checks
//   pass in a short transaction of their own (`refusals`), so a spawn they refuse waits on no node; and what it said
//   refuses the spawn where the hub does, after those checks. An offline machine's file can't be read: its task is
//   queued.
import { archivedNote } from "fleetd/hub/projects/adding";
import type { Effort, ModelChip, ProjectRef, ProjectRepo, Task } from "fleetd/contracts";
import type { RunsOn } from "fleetd/shared/ai_models";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { Clock } from "fleetd/shared/clock";
import { line as baseLine } from "fleetd/hub/tasks/base";
import { BINDING, UNBOUND } from "fleetd/hub/tasks/duplicates";
import { holdsPr } from "fleetd/hub/tasks/pr";
import { known, servedWithCustom } from "fleetd/shared/ai_models";
import { chipMismatch } from "fleetd/shared/model_chips";
import { type Reviewer, reviewerError } from "fleetd/hub/reviews/plan";
import { everyInstance } from "../train/planned.ts";
import { reviewModels } from "../train/picked.ts";
import { chipReviewers, roster, saveWriterPlan } from "../train/plan.ts";
import { resolveRunsOn } from "fleetd/hub/tasks/resolve";
import { emptySources } from "fleetd/hub/work/view";
import { HELPERS_OPEN_MAX } from "fleetd/hub/tasks/cheap_rules";
import { ToolError } from "fleetd/shared/errors";
import { computerSize, RUNNER_ID } from "fleetd/shared/sandbox";
import { acquireLease, failure, releaseLease, type Service, together, type Tx } from "../area.ts";
import { refusal as githubRefusal } from "../github/sessions.ts";
import { hasFolderCopy } from "../leads/folders.ts";
import { keepSpawn } from "../leads/once.ts";
import { orderSender, requireOrderAccount } from "../leads/requester.ts";
import { worksIn } from "../leads/runs_on.ts";
import { orderAssignment } from "../orders/workstreams.ts";
import { providedOn } from "../plugs.ts";
import { heldNow, hostedRefusal, spawnedInLine, stoppedFor } from "../plugs/tasks.ts";
import { profiles, seed } from "../projects/profiles.ts";
import { type ServedModels, SERVED_SPAWN_WAIT_MS, servedModels, unservedReason } from "../projects/models.ts";
import { listedModels, offering, profileFor, profileOf, runsOn } from "../projects/picks.ts";
import { chipProfile } from "../projects/presets.ts";
import { policyOf } from "../projects/policy.ts";
import { folderReader, kept, repos } from "../projects/store.ts";
import { executors } from "./executor/index.ts";
import { routineProfile } from "./ladder.ts";
import { openHelpers } from "./message_wake.ts";
import { linked, sharedLaunchKey, starts } from "./launch.ts";
import { change, needsHosted } from "./slots.ts";
import { add } from "./tasks.ts";
import { within } from "./work/bind.ts";
import { bindProject, LINKED, type Observed, observe, spawnCheck, spawnObserve } from "./work/index.ts";
import { whoseTask } from "./whose.ts";
import { taskById } from "./work/seams.ts";
import { scopeOf } from "./work/store.ts";

/** `task_spawn` as its contract has it, without its `op`. */
export type SpawnInput = {
  workstreamId: string;
  title: string;
  kind: Task["kind"];
  placement?: Task["placement"];
  computer?: Task["computer"];
  size?: Task["size"];
  fresh?: boolean;
  prompt: string;
  /** The model and reasoning level a lead named; `profile` is from a lead started before Settings › AI. */
  model?: string;
  reasoning?: Effort;
  speed?: ModelChip["speed"];
  reviewers?: Reviewer[];
  profile?: string;
  spawnKey?: string;
  /** A routine job (./ladder.ts): it starts on Sonnet while its bot's cheap-helpers switch is on. */
  routine?: boolean;
  /** A helper's writer (./helpers.ts); never from a lead's call, whose contract has no such field. */
  helperOf?: string;
  qa?: boolean;
  pr?: string;
  paths?: string[];
  repo?: string;
  notDuplicateOf?: string[];
  notDuplicateWhy?: string;
};

/** A spawn's task as its start left it, with what a writer's duplicate check has to say and what it was checked with. */
export type Spawned = { task: Task; note?: string; observed: Observed; bound?: boolean; reused?: boolean };

/** Only store the request once every instance that can retry the queue honors it. */
export const OWN_PLACEMENT = "tasks.own_placement";

const SPAWN_RETRY_MS = 5 * 60_000;

async function reuse(tx: Tx, task: Task) {
  await keepSpawn(tx, task);
  return { task, reused: true as const };
}

export async function recentSpawn(tx: Tx, clock: Clock, r: ProjectRef, input: SpawnInput) {
  if (!input.spawnKey) return;
  const since = new Date(clock.now() - SPAWN_RETRY_MS).toISOString();
  const [row] = await tx<{ data: Task }[]>`
    select data from tasks where workstream_id = ${input.workstreamId} and machine_id = ${r.machineId} and project_id = ${r.projectId}
      and spawn_key = ${input.spawnKey} and data ->> 'createdAt' >= ${since} order by n desc limit 1`;
  if (row) return reuse(tx, row.data);
}

export async function replayLegacySpawn(service: Service, team: string, r: ProjectRef, input: SpawnInput) {
  const [bare, served] = await Promise.all([
    input.kind === "write" && !input.repo ? folderBare(service, team, r) : undefined,
    servedModels(service, team, { waitMs: SERVED_SPAWN_WAIT_MS }),
  ]);
  const prior = await service.db.transaction(team, (tx) => legacySpawn(tx, service.clock, r, input, { bare, served }));
  return prior?.task;
}

type SpawnContext = { repo?: ProjectRepo; profile: string; chips: ModelChip[] } | { bare: boolean | undefined; served: ServedModels };

export async function legacySpawn(tx: Tx, clock: Clock, r: ProjectRef, input: SpawnInput, resolved: SpawnContext) {
  const since = new Date(clock.now() - SPAWN_RETRY_MS).toISOString();
  const replay = "served" in resolved;
  const chips = replay ? (await orderAssignment(tx, input.workstreamId))?.chips ?? [] : resolved.chips;
  const repo = replay ? await spawnRepo(tx, r, input, resolved.bare) : resolved.repo;
  let profile = replay ? undefined : resolved.profile;
  if (replay) {
    if (resolved.bare === undefined && input.kind === "write" && !input.repo && repo && !same(repo.checkout, r) && !(input.pr && holdsPr(repo, input.pr))) return;
    if (chips.length) {
      if (!input.model) return;
      const pick = { model: input.model, effort: input.reasoning, speed: input.speed };
      if (chipMismatch(chips, pick)) return;
      profile = (await chipProfile(tx, clock, pick, resolved.served)).profile;
    } else {
      const pick = await spawnPick(tx, clock, r, input, resolved.served);
      profile = typeof pick === "string" ? pick : await profileOf(tx, pick);
    }
  }
  if (!profile) return;
  const reviewers = input.reviewers ? JSON.stringify(roster(chipReviewers(chips, input.reviewers))) : null;
  const rows = await tx<{ data: Task }[]>`
    select data from tasks where workstream_id = ${input.workstreamId} and machine_id = ${r.machineId} and project_id = ${r.projectId}
      and spawn_key is null and data ->> 'createdAt' >= ${since} and data ->> 'helperOf' is null
      and data ->> 'kind' = ${input.kind} and data ->> 'title' = ${input.title} and data ->> 'prompt' = ${input.prompt}
      and data ->> 'profile' = ${profile} and data ->> 'repoId' is not distinct from ${repo?.repoId ?? null}::text
      and data ->> 'pr' is not distinct from ${input.pr ?? null}::text and coalesce((data ->> 'qa')::boolean, false) = ${input.qa ?? false}
      and data -> 'paths' is not distinct from ${input.paths ? JSON.stringify(input.paths) : null}::text::jsonb
      and data ->> 'placement' is not distinct from ${input.placement ?? null}::text
      and data ->> 'computer' is not distinct from ${input.computer ?? null}::text
      and requested_size is not distinct from ${input.size ?? null}::text and coalesce(requested_fresh, false) = ${input.fresh ?? false}
      and reviewers is not distinct from ${reviewers}::text
      and not exists (select 1 from review_tasks where task_id = 'T' || tasks.n)
    order by n desc limit 2`;
  const task = rows[0]?.data;
  if (!task || (replay && rows.length !== 1)) return;
  return reuse(tx, task);
}

const ALSO_WRITING_MAX = 10;
const ALSO_WRITING_PATHS = 5;
/** How long a writer's node is waited on for what it changed. */
const OBSERVE_TIMEOUT_MS = 3_000;
/** How long a writer's spawn waits for its project's repo and base to be read from its root. */
const BIND_WAIT_MS = 3_000;
/** How long one read of a project's root keeps the team's other spawns off it, unless it ends before. */
const BIND_LEASE_SECONDS = 60;

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/**
 * The repo a new task works in: `repo` by name, else the project's repo `pr` is in, else its own repo. A writer
 * works on a branch, so in a bot with no repo of its own (a folder fleetd made, its repos added after) whose folder
 * has no commit to branch from, as `bare` says, it works in the bot's one repo; of several, it
 * names one. `bare` undefined: the folder was not read, and the one repo is still the likelier; false: it has a commit,
 * and the writer works there as before.
 */
async function spawnRepo(tx: Tx, r: ProjectRef, input: SpawnInput, bare: boolean | undefined): Promise<ProjectRepo | undefined> {
  const all = await repos.of(tx, r);
  if (input.repo !== undefined) {
    const named = all.find((repo) => repo.name === input.repo);
    if (named) return named;
    if (all.length === 0) throw new ToolError("not_found", `No repo ${input.repo} in this bot: it has none.`, "Leave repo out: the agent works in the bot's directory.");
    throw new ToolError("not_found", `No repo ${input.repo} in this bot.`, `Use one of its repos: ${all.map((x) => x.name).join(", ")}.`);
  }
  const pr = input.pr;
  const ofPr = pr !== undefined ? all.find((repo) => holdsPr(repo, pr)) : undefined;
  const found = ofPr ?? all.find((repo) => same(repo.checkout, r));
  if (found || input.kind !== "write" || bare === false) return found;
  if (all.length === 1) return all[0];
  if (all.length > 1 && bare) {
    const names = all.map((x) => x.name).join(", ");
    throw new ToolError("invalid", `This bot's own folder has no commit for a writer's branch, and it has ${all.length} repos: name the one this writer works in.`, `Call again with repo: one of ${names}.`);
  }
  return undefined;
}

/** How long a writer's spawn waits for its bot's node to say whether the bot's folder has a commit. */
const FOLDER_TIMEOUT_MS = 3_000;

/**
 * Whether the bot's own folder has no commit for a writer's branch to start from, as its node says (the launch's own
 * `default_branch` read): undefined when the node didn't say, offline or slow.
 */
async function folderBare(service: Service, team: string, r: ProjectRef): Promise<boolean | undefined> {
  try {
    const out = await executors(service).call(team, r.machineId, "read", { op: "default_branch", projectId: r.projectId }, FOLDER_TIMEOUT_MS);
    return out.kind === "default_branch" ? out.branch === undefined : undefined;
  } catch (error) {
    console.warn(`tasks: the bot's folder not read for a writer's repo (${r.projectId}): ${failure(error)}`);
    return undefined;
  }
}

/** The repo a spawn's task works in, once its project takes one: an archived project starts nothing. */
async function placed(tx: Tx, r: ProjectRef, input: SpawnInput, bare: boolean | undefined): Promise<ProjectRepo | undefined> {
  // An archived project starts nothing: its directory is another project's repo now.
  const [holder] = await repos.holders(tx, r);
  if (holder) {
    const [message, fix] = archivedNote(holder.project, holder.repo);
    throw new ToolError("invalid", message, fix);
  }
  // Nor does one archived in the app: its lead takes no turn, even one that outlived its stop.
  if ((await kept(tx, r))?.archivedAt !== undefined) throw new ToolError("invalid", "This bot is archived: it starts no agents.", "Ask the person to bring it back in the app first.");
  await repos.ensureOwn(tx, r);
  return await spawnRepo(tx, r, input, bare);
}

/** What the duplicate check is asked for the spawn's repo: the project's own is the project's. */
const checkedIn = (r: ProjectRef, repo: ProjectRepo | undefined) => ({ projectRef: r, ...(repo && !same(repo.checkout, r) ? { repoId: repo.repoId } : {}) });

/**
 * Has the repo and base of a project with none recorded read from its root before its writer is checked (the hub's
 * `spawnScope`), waiting at most BIND_WAIT_MS. True while a read of it is still out, this spawn's or another's: it
 * finishes by itself, and the writer is not checked meanwhile.
 */
async function binding(service: Service, team: string, r: ProjectRef): Promise<boolean> {
  const { db } = service;
  const lease = `bind:${r.machineId}/${r.projectId}`;
  const holder = crypto.randomUUID();
  const mine = await db.transaction(team, async (tx) => ((await scopeOf(tx, r)) ? undefined : await acquireLease(tx, lease, holder, BIND_LEASE_SECONDS)));
  if (mine === undefined) return false;
  if (!mine) return true;
  // However the read ends, the project is free to be read again.
  const read = bindProject(service, team, r)
    .then(
      () => ({}),
      (error: unknown) => {
        console.warn(`tasks: repo and base not read (${r.projectId}): ${failure(error)}`);
        return { error };
      },
    )
    .finally(() => db.transaction(team, (tx) => releaseLease(tx, lease, holder)).catch(() => undefined));
  const done = await within(read, BIND_WAIT_MS);
  if (done === undefined) return true;
  if ("error" in done) throw done.error;
  return false;
}

/**
 * The spawn's own checks, in the hub's order: its workstream, its starter's Claude and GitHub and its profile. Run
 * before the policy file is asked of its machine, so a spawn they refuse waits on no node, and again in the spawn's
 * transaction, which holds the board to the insert. The profile it runs on.
 */
async function refusals(tx: Tx, clock: Clock, r: ProjectRef, input: SpawnInput, repo: ProjectRepo | undefined, served?: ServedModels, caller?: LeadCaller) {
  const order = await orderAssignment(tx, input.workstreamId, true);
  const ws = order?.data;
  if (!ws || !same(ws.projectRef, r)) throw new ToolError("not_found", `No workstream ${input.workstreamId} in this bot.`, "Use a workstream id from your digest.");
  const previous = await recentSpawn(tx, clock, r, input);
  if (previous) return previous;
  if (ws.state !== "open") throw new ToolError("invalid", `Workstream ${input.workstreamId} is ${ws.state}; tasks run only for open workstreams.`);
  // Its order's account, bound when the order was approved, runs it: whatever woke the lead.
  const sender = await orderSender(tx, caller);
  const chips = input.helperOf === undefined ? order.chips ?? [] : [];
  if (ws.startedBy) await requireOrderAccount(tx, ws, sender);
  if (input.placement === "hosted") {
    const why = (await heldNow(tx, clock.now(), computerSize(input.size)) ?? await stoppedFor(tx, await whoseTask(tx, ws)))?.line;
    if (why) throw new ToolError("invalid", `Not spawned on fleetd's computers: ${why}`);
  }
  const github = await githubRefusal(tx, r, input.workstreamId, input.kind, repo?.repoId);
  if (github) throw new ToolError("invalid", github.message, github.fix);
  await seed(tx, clock);
  let chip: ModelChip | undefined;
  let profile: string;
  if (chips.length) {
    if (!input.model) throw new ToolError("invalid", "Not spawned: choose a model from the person's chips.");
    const pick = { model: input.model, effort: input.reasoning, speed: input.speed };
    const why = chipMismatch(chips, pick);
    if (why) throw new ToolError("invalid", `Not spawned: ${why}`);
    ({ profile, chip } = await chipProfile(tx, clock, pick, served));
  } else {
    const pick = await spawnPick(tx, clock, r, input, served);
    profile = typeof pick === "string" ? pick : await profileFor(tx, clock, pick);
  }
  const legacy = input.spawnKey && await legacySpawn(tx, clock, r, input, { repo, profile, chips });
  if (legacy) return legacy;
  if (!ws.startedBy && sender !== undefined) {
    const machineId = input.placement === "hosted" ? RUNNER_ID : (await worksIn(tx, r, repo?.checkout ?? r)).checkout.machineId;
    await requireOrderAccount(tx, ws, sender, { machineId, profile });
  }
  // The team's board, held from here to the insert: the next spawn counts this one's task and finds its work.
  await change(tx, clock, () => [undefined, false]);
  // A writer's helpers, counted again under the board: the limit holds for calls made at once too.
  if (input.helperOf !== undefined) {
    const helpers = await openHelpers(tx, input.helperOf);
    if (helpers.length >= HELPERS_OPEN_MAX) {
      throw new ToolError(
        "forbidden",
        `${input.helperOf} has ${helpers.length} helpers at work (${helpers.join(", ")}), the most at once.`,
        "Wait for their answers (end your turn: each wakes you), or do this looking yourself.",
      );
    }
  }
  return { profile, chip, chips, ws };
}

/**
 * Routine jobs start on the ladder's first step when enabled; otherwise use the requested profile or
 * model and effort, then the bot's Agents pick. Manual reviews use that pick; train reviews are separate.
 */
async function spawnPick(tx: Tx, clock: Clock, r: ProjectRef, input: SpawnInput, served?: ServedModels): Promise<string | RunsOn> {
  const [agents, workspace] = await together(runsOn(tx, r, "agents", served), offering(tx, served));
  const { companies, refused, on, ultrafast } = workspace;
  const models = listedModels(companies, refused, served, on, ultrafast);
  const names = models.filter((m) => m.refused === undefined && m.fast !== true).map((m) => `\`${m.id}\``);
  const offersSuffix = names.length > 0 ? `; it offers ${names.join(", ")}` : "";
  // A model ID the workspace added runs as typed: its test call passed, whatever the endpoint's list names.
  const refuseUnserved = (model: string): void => {
    const why = on.custom.includes(model) ? undefined : unservedReason(model, served);
    if (why !== undefined) {
      throw new ToolError("invalid", `Not spawned: ${why}${offersSuffix}.`, "Leave `model` out for the bot's Agents pick, or name one of those.");
    }
  };
  if (input.routine === true && input.model === undefined && input.reasoning === undefined) {
    const routine = await routineProfile(tx, clock, r, models);
    if (routine !== undefined) return routine;
  }
  const legacy = input.kind !== "review" && input.model === undefined && input.reasoning === undefined ? input.profile : undefined;
  const legacyProfile = legacy !== undefined ? await profiles.byName(tx, legacy) : undefined;
  if (legacyProfile !== undefined) {
    refuseUnserved(legacyProfile.model);
    return legacyProfile.name;
  }
  if (input.kind !== "review" && input.model !== undefined) {
    const ownCompany = input.model.startsWith("openai/") ? "openai" : input.model.startsWith("antigravity/") ? "google" : input.model.startsWith("xai/") ? "xai" : undefined;
    const ownName =
      ownCompany !== undefined &&
      /^(antigravity|openai|xai)\/\S+$/u.test(input.model) &&
      (models.some((m) => m.company === ownCompany) || served?.[ownCompany] !== undefined);
    if (known(input.model, undefined, on.keys) || ownName) refuseUnserved(input.model);
  }
  let runs: RunsOn;
  try {
    runs = resolveRunsOn(input, agents, models, servedWithCustom(served ?? {}, on.custom), workspace);
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError("invalid", `Not spawned: ${(error as Error).message}.`, "Leave `model` out for the bot's Agents pick, or name one of those.");
  }
  refuseUnserved(runs.model);
  return runs;
}

/**
 * Spawns a task of project `r` and starts it: the task running, queued with its reason, or failed when its machine
 * refused the launch. Thrown as the hub's: `invalid` for an archived project, an order that is not open, a starter
 * without Claude or GitHub, a profile the project doesn't allow, a broken policy file; `not_found` for a repo or a
 * workstream that is not the project's; `forbidden` past the lead's fan-out; a writer that repeats work in flight in
 * the work area's words.
 */
export async function spawn(service: Service, team: string, r: ProjectRef, input: SpawnInput, caller?: LeadCaller): Promise<Spawned> {
  if ("split" in input && (input as { split?: unknown }).split !== undefined && (input as { split?: unknown }).split !== null) {
    throw new ToolError("invalid", "Resubmit both parts in one prompt with all paths and leave out split.");
  }
  const { db, clock } = service;
  // What each writer on its repo and base changed so far is asked of their nodes first, with no transaction open.
  let observed: Observed = { paths: new Map(), unknown: new Set() };
  let unread = false;
  let first = await db.transaction(team, async (tx) => {
    const repo = await placed(tx, r, input, false);
    if (input.kind === "read" && repo) await repos.rememberOrigin(tx, r, repo);
    return repo;
  });
  // A writer with no repo of the bot's to work in: whether the bot's folder has a commit decides whether it works there
  // or in the bot's own repo, read before the spawn's checks, as its binding is.
  let bare: boolean | undefined = false;
  if (input.kind === "write" && first === undefined) {
    bare = await folderBare(service, team, r);
    if (bare !== false) first = await db.transaction(team, (tx) => placed(tx, r, input, bare));
  }
  if (input.kind === "write") {
    const where = checkedIn(r, first);
    // Its own repo is read from its root when none is recorded; another of the project's is as it was added.
    if (where.repoId === undefined) unread = await binding(service, team, r);
    observed = await spawnObserve(service, team, where, OBSERVE_TIMEOUT_MS);
  }
  const served = await servedModels(service, team, { waitMs: SERVED_SPAWN_WAIT_MS });
  const preflight = await db.transaction(team, (tx) => refusals(tx, clock, r, input, first, served, caller));
  if ("reused" in preflight) return { ...preflight, observed };
  // Its rules are its checkout's: a broken policy file refuses the spawn, below. An offline machine's can't be read.
  const broken = await policyOf(service, team, first?.checkout ?? r).then(
    () => undefined,
    (error: unknown) => (error instanceof ToolError && error.code === "machine_offline" ? undefined : error),
  );
  const made = await db.transaction(team, async (tx) => {
    const repo = await placed(tx, r, input, bare);
    const checkedOrder = await refusals(tx, clock, r, input, repo, served, caller);
    if ("reused" in checkedOrder) return checkedOrder;
    const { profile, chip, chips, ws } = checkedOrder;
    const checked =
      input.kind === "write"
        ? await spawnCheck(
            tx,
            clock,
            {
              ...checkedIn(r, repo),
              title: input.title,
              prompt: input.prompt,
              ...(input.pr !== undefined ? { pr: input.pr } : {}),
              ...(input.paths !== undefined ? { paths: input.paths } : {}),
              ...(input.notDuplicateOf !== undefined ? { notDuplicateOf: input.notDuplicateOf } : {}),
            },
            observed,
          )
        : undefined;
    if (broken !== undefined) throw broken;
    if (input.reviewers !== undefined) {
      if (input.kind !== "write") throw new ToolError("invalid", "Only a writer gets a review plan.");
      const available = await reviewModels(tx, { projectRef: r, workstreamId: input.workstreamId }, served);
      const why = reviewerError(input.reviewers, available);
      if (why) throw new ToolError("invalid", why, "Choose reviewers and levels available to this order.");
    }
    if (input.placement === "own" && !(await everyInstance(tx, OWN_PLACEMENT))) throw new ToolError("failed", "fleetd is updating. Try again in a few minutes.");
    const task = await add(
      tx,
      clock,
      {
        projectRef: r,
        ...(repo ? { repoId: repo.repoId } : {}),
        workstreamId: input.workstreamId,
        title: input.title,
        kind: input.kind,
        ...(input.placement && { placement: input.placement }),
        ...(input.computer && { computer: input.computer }),
        ...(input.size && { size: input.size }),
        ...(input.fresh && { fresh: true }),
        prompt: input.prompt,
        profile,
        chip,
        chips: input.kind === "write" ? chips : undefined,
        ...(input.routine === true && !chips.length ? { routine: true } : {}),
        ...(input.helperOf !== undefined ? { helperOf: input.helperOf } : {}),
        ...(input.qa !== undefined ? { qa: input.qa } : {}),
        ...(input.pr !== undefined ? { pr: input.pr } : {}),
        ...(input.paths !== undefined ? { paths: input.paths } : {}),
        ...(input.notDuplicateOf?.length ? { notDuplicateOf: input.notDuplicateOf } : {}),
      },
      input.spawnKey,
    );
    if (!task.placement && (input.size || input.fresh) && (await providedOn(tx))) {
      const held = await heldNow(tx, clock.now(), computerSize(input.size)) ?? await stoppedFor(tx, await whoseTask(tx, ws));
      if (held && (await needsHosted(tx, clock.now(), task, linked(service)))) throw new ToolError("invalid", `Not spawned on fleetd's computers: ${held.line}`);
    }
    if (task.placement === "hosted") {
      const why = await hostedRefusal(tx, task);
      if (why) throw new ToolError("invalid", `Not spawned on fleetd's computers: ${why}`);
      if (!(await sharedLaunchKey(tx, task, task))) throw new ToolError("invalid", "Not spawned: this order has no model account available on fleetd's computers.");
    }
    if (input.reviewers) await saveWriterPlan(tx, task, chipReviewers(chips, input.reviewers));
    if (checked && checked.overridden.length > 0) {
      console.info(`tasks: spawned over a possible duplicate (${task.taskId} in ${r.projectId} over ${checked.overridden.join(", ")}: ${input.notDuplicateWhy ?? ""})`);
    }
    const note = unread && checked?.note === UNBOUND ? BINDING : checked?.note;
    await keepSpawn(tx, task);
    return { task, bound: chips.length > 0, ...(note !== undefined ? { note } : {}) };
  });
  if ("reused" in made) return { ...made, observed };
  // The launch goes on off the transaction: other calls and starts don't wait for this one's machine.
  let task: Task;
  let startNote: string | undefined;
  try {
    task = (await starts(service).start(team, made.task.taskId)) ?? made.task;
  } catch (error) {
    if (!input.spawnKey) throw error;
    console.warn(`tasks: start not confirmed (${made.task.taskId}): ${failure(error)}`);
    task = (await db.transaction(team, (tx) => taskById(tx, made.task.taskId)).catch(() => undefined)) ?? made.task;
    startNote = `Created ${made.task.taskId}. Start not confirmed; fleetd retries queued tasks automatically. Don't spawn it again.`;
  }
  const ignored = (input.size || input.fresh) && task.placement !== "hosted" && !task.size && (task.threadRef
    ? task.threadRef.machineId !== RUNNER_ID
    : (await db.transaction(team, (tx) => needsHosted(tx, clock.now(), task, linked(service))).catch(() => undefined)) === false);
  const note = [made.note, startNote,
    ignored && "Computer size and fresh are ignored on your own machines. They apply only on fleetd's computers."].filter(Boolean).join(" ") || undefined;
  return { task, bound: made.bound, observed, note };
}

/**
 * The project's other writers that have started, with the first files each changed so far, for a writer's spawn:
 * as its check observed them, and the rest asked of their nodes now.
 */
async function alsoWriting(service: Service, team: string, task: Task, observed: Observed): Promise<string | undefined> {
  if (task.kind !== "write") return undefined;
  const r = task.projectRef;
  const rows = await service.db.transaction(
    team,
    (tx) => tx<{ data: Task }[]>`
      select data from tasks
      where machine_id = ${r.machineId} and project_id = ${r.projectId} and state in ('running', 'idle') and data ->> 'kind' = 'write'
        and data ->> 'taskId' <> ${task.taskId} and data ->> 'repoId' is not distinct from ${task.repoId ?? null}::text
      order by state desc, n desc limit ${ALSO_WRITING_MAX}`,
  );
  const others = rows.map((row) => row.data);
  if (others.length === 0) return undefined;
  // Asked with no transaction open: no connection waits on a machine.
  const rest = others.filter((t) => !observed.paths.has(t.taskId) && !observed.unknown.has(t.taskId));
  const asked = rest.length > 0 ? await observe(service, team, LINKED, { ...emptySources(), tasks: rest }, OBSERVE_TIMEOUT_MS) : observed;
  const lines = others.map((t) => {
    // Undefined: its node didn't say, or not within OBSERVE_TIMEOUT_MS. One with no thread yet changed nothing.
    const p = observed.paths.get(t.taskId) ?? asked.paths.get(t.taskId) ?? (observed.unknown.has(t.taskId) || asked.unknown.has(t.taskId) ? undefined : []);
    const paths =
      p === undefined
        ? "changes unknown"
        : p.length === 0
          ? "no changes yet"
          : p.length > ALSO_WRITING_PATHS
            ? `${p.slice(0, ALSO_WRITING_PATHS).join(", ")}, +${p.length - ALSO_WRITING_PATHS} more`
            : p.join(", ");
    return `${t.taskId} ${t.title} (${paths})`;
  });
  return `also writing: ${lines.join("; ")}`;
}

/**
 * What `task_spawn` tells the lead beside the task: its repo when the project has several, where its worktree
 * started, its place in line when it waits for a slot (or, long, for its computer: `spawnedInLine`), the project's other writers and what each changed, and the
 * duplicate check's note. `asked`: a review its lead asked to run on a model, a level or a profile.
 */
export async function spawnedNext(service: Service, team: string, spawned: Spawned, asked: boolean): Promise<string | undefined> {
  const { db, clock } = service;
  const task = spawned.task;
  const { repo, position, folder } = await db.transaction(team, async (tx) => {
    const all = await repos.of(tx, task.projectRef);
    let folder: string | undefined;
    // A local queue can be full even when this workspace never lets an agent spill.
    const hosted = task.threadRef?.machineId === RUNNER_ID;
    const queued = !task.threadRef && task.state === "queued";
    if ((hosted || queued) && await folderReader(tx, task) && (hosted || (await needsHosted(tx, clock.now(), task, linked(service))) !== false)) {
      folder = await hasFolderCopy(tx, task.projectRef.projectId)
        ? "On fleetd's computers the agent gets the newest readable copy of the bot's files without Git history, or an empty folder if no copy can be read."
        : "No files have synced yet, so the agent starts in an empty folder on fleetd's computers.";
    }
    return {
      folder,
      // With several repos, which one it works in.
      repo: all.length > 1 ? all.find((x) => x.repoId === task.repoId) : undefined,
      position: task.state === "queued" && task.queuedReason !== undefined ? await change(tx, clock, (board) => [board.position(task.taskId), false]) : undefined,
    };
  });
  const parts = [
    folder,
    repo ? `It works in repo ${repo.name}.` : undefined,
    task.base ? `Its worktree is ${baseLine(task.base, new Date(clock.now()).toISOString())}.` : undefined,
    await spawnedInLine(service, team, task),
    position !== undefined ? `queued: ${task.queuedReason}, starts when a slot frees, position ${position}. fleetd starts it by itself; don't spawn it again.` : undefined,
    await alsoWriting(service, team, task, spawned.observed),
    spawned.note,
  ].filter((p): p is string => p !== undefined);
  const next = parts.length > 0 ? parts.join(" ") : undefined;
  if (!asked || spawned.bound) return next;
  const why = "A manual review uses the bot's Agents pick. Assign train reviewers on the writer.";
  return next !== undefined ? `${why} ${next}` : why;
}

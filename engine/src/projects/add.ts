// project_add (the hub's hub/projects/add.ts): add a path (a git checkout or a plain folder), make a new folder
// (`create`), or clone a GitHub repository with progress events; then register it on its node and emit
// `project.added` with its inspect.
//
// What differs from the hub: the tool holds no transaction while its machine works (`outside`); what it writes once
// the node has answered is one transaction, with the event. A clone runs on after the call returns, on the instance
// that took it, under its lease (./clones.ts); one cut off with its instance fails by the clone's job, where the hub
// fails it at its next start.
import { namesFolder, problem, problemError, slugOr } from "fleetd/hub/projects/adding";
import { cloneUrl, hostOf, repoOfKey } from "fleetd/shared/git_host";
import { randomUUID } from "node:crypto";
import type { GitHubRepo, MachineId, ProjectAddedData, ProjectAddInput, ProjectAddOutput, ProjectInspect, ProjectProblem, ProjectRef } from "fleetd/contracts";
import { build, cloneProblem, fitAdded, fitFailed, folder, noAnswers, repoKeyOf } from "fleetd/hub/projects/inspect";
import { isoMs } from "fleetd/hub/store/time";
import { speedFlags, speedOf } from "fleetd/shared/ai_models";
import { ToolError } from "fleetd/shared/errors";
import { CAP_FOLDER_MAKE } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { FOLDER_NOT_EMPTY, type RepoFacts } from "fleetd/shared/sessions";
import { jsPrefix } from "fleetd/shared/text";
import type { Clock } from "fleetd/shared/clock";
import { acquireLease, afterCommit, append, byBot, type Caller, failure, releaseLease, requireRole, scopeOf, type Service, type Tx, viewing } from "../area.ts";
import { startAhead } from "../leads/start.ts";
import { noteFirst } from "../plugs.ts";
import { onlyChecks } from "../plugs/machines.ts";
import { onGithub } from "../hosts/index.ts";
import { askedOfHost, baseNow } from "../tasks/work/bind.ts";
import type { WorkScope } from "../tasks/work/rules.ts";
import { bindingOf, startWatch } from "../tasks/work/store.ts";
import { startIntro } from "./intro.ts";
import { profiles, seed } from "./profiles.ts";
import { setPick } from "./picks.ts";
import { begin, end, tellProgress, waiting } from "./clones.ts";
import {
  boxCanFetch,
  checkout,
  cloneTarget,
  type Ctx,
  detached,
  folderMake,
  fromMachine,
  inspectCheckout,
  inTx,
  linkSoon,
  nodeError,
  nodeProblem,
  offlineProblem,
  ON_GITHUB,
  projectUpsert,
  readRepo,
  remoteRepo,
  repoClone,
  repoOf,
  repoScan,
  targetMachine,
} from "./discover.ts";
import { MachineError } from "./seams.ts";
import { untilDeleted } from "./remove.ts";
import { adoptSharedMode, issuesSince, settleTrains } from "./settings.ts";
import { giveRules } from "./setups.ts";
import { addedAt, bindWork, BOT_BRANCH, folderPath, projectGet, projectNamed, repos, setSimpleMode, shownTitles, startApprovals, startLook, takenAt } from "./store.ts";

const lastPart = (p: string) => p.split("/").pop() ?? p;
export const now = (c: Pick<Ctx, "clock">) => isoMs(c.clock.now());

/** A branch name as the contracts take one (`Line<1, 250>`). */
const isLine = (s: string) => s.length >= 1 && s.length <= 250 && !/[\r\n]/.test(s);

/** The repo and base the project's work lands on, from what adding it read. */
function scopeFrom(facts: RepoFacts): WorkScope | undefined {
  const repoKey = facts.remote !== undefined ? repoKeyOf(facts.remote) : undefined;
  const base = facts.defaultBranch !== undefined && isLine(facts.defaultBranch) ? facts.defaultBranch : undefined;
  return repoKey === undefined || base === undefined ? undefined : { repoKey, base };
}

/**
 * Records that repo and base, and the project's own repo; `sha`: the commit the base is at, where `startOf` read it. On
 * GitCafe and Origin the base is not final yet: the machine's next bind asks the host for it, and until that answers
 * a folder added again keeps the one it had, which a guess of the folder's never replaces (src/tasks/work/bind.ts).
 */
export async function bindScope(tx: Tx, c: Pick<Ctx, "clock">, r: ProjectRef, facts: RepoFacts, sha?: string): Promise<void> {
  const scope = scopeFrom(facts);
  if (!scope) return;
  const was = askedOfHost(r.machineId, scope.repoKey) && (await bindingOf(tx, r));
  if (was?.repoKey === scope.repoKey) await bindWork(tx, r, was, c.clock.now(), was.confirmed && { ...was.confirmed, atMs: 0 });
  else await bindWork(tx, r, scope, c.clock.now());
  await repos.ensureOwn(tx, r);
  if (sha !== undefined) await startWatch(tx, scope, sha, c.clock.now());
}

/**
 * What a repo being added on GitCafe or Origin is bound to: the default branch its connected host names in `inspect`,
 * whatever the folder has checked out, and the commit that branch is at there now, so that whatever lands from here on
 * is told (src/tasks/work/bind.ts `baseNow`). When the host doesn't say the commit, the repo is added all the same, and
 * its inspect says that the first read to come is the start. GitHub's, and a repo on a host not connected, are bound
 * by what the folder says.
 */
export async function startOf(c: Ctx, m: MachineId, given: RepoFacts, inspect: ProjectInspect): Promise<{ facts: RepoFacts; inspect: ProjectInspect; sha?: string }> {
  const repo = remoteRepo(given);
  const facts = repo === undefined || onGithub(repo) || inspect.defaultBranch === undefined ? given : { ...given, defaultBranch: inspect.defaultBranch };
  const scope = scopeFrom(facts);
  const at = scope && (await baseNow(c.service, c.team, m, scope));
  if (at !== "unread") return { facts, inspect, ...at };
  // Said first: the event's summary keeps only the start of it.
  const said = `${hostOf(repoOfKey(scope!.repoKey)!).name} couldn't be read just now: what lands is told from fleetd's first read of it on`;
  return { facts, inspect: { ...inspect, leadNeeds: jsPrefix(`${said}. ${inspect.leadNeeds}`, 300) } };
}

export async function appendAdded(tx: Tx, c: Pick<Ctx, "clock">, m: MachineId, projectId: string, summary: string, data: ProjectAddedData): Promise<void> {
  await append(tx, c.clock, { at: now(c), type: "project.added", machineId: m, projectId, summary: jsPrefix(summary, 200), data });
}

/** Registers a project on its node, and caches it at once so any instance's next call sees it. */
export async function upsertOnNode(c: Ctx, r: ProjectRef, title: string, path: string): Promise<void> {
  await projectUpsert(c, r.machineId, r.projectId, title, path).catch((e) => {
    throw fromMachine(e);
  });
  await inTx(c, (tx) => projectNamed(tx, r, title, path, now(c)));
}

/**
 * Registers `path` on `m` (the same directory again is the same project; a title renames it) and emits
 * `project.added` with the inspect; a clone's end (`addId`) goes in the same transaction.
 */
async function registerAt(
  c: Ctx,
  m: MachineId,
  given: string,
  title: string | undefined,
  read: RepoFacts,
  seen: ProjectInspect,
  addId: string | undefined,
  start: NewBot = {},
): Promise<{ projectId: string; created: boolean; inspect: ProjectInspect }> {
  const path = folderPath(given);
  const name = lastPart(path);
  // The folder of a bot being deleted becomes a new bot once that delete has finished, never the one going.
  await untilDeleted(c, m, path);
  const existing = await inTx(c, (tx) => takenAt(tx, m, path));
  const created = existing === undefined;
  const proposed = start.proposed;
  // A proposal always creates a new bot. Never adopt or rename a folder taken after the preview.
  if (proposed && !created) throw new ToolError("invalid", "This folder already has a bot.");
  const projectId = proposed?.projectId ?? existing ?? randomUUID();
  const named = title ?? name;
  const project = { machineId: m, projectId };
  const registering = `register-bot:${projectId}`;
  if (created) await inTx(c, async (tx) => {
    if (proposed) {
      // Recheck after a slow clone, before sending an upsert to the machine.
      if ((await tx`select 1 from projects where project_id = ${projectId}`).length) throw new ToolError("invalid", "This bot id is already in use.");
      if (addId !== undefined && !(await tx`select 1 from project_clones where add_id = ${addId} for update`).length) {
        throw new ToolError("invalid", "The clone already ended.");
      }
      // Keep the inspection through the gap between the node's upsert and our transaction.
      await tx`update project_proposals set inspect = ${seen}::jsonb where project_id = ${projectId}`;
    }
    await acquireLease(tx, registering, c.service.instance.id, 120);
  });
  if (created || named !== name) await upsertOnNode(c, project, named, path);
  const { facts, inspect, sha } = await startOf(c, m, read, seen);
  await inTx(c, async (tx) => {
    if (addId !== undefined) {
      const owned = await end(tx, c.service, addId);
      if (proposed && !owned) throw new ToolError("invalid", "The clone already ended.");
    }
    await finishRegistration(tx, c.service, project, { title: named, path, created, inspect, addId }, facts, start, sha);
    // A new bot takes its repo's issues from now on.
    const since = issuesSince(c);
    if (created && since !== null) await tx`update repos set issues_since_ms = ${since} where machine_id = ${m} and project_id = ${projectId}`;
    await proposed?.added(tx, m, path);
  });
  return { projectId, created, inspect };
}

/** The node has registered the bot. Finish the same writes and event on the original instance or its successor. */
export async function finishRegistration(tx: Tx, service: Service, project: ProjectRef, added: ProjectAddedData, facts: RepoFacts, start: NewBot = {}, sha?: string): Promise<void> {
  const { machineId: m, projectId } = project;
  const { title: named, path, created, inspect } = added;
  await bindScope(tx, service, project, facts, sha);
  // A git checkout is the project's own repo, with a remote or without; a plain folder holds none.
  if (facts.isGit) {
    await repos.ensureOwn(tx, project, path);
    if (created) await tx`update repos set fleetd_created = ${start.gitInit === true}
      where machine_id = ${m} and project_id = ${projectId} and checkout_machine_id = ${m} and checkout_project_id = ${projectId}`;
  }
  if (created) await startApprovals(tx, project);
  // Made without a repo (`gitInit` is a new empty folder's alone): Simple until it gets one.
  if (created && start.gitInit === true) await setSimpleMode(tx, project, "untilRepo");
  // Its own lead profile, set before its lead starts so its first turn already runs on it (Get started's pick).
  if (created && start.leadProfile !== undefined) await ownProfile(tx, service.clock, project, start.leadProfile);
  if (created) await startLook(tx, project);
  let hello: ProjectAddedData["hello"];
  if (created) {
    await tx`select pg_advisory_xact_lock(hashtextextended('fleetd.register-bot:' || current_setting('fleetd.team'), 0))`;
    await releaseLease(tx, `register-bot:${projectId}`, service.instance.id);
    if (!start.deferAhead && start.intro !== false) {
      const shown = await shownTitles(tx);
      const pending = await tx<{ name: string }[]>`select name from leases where starts_with(name, 'register-bot:') and expires_at > now()`;
      const creating = new Set(pending.map((row) => row.name));
      hello = shown.some((bot) => bot.projectId !== projectId && !creating.has(`register-bot:${bot.projectId}`)) ? "later" : "first";
    }
  }
  // The rules of the recommended model setup that is on, so its first lead starts with them.
  if (created) await giveRules(tx, scopeOf(tx)!.team, service.clock, project, false);
  // The event log keeps at most 2 KB of data; a dry-run project_add has the whole inspect.
  const data = fitAdded({
    ...added,
    ...(hello && { hello }),
    ...(hello && start.intro && { intro: true }),
  });
  await appendAdded(tx, service, m, projectId, `${named} added on ${m}: ${inspect.leadNeeds}`, data);
  if (hello) afterCommit(tx, (_db, team) => void viewing(byBot(project), () => startIntro(service, team, project, hello, data.intro)));
  else if (created && !start.deferAhead) afterCommit(tx, (_db, team) => void viewing(byBot(project), () => startAhead(service, team, project)));

  // A new bot on a repo other bots share takes its train's merge mode, as it shows.
  if (created && facts.isGit) await adoptSharedMode(tx, service.clock, project);
  // And a train its repo has with a bot that isn't live goes by this one (`settleTrain`).
  if (created && facts.isGit) await settleTrains(tx, [project]);
  if (created && !start.check) await noteFirst(tx, service, "bot", { atMs: service.clock.now(), ...(start.personId ? { personId: start.personId } : {}) });
}

/** `intro`: true waits for a repo, false skips the hello, omitted greets even without a repo. */
type NewBot = { gitInit?: boolean; proposed?: ProposedBot; intro?: boolean; leadProfile?: string; deferAhead?: boolean; check?: boolean; personId?: string };

/** `project_add`'s new bot: the input's intro and lead profile, plus the human actor when known. */
const newBot = (input: ProjectAddInput, personId?: string): NewBot => ({
  ...(input.intro !== undefined ? { intro: input.intro } : {}),
  ...(input.leadProfile !== undefined ? { leadProfile: input.leadProfile } : {}),
  ...(personId !== undefined ? { personId } : {}),
});

/** A new bot's own lead profile, from an app from before Settings › AI: its Leads pick becomes the profile's model. A
 * profile deleted since the input was checked: the workspace's. */
async function ownProfile(tx: Tx, clock: Clock, r: ProjectRef, name: string): Promise<void> {
  const picked = await profiles.byName(tx, name);
  if (picked === undefined) return;
  await setPick(tx, clock, r, "leads", { model: picked.model, ...speedFlags(speedOf(picked)), reasoning: picked.effort });
}

/** `project_add` with `dryRun`: what it would add, and for a url where it would clone; nothing is added. */
function dry(m: MachineId, path: string, inspect: ProjectInspect, clone?: ProjectAddOutput["clone"]): ProjectAddOutput {
  const next = clone?.sameRemote
    ? `${clone.machineId} already has it at ${clone.path}: project_add with useExisting adds that checkout.`
    : clone
      ? `project_add clones it to ${clone.path} on ${clone.machineId}.`
      : "Add it with project_add.";
  return { next, machineId: m, path, created: false, inspect, ...(clone ? { clone } : {}) };
}

/** The contracts' `checked!` rules on ProjectAddInput, with their words. */
function checkInput(input: ProjectAddInput): void {
  const bad = (why: string) => new ToolError("invalid", why);
  if (input.create === true) {
    if (input.url !== undefined || input.dest !== undefined || input.useExisting !== undefined) {
      throw bad("create makes an empty folder: url, dest and useExisting don't go with it");
    }
    if (input.path === undefined && input.title === undefined) throw bad("give title (the new bot's name), path (its folder), or both");
    return;
  }
  if (input.gitInit !== undefined) throw bad("gitInit goes with create only");
  if (input.path !== undefined && input.url !== undefined) throw bad("give path or url, not both");
  if (input.path === undefined && input.url === undefined) throw bad("give path (a directory on the machine) or url (a GitHub repository)");
  if (input.path !== undefined && (input.dest !== undefined || input.useExisting !== undefined)) throw bad("dest and useExisting go with url only");
}

/** Only a trusted proposal may choose the id. Its card and the matching event change in the same transaction. */
export type ProposedBot = {
  projectId: string;
  cloning(tx: Tx, machineId: MachineId, path: string): Promise<void>;
  added(tx: Tx, machineId: MachineId, path: string): Promise<void>;
  failed(tx: Tx, problem: ProjectProblem): Promise<void>;
};

export async function add(c: Ctx, caller: Caller, input: ProjectAddInput, proposed?: ProposedBot): Promise<ProjectAddOutput> {
  checkInput(input);
  if (input.leadProfile !== undefined) {
    const name = input.leadProfile;
    const known = await inTx(c, async (tx) => {
      await seed(tx, c.clock);
      return (await profiles.byName(tx, name)) !== undefined;
    });
    if (!known) throw new ToolError("invalid", `No profile is named ${name}.`, "Leave it out: a new bot follows the workspace's Leads pick.");
  }
  if (input.machineId !== undefined) requireRole(caller, "operate", input.machineId);
  const m = await targetMachine(c, input.machineId);
  requireRole(caller, "operate", m);
  const trimmed = input.title?.trim();
  const title = trimmed === undefined || trimmed === "" ? undefined : trimmed;
  const dryRun = input.dryRun === true;
  const personId = caller.kind === "human" ? caller.person?.personId : undefined;
  // Only the internal caller object (not a name or input) may defer its ahead start until
  // the caller has marked the bot for hosted placement.
  if (input.create === true) return create(c, m, input, dryRun, onlyChecks(caller), proposed, personId);
  if (input.path !== undefined) {
    const path = folderPath(input.path);
    const facts = await checkout(c, m, path);
    const inspect = await inspectCheckout(c, facts);
    if (dryRun) return dry(m, path, inspect);
    const added = await registerAt(c, m, path, title, facts, inspect, undefined, newBot(input, personId));
    return {
      next: `${added.inspect.leadNeeds}. Write to its lead with chat_send; the lead starts with the first message.`,
      machineId: m,
      path,
      projectId: added.projectId,
      created: added.created,
      inspect: added.inspect,
    };
  }
  const repo = repoOf(input.url as string);
  // Before cloning: does its host show it, and is the destination free?
  const seen = await readRepo(c, repo, undefined);
  await boxCanFetch(c, m, repo);
  const target = await cloneTarget(c, m, repo, input.dest);
  if (dryRun) return dry(m, target.path, seen, target);
  if (target.exists) {
    if (target.sameRemote && input.useExisting === true) {
      const facts = await checkout(c, m, target.path);
      const inspect = await inspectCheckout(c, facts);
      const added = await registerAt(c, m, target.path, title, facts, inspect, undefined, newBot(input, personId));
      return { next: added.inspect.leadNeeds, machineId: m, path: target.path, projectId: added.projectId, created: added.created, inspect: added.inspect };
    }
    await inTx(c, (tx) => takenAt(tx, m, target.path, addedAt));
    throw destTaken(m, repo, target);
  }
  const path = target.path;
  const addId = await startClone(c, m, repo, path, (p, bg) => ({
    add: (at, facts, inspect, id) => registerAt(bg, m, at, title, facts, inspect, id, { ...newBot(input, personId), proposed }),
    fix: `Add the checkout at ${p} on ${m} as a bot`,
  }), proposed);
  return {
    next: `Cloning into ${path} on ${m}. Follow events_wait for project.clone_progress, then project.added or project.add_failed with data.addId ${addId}.`,
    machineId: m,
    path,
    created: true,
    addId,
  };
}

const cantMake = (m: MachineId) =>
  problemError(problem("node_too_old", `${m}'s node is too old to make a new bot's folder`, `Run fleetd update on ${m}, or pick another machine`));

/** Why the node didn't make the folder at `path`: it holds files already, or it can't be made there. */
function folderRefused(m: MachineId, path: string) {
  return (e: unknown): never => {
    const message = e instanceof MachineError && e.kind === "node_failed" ? e.nodeMessage : undefined;
    if (message?.includes(FOLDER_NOT_EMPTY)) {
      throw problemError(problem("dest_exists", `${path} on ${m} already holds files`, "Pick another folder for the new bot, or add that one as it is by typing its path"));
    }
    if (message !== undefined && namesFolder(message, path)) throw new ToolError("invalid", message, (e as MachineError).fix ?? "Pick another folder for the new bot");
    throw problemError(nodeProblem(m, e));
  };
}

/**
 * `project_add` with `create`: the node makes the folder, empty or new, and makes it a repo with an empty first commit,
 * so the bot's agents can write from the start (on fleetd's computers nobody else can reach the folder to do it), as
 * the hub does; `gitInit: false` (the app's, when it clones repos into the bot) keeps a plain folder. Then it is added.
 */
async function create(c: Ctx, m: MachineId, input: ProjectAddInput, dryRun: boolean, deferAhead: boolean, proposed?: ProposedBot, personId?: string): Promise<ProjectAddOutput> {
  // A link that is down is no node too old: fleetd's computers are waited for (the service may be updating), any other is offline.
  const link = await linkSoon(c, m);
  if (!link.linked) throw problemError(offlineProblem(m));
  if (!link.can(CAP_FOLDER_MAKE)) throw cantMake(m);
  const title = input.title?.trim();
  let path: string;
  if (input.path !== undefined) path = folderPath(input.path);
  else {
    const root = (await repoScan(c, m).catch(nodeError(m))).projectsRoot;
    if (root === undefined) throw cantMake(m);
    path = `${root.replace(/\/+$/, "")}/${slugOr(title ?? "", "project")}`;
  }
  const gitInit = input.gitInit !== false;
  // Checked first, making nothing: the folder as the node names it, and whether it could be made.
  path = await folderMake(c, m, path, false, true).catch(folderRefused(m, path));
  // An empty folder that is already a project is that project, never a new one under another name. A bot being
  // deleted has it no more once its delete ends: a new bot of the same name, made just after, waits for that.
  if (!dryRun) await untilDeleted(c, m, path);
  const id = await inTx(c, (tx) => takenAt(tx, m, path, addedAt));
  if (id !== undefined) {
    const there = await inTx(c, (tx) => projectGet(tx, { machineId: m, projectId: id }));
    const named = there?.title ?? id;
    // The folder came from the name alone, as the apps make a bot: they show no folder to pick, only the name.
    if (input.path === undefined) {
      const archived = there?.archivedAt !== undefined;
      throw problemError(
        problem(
          "dest_exists",
          `The ${archived ? "archived " : ""}bot ${named} already has the folder ${m === RUNNER_ID ? path.slice(path.lastIndexOf("/") + 1) : `${path} on ${m}`}`,
          `${archived ? "Bring that bot back in Settings › Bots" : "Open that bot"}, or give the new one another name`,
        ),
      );
    }
    throw problemError(problem("dest_exists", `${path} on ${m} is already the bot ${named}`, "Open that bot, or pick another folder for the new one"));
  }
  if (dryRun) return { ...dry(m, path, folder()), next: `project_add with create makes ${path} on ${m}, a new bot.` };
  path = await folderMake(c, m, path, gitInit, false).catch(folderRefused(m, path));
  let facts = await checkout(c, m, path);
  // fleetd's computers make the folder (a repo) on the bot's first computer: no row shows it yet.
  if (gitInit && m === RUNNER_ID && !facts.isGit) facts = { ...facts, isGit: true, defaultBranch: BOT_BRANCH };
  const inspect = await inspectCheckout(c, facts);
  const added = await registerAt(c, m, path, title, facts, inspect, undefined, { ...newBot(input, personId), gitInit, deferAhead, check: deferAhead, proposed });
  return {
    next: `${added.inspect.leadNeeds}. Write to its lead with chat_send; project_repo_add adds a repo later.`,
    machineId: m,
    path,
    projectId: added.projectId,
    created: added.created,
    inspect: added.inspect,
  };
}

/** Why a clone can't go to `target`, which already exists. */
export function destTaken(m: MachineId, repo: GitHubRepo, target: { path: string; sameRemote: boolean }): ToolError {
  return problemError(
    target.sameRemote
      ? problem("dest_exists", `${m} already has a checkout of ${repo} at ${target.path}`, "Add that checkout instead (useExisting), or clone into another folder (dest)")
      : problem("dest_exists", `${target.path} already exists on ${m} and is not a checkout of ${repo}`, "Clone into another folder (dest), or move that one away"),
  );
}

// ---- Clones.

/**
 * What a finished clone becomes: a project, or a repo of one; `fix` is said when that fails. `add`
 * ends the clone (./clones.ts `end`) in the transaction that tells of it. `failed` hears why the clone or the add
 * failed, after its `project.add_failed`.
 */
export type CloneInto = {
  add(path: string, facts: RepoFacts, inspect: ProjectInspect, addId: string): Promise<unknown>;
  fix: string;
  failed?(problem: ProjectProblem, addId: string): Promise<void>;
};

/** Starts the clone's row and its run, which goes on after this returns; its add id. */
/** `into` gets the clone's own context, detached from any job's transaction: it runs once the clone ends. */
export async function startClone(c: Ctx, m: MachineId, repo: GitHubRepo, path: string, into: (path: string, bg: Ctx) => CloneInto, proposed?: ProposedBot): Promise<string> {
  const addId = proposed?.projectId ?? randomUUID();
  await inTx(c, async (tx) => {
    await begin(tx, c.service, { addId, machineId: m, repo, path });
    await proposed?.cloning(tx, m, path);
  });
  const held = `${c.team} ${addId}`;
  waiting(c.service).add(held);
  // The clone goes on after the call, or its job, has ended: in transactions of its own.
  const bg = detached(c);
  void cloneAndRegister(bg, m, repo, path, into(path, bg), addId, proposed)
    .catch((error) => console.error(`projects: a clone's end was not recorded: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => waiting(c.service).delete(held));
  return addId;
}

async function cloneAndRegister(c: Ctx, m: MachineId, repo: GitHubRepo, path: string, target: CloneInto, addId: string, proposed?: ProposedBot): Promise<void> {
  const clone = { addId, machineId: m, repo, path };
  const failed = async (p: ProjectProblem) => {
    const told = await inTx(c, async (tx) => {
      if (!(await end(tx, c.service, addId))) return false;
      const data = fitFailed({ addId, repo, path, problem: p });
      await append(tx, c.clock, { at: now(c), type: "project.add_failed", machineId: m, summary: jsPrefix(p.message, 200), data });
      await proposed?.failed(tx, p);
      return true;
    });
    if (!told) return;
    try {
      await target.failed?.(p, addId);
    } catch (error) {
      console.warn(`a failed clone was not told on: ${failure(error)}`);
    }
  };
  let facts: RepoFacts;
  try {
    facts = await repoClone(c, m, addId, cloneUrl(repo), path);
  } catch (e) {
    const message = e instanceof MachineError && e.kind === "node_failed" ? (e.nodeMessage ?? e.message) : (e as Error).message;
    // A machine that says what to do (fleetd's computers: install the App on the repo) is followed.
    const said = cloneProblem(message, repo, m, path);
    await failed(e instanceof MachineError && e.fix !== undefined ? { ...said, fix: e.fix } : said);
    return;
  }
  const active = await inTx(c, async (tx) => {
    if (proposed && !(await tx`select 1 from project_clones where add_id = ${addId} for update`).length) return false;
    await tellProgress(tx, c.clock, clone, "inspecting");
    return true;
  });
  if (!active) return;
  let inspect: ProjectInspect;
  try {
    inspect = await readRepo(c, repo, facts);
  } catch (e) {
    // On another host it may be a mirror of a GitHub repo: it is added only once its host says it isn't.
    if (!onGithub(repo)) {
      const why = (e as Error).message;
      await failed(problem("other", `${repo} was cloned to ${path} on ${m}, but not added: ${why}`, (why === ON_GITHUB && e instanceof ToolError && e.fix) || target.fix));
      return;
    }
    inspect = build(repo, noAnswers(), facts, [], true);
  }
  try {
    await target.add(path, facts, inspect, addId);
  } catch (e) {
    const why = e instanceof ToolError ? e.message : (e as Error).message;
    await failed(problem("other", `${repo} was cloned to ${path} on ${m}, but adding it failed: ${why}`, target.fix));
  }
}

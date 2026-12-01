// project_repo_add, project_repo_list and project_repo_remove (W79): the
// repos a project holds besides its own directory. A repo's files are a node checkout, a node "project" like any
// other, on the project's machine: adding one by path or by clone goes the way project_add does, then records the
// checkout as a repo of the project. While a project holds it, the checkout doesn't show as a project of its own. A
// folder that is another bot's is never taken (W845): its repo is cloned as a separate copy beside it. A project held
// as another's repo before then stays archived read-only (`holder`): its lead refused every start, wake and spawn. Its
// tasks end when the repo is removed (the leads area's removals); nothing on disk is deleted.
import { resumeIntro } from "./intro.ts";
import type {
  CloneTarget,
  GitHubRepo,
  MachineId,
  ProjectId,
  ProjectInspect,
  ProjectProblem,
  ProjectRef,
  ProjectRepo,
  ProjectRepoAddInput,
  ProjectRepoAddOutput,
  ProjectRepoListOutput,
  ProjectRepoRemoveOutput,
  ProjectSummary,
  RepoName,
  Role,
  TaskId,
} from "../../shared/contracts.ts";
import { SAME_REPO_THERE } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { CAP_PROJECT_ENV_COPY } from "../../shared/node_link.ts";
import type { RepoFacts } from "../../shared/sessions.ts";
import { requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import { unknownProject } from "../api/refusals.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { newUuid } from "../executor/index.ts";
import { projectEnvCopy, projectUpsert } from "../executor/projects.ts";
import { fromExecutor } from "../executor/tools.ts";
import { chat } from "../chat/index.ts";
import { leadWakes } from "../leads/seams.ts";
import { link } from "../link/index.ts";
import * as repos from "../repos/store.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
import { scopeOf } from "../work/store.ts";
import { appendAdded, bindScope, type CloneInto, cloneAndRegister, clones, destTaken, ensureOwn, now } from "./add.ts";
import { checkout, cloneTarget, inspectCheckout, problem, problemError, projectAt, readGithub, repoOf, requireRepoNode } from "./discover.ts";
import { fitAdded, githubRepo } from "./inspect.ts";
import { adoptSharedMode, repoNamed } from "./settings.ts";
import { archivedNote } from "./adding.ts";

export { archivedNote } from "./adding.ts";

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;
const stripSlash = (p: string) => (p.endsWith("/") ? p.slice(0, -1) : p);

/**
 * The first other project holding the checkout as a repo, with that repo (repos/mod.rs `holder`): while there is one,
 * the checkout's own project is archived read-only (its chat and history stay; its lead doesn't run and takes no message).
 */
export const holder = (hub: Hub, checkout: ProjectRef) => repos.holders(hub.db.conn, checkout)[0];


/** Refused for a project archived as another project's repo checkout. */
function notArchived(hub: Hub, r: ProjectRef): void {
  const held = holder(hub, r);
  if (!held) return;
  const [message, fix] = archivedNote(held.project, held.repo);
  throw new ToolError("invalid", message, fix);
}

/** The project, if the caller may act on it with `role` and it isn't itself archived as another project's repo. */
function target(hub: Hub, caller: Caller, role: Role, machineId: MachineId, projectId: ProjectId): [ProjectRef, ProjectSummary] {
  requireRole(caller, role, machineId);
  return known(hub, { machineId, projectId }, role !== "read");
}

/** The project `r`; to change it, it must not be archived as another project's repo. */
function known(hub: Hub, r: ProjectRef, change: boolean): [ProjectRef, ProjectSummary] {
  const project = store(hub).projectGet(r);
  if (!project) throw unknownProject(r);
  if (change) notArchived(hub, r);
  return [r, project];
}

/** The checkouts of the project's repos other than its own directory, on its machine: where its environment also goes. */
export function otherCheckouts(hub: Hub, r: ProjectRef): ProjectRef[] {
  return repos
    .of(hub.db.conn, r)
    .map((repo) => repo.checkout)
    .filter((c) => !same(c, r) && c.machineId === r.machineId);
}

const ownDirectory = (path: string) => new ToolError("invalid", `${path} is the bot's own directory.`, "Give another checkout");

/** The contracts' `checked!` rules on ProjectRepoAddInput, with their words. */
function checkInput(input: ProjectRepoAddInput): void {
  const bad = (why: string) => new ToolError("invalid", why);
  if (input.path !== undefined && input.url !== undefined) throw bad("give path or url, not both");
  if (input.path === undefined && input.url === undefined) throw bad("give path (a checkout on the bot's machine) or url (a GitHub repository)");
  if (input.path !== undefined && (input.dest !== undefined || input.useExisting !== undefined || input.copy !== undefined)) {
    throw bad("dest, useExisting and copy go with url only");
  }
  if (input.useExisting === true && input.copy === true) throw bad("give useExisting or copy, not both");
}

/** The directory at `path`, which must be a git checkout to be a repo. */
async function gitCheckout(hub: Hub, m: MachineId, path: string): Promise<RepoFacts> {
  const facts = await checkout(hub, m, path);
  if (!facts.isGit) {
    throw problemError(
      problem("not_a_git_repo", `${path} on ${m} is not a git repository`, "Give the repository's root directory, or run `git init` there first"),
    );
  }
  return facts;
}

/** What a lead's `repo_add` adds to the add (projects/calls.ts): a clone's end reaches `cloned` or `cloneFailed`. */
export type AddHooks = {
  /**
   * An Undo of the bot's own repo removal (projects/calls.ts): the checkout it held, which no bot has held since, is
   * taken back as it is, though it shows as a bot of its own since the removal.
   */
  takeBack?: boolean;
  cloned?(repo: ProjectRepo): void;
  cloneFailed?(problem: ProjectProblem, repo: GitHubRepo): void;
  /** The add of `repo` refused before its clone began, as gh on the workspace's machine doesn't show it. */
  unreached?(error: ToolError, repo: GitHubRepo): void;
};

async function add(hub: Hub, caller: Caller, input: ProjectRepoAddInput): Promise<ProjectRepoAddOutput> {
  checkInput(input);
  requireRole(caller, "operate", input.machineId);
  const r = { machineId: input.machineId, projectId: input.projectId };
  const asked = input.url ?? input.path ?? "the repo";
  const out = await addTo(hub, input, {
    cloned: (repo) => settleKept(hub, r, repo.repoKey),
    cloneFailed: (p, repo) => keepFailed(hub, r, asked, repo, p, "its clone failed"),
    unreached: (e, repo) => keepFailed(hub, r, asked, repo, { message: e.message, fix: e.personFix ?? e.fix }, "it was refused before its clone began"),
  });
  if (out.repo) settleKept(hub, r, out.repo.repoKey);
  return out;
}

/** How long a repo's kept failure stands for its retries: one line and one lead wake, not one per retry. */
export const KEPT_FOR_MS = 10 * 60_000;

const FAILED = "repo_failed:";
const ADDED = "repo_added:";

/**
 * The bot's newest kept line about `repo` (owner/name, any case): a failure (`repo_failed:`), or the line that said a
 * later add of it went through (`repo_added:`).
 */
function lastKept(hub: Hub, r: ProjectRef, repo: GitHubRepo): { source: string; createdMs: number } | undefined {
  const key = repo.toLowerCase();
  return (
    hub.db.conn
      .query<{ source: string; created_ms: number }, [string, string, string, string]>(
        `SELECT source, created_ms FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2
           AND (substr(source, 1, length(?3)) = ?3 OR substr(source, 1, length(?4)) = ?4) ORDER BY seq DESC LIMIT 1`,
      )
      .all(r.machineId, r.projectId, `${FAILED}${key}:`, `${ADDED}${key}:`)
      .map((x) => ({ source: x.source, createdMs: x.created_ms }))[0]
  );
}

const githubOf = (repoKey: string | undefined): GitHubRepo | undefined =>
  repoKey?.toLowerCase().startsWith("github.com/") ? (repoKey.slice("github.com/".length) as GitHubRepo) : undefined;

/**
 * The chat source of a line saying the repo `repoKey` was added (the lead's "Added the repo" card): it settles a kept
 * failure of that repo, so a later failure is a new line.
 */
export function addedSource(hub: Hub, repoKey: string | undefined): string | undefined {
  const repo = githubOf(repoKey);
  return repo === undefined ? undefined : `${ADDED}${repo.toLowerCase()}:${hub.clock.now()}:${newUuid()}`;
}

/**
 * A repo a person added to the bot after a kept failure no later add settled: the chat says it went through, so the
 * earlier line doesn't read as an open problem. A lead's repo_add posts its own "Added the repo" card instead, which
 * settles it too (`addedSource`): never two lines for one add.
 */
function settleKept(hub: Hub, r: ProjectRef, repoKey: string | undefined): void {
  const repo = githubOf(repoKey);
  const source = addedSource(hub, repoKey);
  if (repo === undefined || source === undefined) return;
  try {
    if (!lastKept(hub, r, repo)?.source.startsWith(FAILED)) return;
    chat(hub).add(r, { author: "system", text: `Added the repo ${repo}: the earlier failure is fixed.`, source });
  } catch (error) {
    console.warn("a repo's earlier failure was not marked fixed in its bot's chat:", error);
  }
}

/**
 * A repo a person asked for whose clone failed (a private repo on a machine whose gh isn't logged in), or that was
 * refused before its clone began as gh on the workspace's machine doesn't show it, stays with its bot, never dropped
 * without a word once the dialog that showed the failure closes: the bot's chat keeps the line with its fix, and its
 * lead hears that the person wants it, so "add it again" is all they need to say. Retries within `KEPT_FOR_MS` of a
 * failure still standing add nothing: one line and one wake, not one per retry.
 */
function keepFailed(hub: Hub, r: ProjectRef, asked: string, repo: GitHubRepo, p: { message: string; fix?: string | undefined }, what: string): void {
  const fix = p.fix ? ` Fix: ${p.fix.replace(/\.$/, "")}.` : "";
  const ask = fix.includes("again") ? " The lead adds it again when you ask." : " Then ask the lead to add it again.";
  const text = `Couldn't add the repo ${asked} yet: ${p.message.replace(/\.$/, "")}.${fix}${ask}`;
  try {
    const last = lastKept(hub, r, repo);
    if (last?.source.startsWith(FAILED) && hub.clock.now() - last.createdMs < KEPT_FOR_MS) return;
    chat(hub).add(r, { author: "system", text, source: `${FAILED}${repo.toLowerCase()}:${hub.clock.now()}:${newUuid()}` });
    leadWakes(hub).trigger(r, {
      kind: "line",
      line: "quiet",
      text: `A person added the repo ${asked} to this bot, and ${what}: ${p.message}.${fix} The chat says so. When they ask, add it again with repo_add.`,
    });
  } catch (error) {
    console.warn("a failed repo add was not kept in its bot's chat:", error);
  }
}

/**
 * `project_repo_add` once its caller may: the checkout attached, or its clone started. Adding a repo never touches
 * another bot: a folder that is another bot's, or a repo some bot holds, is never shared or archived; its repo is
 * cloned as a separate copy into a free folder beside it.
 */
export async function addTo(hub: Hub, input: ProjectRepoAddInput, hooks: AddHooks): Promise<ProjectRepoAddOutput> {
  checkInput(input);
  const [r] = known(hub, { machineId: input.machineId, projectId: input.projectId }, true);
  const m = r.machineId;
  if (input.name !== undefined && repos.byName(hub.db.conn, r, input.name)) {
    throw new ToolError(
      "invalid",
      `The bot already has a repo named ${input.name}.`,
      "Give another name, or leave it out for one made from the repo's",
    );
  }
  requireRepoNode(hub, m);
  if (input.path !== undefined) {
    const path = stripSlash(input.path);
    const at = projectAt(hub, m, path);
    if (at === r.projectId) throw ownDirectory(path);
    const facts = await gitCheckout(hub, m, path);
    const mine = repos.of(hub.db.conn, r).find((repo) => at !== undefined && same(repo.checkout, { machineId: m, projectId: at }));
    if (mine) throw new ToolError("invalid", `${path} is already the bot's repo ${mine.name}.`);
    if (at === undefined || free(hub, { machineId: m, projectId: at }, hooks.takeBack === true)) {
      const inspect = await inspectCheckout(hub, facts);
      return added(m, await attachCheckout(hub, r, input.name, path, facts, inspect, undefined, hooks.takeBack === true));
    }
    // Another bot's folder: a separate copy of its repo, cloned beside it.
    const repo = facts.remote !== undefined ? githubRepo(facts.remote) : undefined;
    if (repo === undefined) {
      throw new ToolError(
        "invalid",
        `${path} is the bot ${whose(hub, { machineId: m, projectId: at })}'s folder, and its repo isn't on GitHub to copy.`,
        "Copy that folder yourself and add the copy, or add the repo to that bot instead",
      );
    }
    alreadyHas(hub, r, repo);
    await reachable(hub, repo, hooks);
    const t = await cloneTarget(hub, m, repo, path);
    return startClone(hub, r, input.name, repo, await freeFolder(hub, m, repo, path), t, hooks);
  }
  const repo = repoOf(input.url as string);
  alreadyHas(hub, r, repo);
  // Before cloning: does gh see it, and is the destination free?
  await reachable(hub, repo, hooks);
  const t = await cloneTarget(hub, m, repo, input.dest);
  if (!t.exists) return startClone(hub, r, input.name, repo, t, undefined, hooks);
  // A folder no bot uses, holding this repo: it is used as it is, or copied, as asked. A bot's folder is never
  // shared with another bot (its sessions would take this bot's environment): it is copied.
  const unused = t.sameRemote && (t.projectId === undefined || free(hub, { machineId: m, projectId: t.projectId }, false));
  if (unused && input.useExisting === true) {
    const facts = await gitCheckout(hub, m, t.path);
    const inspect = await inspectCheckout(hub, facts);
    return added(m, await attachCheckout(hub, r, input.name, t.path, facts, inspect, undefined));
  }
  if (unused && input.copy !== true) throw sameRepoThere(m, repo, t.path);
  if (input.dest !== undefined && input.copy !== true) throw t.projectId === undefined ? destTaken(m, repo, t) : botsFolder(hub, m, t.path, t.projectId);
  return startClone(hub, r, input.name, repo, await freeFolder(hub, m, repo, t.path), t, hooks);
}

/**
 * Before cloning `repo`: gh on the workspace's machine shows it. A refusal reaches `hooks.unreached` (a person's add
 * keeps it in the chat), then the caller. A lead's own add has no `unreached`: it reads the refusal itself.
 */
async function reachable(hub: Hub, repo: GitHubRepo, hooks: AddHooks): Promise<void> {
  try {
    await readGithub(hub, repo, undefined);
  } catch (error) {
    if (error instanceof ToolError) hooks.unreached?.(error, repo);
    throw error;
  }
}

/** Whether the checkout may be added as it is: no live bot's (`repos.inUse`), or one an Undo takes back that no bot holds. */
const free = (hub: Hub, checkout: ProjectRef, takeBack: boolean) =>
  takeBack ? repos.holders(hub.db.conn, checkout).length === 0 : !repos.inUse(hub.db.conn, checkout);

/** Refused when the bot already has the GitHub repo `repo`, before anything is cloned. */
function alreadyHas(hub: Hub, r: ProjectRef, repo: GitHubRepo): void {
  const had = repos.of(hub.db.conn, r).find((x) => x.repoKey?.toLowerCase() === `github.com/${repo}`.toLowerCase());
  if (had) throw new ToolError("invalid", `The bot already has ${repo}: its repo ${had.name}.`);
}

/**
 * Starts cloning `repo` into `t` as a repo of the project. `beside`: the taken folder a separate copy goes next to, said
 * in the answer (`separateFrom`).
 */
function startClone(
  hub: Hub,
  r: ProjectRef,
  name: RepoName | undefined,
  repo: GitHubRepo,
  t: CloneTarget,
  beside: CloneTarget | undefined,
  hooks: AddHooks,
): ProjectRepoAddOutput {
  const m = r.machineId;
  const run = clones(hub).start();
  const path = t.path;
  const into = (p: string): CloneInto => ({
    add: async (at, facts, inspect, addId) => {
      const got = await attachCheckout(hub, r, name, at, facts, inspect, addId);
      hooks.cloned?.(got);
    },
    fix: `Add the folder ${p} on ${m} as a repo again: the copy there is added as it is`,
    ...(hooks.cloneFailed ? { failed: (p: ProjectProblem) => hooks.cloneFailed?.(p, repo) } : {}),
  });
  void cloneAndRegister(hub, m, repo, path, into, run);
  const owner = beside?.projectId !== undefined ? whose(hub, { machineId: m, projectId: beside.projectId }) : undefined;
  const why = beside === undefined ? "" : owner !== undefined ? `${beside.path} is the bot ${owner}'s, so this is a separate copy. ` : `${beside.path} is taken, so this is a separate copy. `;
  return {
    path,
    addId: run.addId,
    ...(beside !== undefined ? { separateFrom: beside.path } : {}),
    next: `${why}Cloning into ${path} on ${m}. Follow events_wait for project.clone_progress, then project.added or project.add_failed with data.addId ${run.addId}.`,
  };
}

/** How many folders next to a taken one a separate copy tries: `<path>-2` up to `<path>-<COPIES_MAX>`. */
const COPIES_MAX = 20;

/** The first folder next to `taken` that is free for a separate copy: `<taken>-2`, `<taken>-3`… */
async function freeFolder(hub: Hub, m: MachineId, repo: GitHubRepo, taken: string): Promise<CloneTarget> {
  for (let n = 2; n <= COPIES_MAX; n++) {
    const t = await cloneTarget(hub, m, repo, `${taken}-${n}`);
    if (!t.exists && t.projectId === undefined) return t;
  }
  throw problemError(problem("dest_exists", `${taken}-2 to ${taken}-${COPIES_MAX} on ${m} are all taken`, "Move some of those folders away, then add it again"));
}

/** The title of the bot whose folder the checkout is: the bot holding it as a repo, else its own. */
function whose(hub: Hub, checkout: ProjectRef): string {
  const bot = holder(hub, checkout)?.project ?? checkout;
  return store(hub).projectGet(bot)?.title ?? bot.projectId;
}

/** A clone's `dest` is a bot's folder, which is never shared with another bot. */
function botsFolder(hub: Hub, m: MachineId, path: string, projectId: ProjectId): ToolError {
  return problemError(
    problem("dest_exists", `${path} on ${m} is the bot ${whose(hub, { machineId: m, projectId })}'s folder`, "Pick another folder, or leave it out for a separate copy beside it"),
  );
}

/** A folder no bot uses already holds the repo: the person picks between using it and a separate copy. */
function sameRepoThere(m: MachineId, repo: GitHubRepo, path: string): ToolError {
  return new ToolError(
    "invalid",
    `${m} already has a copy of ${repo} at ${path}`,
    "Add that copy as it is (useExisting), or make a separate one in a free folder next to it (copy)",
    SAME_REPO_THERE,
    "Use the same copy, or make a separate one",
  );
}

function added(m: MachineId, repo: ProjectRepo): ProjectRepoAddOutput {
  const path = repo.path ?? "";
  return { path, repo, next: `${repo.name} is a repo of the bot now, at ${path} on ${m}.` };
}

/**
 * Records the checkout at `path` on the project's machine, a folder no live bot uses (`free`), as a repo of the
 * project: registered on the node when it isn't a project yet, the project's environment copied to it, and
 * `project.added` (the project's) saying so.
 */
export async function attachCheckout(
  hub: Hub,
  r: ProjectRef,
  name: RepoName | undefined,
  given: string,
  facts: RepoFacts,
  inspect: ProjectInspect,
  addId: string | undefined,
  takeBack = false,
): Promise<ProjectRepo> {
  const m = r.machineId;
  // Again, for a clone that ends after the project was removed or archived.
  if (!store(hub).projectGet(r)) throw unknownProject(r);
  notArchived(hub, r);
  const path = stripSlash(given);
  const there = projectAt(hub, m, path);
  if (there === r.projectId) throw ownDirectory(path);
  let checkout: ProjectRef;
  if (there !== undefined) {
    checkout = { machineId: m, projectId: there };
    const mine = repos.of(hub.db.conn, r).find((repo) => same(repo.checkout, checkout));
    if (mine) throw new ToolError("invalid", `${path} is already the bot's repo ${mine.name}.`);
    // A bot came to that folder meanwhile: it stays that bot's.
    if (!free(hub, checkout, takeBack)) throw new ToolError("invalid", `${path} is the bot ${whose(hub, checkout)}'s folder now.`, "Add the repo again for a separate copy");
  } else {
    const id = newUuid();
    await projectUpsert(hub, m, id, path.split("/").pop() ?? path, path).catch((e) => {
      throw fromExecutor(e);
    });
    checkout = { machineId: m, projectId: id };
  }
  bindScope(hub, m, checkout.projectId, facts);
  ensureOwn(hub, checkout, path, "the checkout's own repo");
  const repo = hub.db.transaction((c) => {
    // Named as asked, else from its remote or folder, made unique in the project.
    const named = name ?? repos.freeName(c, r, repos.nameFor(scopeOf(c, checkout)?.repoKey ?? path));
    return repos.attach(c, r, named, checkout);
  });
  repo.path ??= path;
  if (link(hub).can(m, CAP_PROJECT_ENV_COPY)) {
    await projectEnvCopy(hub, m, r.projectId, checkout.projectId).catch((error) =>
      console.warn("the project's environment was not copied to its new repo:", error),
    );
  }
  // A repo other bots share brings its train's merge mode with it.
  try {
    adoptSharedMode(hub, r);
  } catch (error) {
    console.warn("the shared repo's merge mode was not taken:", error);
  }
  const title = store(hub).projectGet(r)?.title ?? r.projectId;
  const data = fitAdded({ ...(addId !== undefined ? { addId } : {}), title, path, created: there === undefined, inspect });
  appendAdded(hub, m, r.projectId, `${repo.name} added to ${title} on ${m}: ${inspect.leadNeeds}`, data);
  // A new bot's intro waited for its first repo (intro.ts).
  void resumeIntro(hub, r);
  return repo;
}

function list(hub: Hub, caller: Caller, input: { machineId: MachineId; projectId: ProjectId }): ProjectRepoListOutput {
  const [r] = target(hub, caller, "read", input.machineId, input.projectId);
  const got = repos.of(hub.db.conn, r);
  const next =
    got.length === 0
      ? "A plain folder: project_repo_add adds a repo by path or GitHub URL."
      : "project_repo_add adds another; project_repo_remove takes one out.";
  return { repos: got, next };
}

/**
 * The leads area's removals, `hub.area("lead_removals")` (Rust's `leads.removals`), made at the leads area's start:
 * `endRemovedRepos` cancels the live tasks whose repo is gone and names them. Until it is made, a removal cancels none
 * here, and the tasks end at their next start.
 */
type Removals = { reconcile(r: ProjectRef): Promise<void>; endRemovedRepos(): Promise<string[]> };

function remove(hub: Hub, caller: Caller, input: { machineId: MachineId; projectId: ProjectId; name: RepoName }): Promise<ProjectRepoRemoveOutput> {
  requireRole(caller, "operate", input.machineId);
  return removeFrom(hub, { machineId: input.machineId, projectId: input.projectId }, input.name);
}

/** `project_repo_remove` once its caller may: the repo out of the project, its tasks ended. */
export async function removeFrom(hub: Hub, project: ProjectRef, name: RepoName): Promise<ProjectRepoRemoveOutput> {
  const [r] = known(hub, project, true);
  const repo = repoNamed(hub, r, name) as ProjectRepo;
  if (same(repo.checkout, r)) {
    throw new ToolError("invalid", `${repo.name} is the bot's own directory.`, "project_remove removes the bot itself");
  }
  repos.detach(hub.db.conn, r, repo.name);
  // Keyed on `repos`: a stop before this ends them at the next start.
  const cancelled: TaskId[] = (await hub.peek<Removals>("lead_removals")?.endRemovedRepos()) ?? [];
  // Every client lists the project's repos and its projects again.
  events(hub).append({
    at: now(hub),
    type: "project.settings",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: `${repo.name} removed from the bot`,
    data: { repoRemoved: repo.name },
  });
  const path = repo.path ?? repo.checkout.projectId;
  let next = `Its checkout stays at ${path} on ${repo.checkout.machineId}, files and all.`;
  if (repos.holders(hub.db.conn, repo.checkout).length === 0) {
    next += " No bot holds it now, so it shows as a bot of its own again; project_remove forgets it (its files stay).";
  }
  return { removed: repo, cancelled, next };
}

export function register(tools: Registry): void {
  tools.add("project_repo_add", (hub, caller, input) => add(hub, caller, input));
  tools.add("project_repo_list", (hub, caller, input) => list(hub, caller, input));
  tools.add("project_repo_remove", (hub, caller, input) => remove(hub, caller, input));
}

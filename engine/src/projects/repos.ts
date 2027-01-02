// project_repo_add, project_repo_list and project_repo_remove (the hub's hub/projects/repos.ts): the repos a
// project holds besides its own directory. A repo's files are a node checkout on the project's machine: adding one
// by path or by clone goes the way project_add does, then records the checkout as a repo of the project. While a
// project holds it, the checkout doesn't show as a project of its own. A folder that is another bot's is never taken:
// its repo is cloned as a separate copy beside it. A project held as another's repo before then stays archived
// read-only. Nothing on disk is deleted.
// A repo's removal ends its tasks once it commits (`endRemovedRepos`).
import { nameFor } from "fleetd/hub/repos/names";
import { archivedNote, problem, problemError } from "fleetd/hub/projects/adding";
import { repoKeyOf, repoOfKey } from "fleetd/shared/git_host";
import { randomUUID } from "node:crypto";
import { SAME_REPO_THERE } from "fleetd/contracts";
import type { CloneTarget, GitHubRepo, MachineId, ProjectInspect, ProjectProblem, ProjectRef, ProjectRepo, ProjectRepoAddInput, ProjectRepoAddOutput, ProjectRepoListOutput, ProjectRepoRemoveOutput, RepoName } from "fleetd/contracts";
import { fitAdded } from "fleetd/hub/projects/inspect";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { CAP_PROJECT_ENV_COPY } from "fleetd/shared/node_link";
import type { RepoFacts } from "fleetd/shared/sessions";
import { addJob, afterCommit, append, byBot, type Caller, failure, requireRole, together, type Tx, unknownProject, viewing } from "../area.ts";
import { appendAdded, bindScope, destTaken, startClone, startOf, upsertOnNode } from "./add.ts";
import { pendingRepo, resumeIntro } from "./intro.ts";
import { end } from "./clones.ts";
import { boxCanFetch, checkout, cloneTarget, type Ctx, inspectCheckout, inTx, linkOf, nodeCall, READ_TIMEOUT_MS, readRepo, remoteRepo, repoOf, requireRepoNode, unreadFix } from "./discover.ts";
import { botFolder } from "../plugs/machines.ts";
import { adoptSharedMode, issuesSince, repoNamed, settleTrains } from "./settings.ts";
import { addedAt, folderPath, projectGet, projectNamed, repos, scopeOf, takenAt } from "./store.ts";
import { recordActivity, repoFailedWake, repoUnreachedWake } from "../chat/activity.ts";
import { held } from "../chat/messages.ts";
import { LEAD_MESSAGE_JOB } from "../chat/ports.ts";
import { unbind } from "../tasks/work/store.ts";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { endRemovedRepos } from "../leads/follow.ts";
import { leadGet, wakeLead } from "../leads/lead_wakes.ts";
import { leadTarget, reposOn } from "../leads/runs_on.ts";
import { webGithubPath } from "../github/install.ts";
import { settingsPath } from "../settings_path.ts";
import { webAddress } from "../web/origin.ts";

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** Refused for a project archived as another project's repo checkout. */
async function notArchived(tx: Tx, r: ProjectRef): Promise<void> {
  const [held] = await repos.holders(tx, r);
  if (!held) return;
  const [message, fix] = archivedNote(held.project, held.repo);
  throw new ToolError("invalid", message, fix);
}

/** The project `r`; to change it, it must not be archived as another project's repo. */
async function known(tx: Tx, r: ProjectRef, change: boolean): Promise<ProjectRef> {
  if (!(await projectGet(tx, r))) throw unknownProject(r);
  if (change) await notArchived(tx, r);
  return r;
}

/** The checkouts of the project's repos other than its own directory, on its machine: where its environment also goes. */
export async function otherCheckouts(tx: Tx, r: ProjectRef): Promise<ProjectRef[]> {
  return (await repos.of(tx, r)).map((repo) => repo.checkout).filter((c) => !same(c, r) && c.machineId === r.machineId);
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
async function gitCheckout(c: Ctx, m: MachineId, path: string): Promise<RepoFacts> {
  const facts = await checkout(c, m, path);
  if (!facts.isGit) {
    throw problemError(problem("not_a_git_repo", `${path} on ${m} is not a git repository`, "Give the repository's root directory, or run `git init` there first"));
  }
  return facts;
}

/** What a lead's `repo_add` and an Undo add to the add (./calls.ts): a clone's end reaches `cloned` or `cloneFailed`, on the instance that ran it. */
export type AddHooks = {
  /**
   * An Undo of the bot's own repo removal (./calls.ts): the checkout it held, which no bot has held since, is taken
   * back as it is, though it shows as a bot of its own since the removal.
   */
  takeBack?: boolean;
  /** The caller posts the bot's "Added the repo" card once it is added (a lead's repo_add): the card says a failure the
   * chat kept for it is fixed (its source, `addedSource`), so no line of its own says so. */
  card?: boolean;
  cloned?(repo: ProjectRepo, addId: string): Promise<void>;
  cloneFailed?(problem: ProjectProblem, addId: string, repo: GitHubRepo): Promise<void>;
  /** The add refused before its clone began: GitHub doesn't show the repo to the workspace, or its machine can't fetch it. */
  unreached?(error: ToolError, repo: GitHubRepo): Promise<void>;
};

export async function add(c: Ctx, caller: Caller, input: ProjectRepoAddInput): Promise<ProjectRepoAddOutput> {
  checkInput(input);
  requireRole(caller, "operate", input.machineId);
  const r = { machineId: input.machineId, projectId: input.projectId };
  const asked = input.url ?? input.path ?? "the repo";
  const settled = await pendingRepo(c.service, c.team, r);
  let result: ProjectRepoAddOutput | undefined;
  try {
    result = await addTo(c, input, {
      cloned: () => settled(true),
      cloneFailed: (p, _id, repo) => keepFailed(c, r, asked, repo, p, "clone").finally(() => settled(false)),
      unreached: (e, repo) => keepFailed(c, r, asked, repo, { message: e.message, ...(e.fix ? { fix: e.fix } : {}) }, "unreached", e.fix?.includes(`${settingsPath("Connections")}`) ? githubLink(c) : undefined),
    });
    return result;
  } finally {
    if (!result?.addId) await settled(result !== undefined);
  }
}

/** The workspace's Settings › Workspace › Connections in the web app, where an owner or admin installs fleetd's GitHub App on an account. */
const githubLink = (c: Ctx) => webAddress(c.service.config, webGithubPath(c.team));

/**
 * A repo a person asked for whose clone failed (a private repo on a machine whose gh isn't logged in), or that was
 * refused before its clone began as GitHub doesn't show it to the workspace (fleetd's GitHub App isn't on its
 * account), stays with its bot, never dropped without a word once the dialog that showed the failure closes, as the
 * hub keeps it: the bot's chat keeps the line with its fix (and `link`, where the App is installed), and its lead
 * hears that the person wants it, so "add it again" is all they say; for one the App doesn't reach, that its chat gets
 * the Connect GitHub button. A retry that fails again within FAILED_AGAIN_MS of
 * the line, still unresolved, says nothing more and wakes nobody, as the hub does: one line and one wake, not one a try.
 */
async function keepFailed(c: Ctx, r: ProjectRef, asked: string, repo: GitHubRepo, p: { code?: ProjectProblem["code"]; message: string; fix?: string }, how: "clone" | "unreached", link?: string): Promise<void> {
  const fix = p.fix ? ` Fix: ${p.fix.replace(/\.$/, "")}.` : "";
  const where = link === undefined ? "" : ` ${settingsPath("Connections")}: ${link}`;
  const ask = fix.includes("again") ? " The lead adds it again when you ask." : " Then ask the lead to add it again.";
  const text = `Couldn't add the repo ${asked} yet: ${p.message.replace(/\.$/, "")}.${fix}${where}${ask}`;
  const what = how === "clone" ? "its clone failed" : "it was refused before its clone began";
  try {
    const next = await unreadFix(c, repo, p.fix, p.code);
    await inTx(c, async (tx) => {
      const last = await lastSaid(tx, r, repo);
      if (last?.failed && c.clock.now() - last.atMs < FAILED_AGAIN_MS) return;
      await recordActivity(tx, c.clock, r, { kind: "repo", tone: "warning", label: `Couldn't add ${asked}`, detail: text, text, source: `${FAILED}${repoWord(repo)}:${c.clock.now()}` });
      await wakeLead(tx, c.clock, r, {
        kind: "line",
        line: "request",
        text: next !== undefined && next !== p.fix ? repoUnreachedWake(asked, what, p.message, next) : repoFailedWake(asked, what, p.message, p.fix, link),
      });
    });
  } catch (error) {
    console.warn(`a failed repo add was not kept in its bot's chat: ${failure(error)}`);
  }
}

/** How long a bot's unresolved "Couldn't add the repo" line stands for every retry of that repo that fails again. */
export const FAILED_AGAIN_MS = 10 * 60_000;
/** The sources of a bot's lines about a repo a person asked for: `<kind><owner/name, lower case>:<ms>`. */
const FAILED = "repo_failed:";
const ADDED = "repo_added:";
const repoWord = (repo: string) => repo.toLowerCase();

/** The newest record the bot has about `repo`: a failure (unresolved) or its fix, and when. */
async function lastSaid(tx: Tx, r: ProjectRef, repo: string): Promise<{ failed: boolean; atMs: number } | undefined> {
  const failed = `${FAILED}${repoWord(repo)}:`;
  const added = `${ADDED}${repoWord(repo)}:`;
  const [row] = await tx<{ source: string; created_ms: string }[]>`select source, created_ms from (
      select source, created_ms, n from chat_activity
      where machine_id = ${r.machineId} and project_id = ${r.projectId}
        and (left(source, ${failed.length}) = ${failed} or left(source, ${added.length}) = ${added})
      union all
      select source, created_ms, n from chat_messages
      where machine_id = ${r.machineId} and project_id = ${r.projectId}
        and (left(source, ${failed.length}) = ${failed} or left(source, ${added.length}) = ${added})
    ) s
    order by created_ms desc, n desc limit 1`;
  return row ? { failed: row.source.startsWith(failed), atMs: Number(row.created_ms) } : undefined;
}

/** The source of a bot's "Added the repo" card for the repo `repoKey`: it resolves a "Couldn't add the repo" line before it. */
export function addedSource(repoKey: string | undefined, nowMs: number): string | undefined {
  const repo = repoKey === undefined ? undefined : repoOfKey(repoKey);
  return repo === undefined ? undefined : `${ADDED}${repoWord(repo)}:${nowMs}`;
}

/**
 * A repo added to the bot by the person: a "Couldn't add the repo" line still standing for it gets its fix said under
 * it, with no wake, as the hub says it. One the lead adds says so with its "Added the repo" card instead (`card`).
 */
async function sayFixed(tx: Tx, c: Ctx, r: ProjectRef, repoKey: string | undefined): Promise<void> {
  const repo = repoKey === undefined ? undefined : repoOfKey(repoKey);
  if (repo === undefined || !(await lastSaid(tx, r, repo))?.failed) return;
  const text = `Added the repo ${repo}: the earlier failure is fixed.`;
  await recordActivity(tx, c.clock, r, { kind: "repo", label: `Added ${repo}`, detail: text, text, source: addedSource(repoKey, c.clock.now()) as string });
}

/**
 * Before cloning `repo` into a bot on `m`: its host shows it to the workspace, and fleetd's computers, when it runs
 * there, can fetch it. A refusal reaches `hooks.unreached` (a person's add keeps it in the chat), then the caller.
 */
async function reachable(c: Ctx, m: MachineId, repo: GitHubRepo, hooks: AddHooks): Promise<void> {
  try {
    await readRepo(c, repo, undefined);
    await boxCanFetch(c, m, repo);
  } catch (error) {
    if (error instanceof ToolError) await hooks.unreached?.(error, repo);
    throw error;
  }
}

/**
 * `project_repo_add` once its caller may: the checkout attached, or its clone started. Adding a repo never touches
 * another bot: a folder that is another bot's, or a repo some bot holds, is never shared or archived; its repo is
 * cloned as a separate copy into a free folder beside it.
 */
export async function addTo(c: Ctx, input: ProjectRepoAddInput, hooks: AddHooks): Promise<ProjectRepoAddOutput> {
  checkInput(input);
  const r = { machineId: input.machineId, projectId: input.projectId };
  const m = r.machineId;
  const takeBack = hooks.takeBack === true;
  await inTx(c, async (tx) => {
    await known(tx, r, true);
    if (input.name !== undefined && (await repos.byName(tx, r, input.name))) {
      throw new ToolError("invalid", `The bot already has a repo named ${input.name}.`, "Give another name, or leave it out for one made from the repo's");
    }
  });
  await requireRepoNode(c, m);
  if (input.path !== undefined) {
    const path = folderPath(input.path);
    const at = await inTx(c, (tx) => takenAt(tx, m, path));
    if (at === r.projectId) throw ownDirectory(path);
    const facts = await gitCheckout(c, m, path);
    const there = at === undefined ? undefined : { machineId: m, projectId: at };
    if (there !== undefined) {
      const mine = (await inTx(c, (tx) => repos.of(tx, r))).find((repo) => same(repo.checkout, there));
      if (mine) throw new ToolError("invalid", `${path} is already the bot's repo ${mine.name}.`);
    }
    if (there === undefined || (await inTx(c, (tx) => free(tx, there, takeBack)))) {
      const inspect = await inspectCheckout(c, facts);
      return added(m, await attachCheckout(c, r, input.name, path, facts, inspect, undefined, takeBack, hooks.card));
    }
    // Another bot's folder: a separate copy of its repo, cloned beside it.
    const repo = remoteRepo(facts);
    if (repo === undefined) {
      throw new ToolError(
        "invalid",
        `${path} is the bot ${await whose(c, there)}'s folder, and its repo isn't on GitHub to copy.`,
        "Copy that folder yourself and add the copy, or add the repo to that bot instead",
      );
    }
    await alreadyHas(c, r, repo);
    await reachable(c, m, repo, hooks);
    const t = await cloneTarget(c, m, repo, path);
    return await cloneInto(c, r, input.name, repo, await freeFolder(c, m, repo, path), t, hooks);
  }
  const repo = repoOf(input.url as string);
  await alreadyHas(c, r, repo);
  // Before cloning: does its host show it, and is the destination free?
  await reachable(c, m, repo, hooks);
  const t = await cloneTarget(c, m, repo, input.dest);
  if (!t.exists) return await cloneInto(c, r, input.name, repo, t, undefined, hooks);
  // A folder no live bot uses, holding this repo: it is used as it is, or copied, as asked. A bot's folder (its own,
  // or a repo it holds) is never shared with another bot (its sessions would take this bot's environment): it is
  // copied. Anything else in the way is copied beside too, unless the person named the folder.
  const projectId = t.projectId;
  const unused = t.sameRemote && (projectId === undefined || (await inTx(c, (tx) => free(tx, { machineId: m, projectId }, false))));
  if (unused && input.useExisting === true) {
    const facts = await gitCheckout(c, m, t.path);
    const inspect = await inspectCheckout(c, facts);
    return added(m, await attachCheckout(c, r, input.name, t.path, facts, inspect, undefined, false, hooks.card));
  }
  if (unused && input.copy !== true) throw sameRepoThere(m, repo, t.path);
  if (input.dest !== undefined && input.copy !== true) {
    await inTx(c, (tx) => takenAt(tx, m, t.path, addedAt));
    throw projectId === undefined ? destTaken(m, repo, t) : await botsFolder(c, m, t.path, projectId);
  }
  return await cloneInto(c, r, input.name, repo, await freeFolder(c, m, repo, t.path), t, hooks);
}

/** Whether the checkout may be added as it is: no live bot's (`repos.inUse`), or one an Undo takes back that no bot holds. */
async function free(tx: Tx, checkout: ProjectRef, takeBack: boolean): Promise<boolean> {
  return takeBack ? (await repos.holders(tx, checkout)).length === 0 : !(await inUse(tx, checkout));
}

/**
 * Whether the checkout is a bot's (the hub's `repos.inUse`), which adding a repo never takes from it: another
 * project holds it as a repo, or it is a live bot of its own, one the team has and that isn't archived, whether its
 * lead ever ran or not. Only an archived bot's folder may be added as it is.
 */
export async function inUse(tx: Tx, checkout: ProjectRef): Promise<boolean> {
  if ((await repos.holders(tx, checkout)).length > 0) return true;
  const bot = await projectGet(tx, checkout);
  return bot !== undefined && bot.archivedAt === undefined;
}

/** Refused when the bot already has the GitHub repo `repo`, before anything is cloned. */
async function alreadyHas(c: Ctx, r: ProjectRef, repo: GitHubRepo): Promise<void> {
  const had = (await inTx(c, (tx) => repos.of(tx, r))).find((x) => x.repoKey?.toLowerCase() === repoKeyOf(repo).toLowerCase());
  if (had) throw new ToolError("invalid", `The bot already has ${repo}: its repo ${had.name}.`);
}

/**
 * Starts cloning `repo` into `t` as a repo of the project. `beside`: the taken folder a separate copy goes next to, said
 * in the answer (`separateFrom`).
 */
async function cloneInto(
  c: Ctx,
  r: ProjectRef,
  name: RepoName | undefined,
  repo: GitHubRepo,
  t: CloneTarget,
  beside: CloneTarget | undefined,
  hooks: AddHooks,
): Promise<ProjectRepoAddOutput> {
  const m = r.machineId;
  const path = t.path;
  const failed = hooks.cloneFailed;
  const addId = await startClone(c, m, repo, path, (p, bg) => ({
    add: async (at, facts, inspect, id) => {
      const got = await attachCheckout(bg, r, name, at, facts, inspect, id, false, hooks.card);
      await hooks.cloned?.(got, id);
    },
    fix: `Add the folder ${p} on ${m} as a repo again: the copy there is added as it is`,
    ...(failed ? { failed: (p: ProjectProblem, id: string) => failed(p, id, repo) } : {}),
  }));
  const owner = beside?.projectId !== undefined ? await whose(c, { machineId: m, projectId: beside.projectId }) : undefined;
  const why = beside === undefined ? "" : owner !== undefined ? `${beside.path} is the bot ${owner}'s, so this is a separate copy. ` : `${beside.path} is taken, so this is a separate copy. `;
  return {
    path,
    addId,
    ...(beside !== undefined ? { separateFrom: beside.path } : {}),
    next: `${why}Cloning into ${path} on ${m}. Follow events_wait for project.clone_progress, then project.added or project.add_failed with data.addId ${addId}.`,
  };
}

/** How many folders next to a taken one a separate copy tries: `<path>-2` up to `<path>-<COPIES_MAX>`. */
const COPIES_MAX = 20;

/** The first folder next to `taken` that is free for a separate copy: `<taken>-2`, `<taken>-3`… */
async function freeFolder(c: Ctx, m: MachineId, repo: GitHubRepo, taken: string): Promise<CloneTarget> {
  for (let n = 2; n <= COPIES_MAX; n++) {
    const t = await cloneTarget(c, m, repo, `${taken}-${n}`);
    if (!t.exists && t.projectId === undefined) return t;
  }
  throw problemError(problem("dest_exists", `${taken}-2 to ${taken}-${COPIES_MAX} on ${m} are all taken`, "Move some of those folders away, then add it again"));
}

/** The title of the bot whose folder the checkout is: the bot holding it as a repo, else its own. */
async function whose(c: Ctx, checkout: ProjectRef): Promise<string> {
  return await inTx(c, (tx) => whoseIn(tx, checkout));
}

async function whoseIn(tx: Tx, checkout: ProjectRef): Promise<string> {
  const bot = (await repos.holders(tx, checkout))[0]?.project ?? checkout;
  return (await projectGet(tx, bot))?.title ?? bot.projectId;
}

/** A clone's `dest` is a bot's folder, which is never shared with another bot. */
async function botsFolder(c: Ctx, m: MachineId, path: string, projectId: string): Promise<ToolError> {
  return problemError(
    problem("dest_exists", `${path} on ${m} is the bot ${await whose(c, { machineId: m, projectId })}'s folder`, "Pick another folder, or leave it out for a separate copy beside it"),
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
 * project: registered on the node when it isn't a project yet. The project's environment is copied to it, and
 * `project.added` (the project's) says so; a clone's end (`addId`) goes in the same transaction.
 */
export async function attachCheckout(
  c: Ctx,
  r: ProjectRef,
  name: RepoName | undefined,
  given: string,
  read: RepoFacts,
  seen: ProjectInspect,
  addId: string | undefined,
  takeBack = false,
  card = false,
): Promise<ProjectRepo> {
  const m = r.machineId;
  const path = folderPath(given);
  // Again, for a clone that ends after the project was removed or archived.
  const existing = await inTx(c, async (tx) => {
    await known(tx, r, true);
    const there = await takenAt(tx, m, path);
    if (there === r.projectId) throw ownDirectory(path);
    if (there === undefined) return there;
    const checkout = { machineId: m, projectId: there };
    const mine = (await repos.of(tx, r)).find((repo) => same(repo.checkout, checkout));
    if (mine) throw new ToolError("invalid", `${path} is already the bot's repo ${mine.name}.`);
    // A bot came to that folder meanwhile: it stays that bot's.
    if (!(await free(tx, checkout, takeBack))) throw new ToolError("invalid", `${path} is the bot ${await whoseIn(tx, checkout)}'s folder now.`, "Add the repo again for a separate copy");
    return there;
  });
  const checkout = existing !== undefined ? { machineId: m, projectId: existing } : { machineId: m, projectId: randomUUID() };
  if (existing === undefined) await upsertOnNode(c, checkout, path.split("/").pop() ?? path, path);
  const { facts, inspect, sha } = await startOf(c, m, read, seen);
  const repo = await inTx(c, async (tx) => {
    await bindScope(tx, c, checkout, facts, sha);
    await repos.ensureOwn(tx, checkout, path);
    // Named as asked, else from its remote or folder, made unique in the project.
    const named = name ?? (await repos.freeName(tx, r, nameFor((await scopeOf(tx, checkout))?.repoKey ?? path)));
    const repo = await repos.attach(tx, r, named, checkout);
    // The bot takes the repo's issues from now on. The checkout's own bot stops, and starts anew if it is let go of.
    const since = issuesSince(c);
    if (since !== null)
      await tx`update repos set issues_since_ms = case when project_id = ${r.projectId} then ${since}::bigint end
        where checkout_machine_id = ${m} and checkout_project_id = ${checkout.projectId} and machine_id = ${m} and project_id in (${r.projectId}, ${checkout.projectId})`;
    repo.path ??= path;
    const title = (await projectGet(tx, r))?.title ?? r.projectId;
    const data = fitAdded({ ...(addId !== undefined ? { addId } : {}), title, path, created: existing === undefined, inspect });
    await appendAdded(tx, c, m, r.projectId, `${repo.name} added to ${title} on ${m}: ${inspect.leadNeeds}`, data);
    if (addId !== undefined) await end(tx, c.service, addId);
    // A repo other bots share brings its train's merge mode with it, as the repo shows.
    await adoptSharedMode(tx, c.clock, r);
    // And a train it has with a bot that isn't live goes by this one (`settleTrain`).
    await settleTrains(tx, [r]);
    if (!card) await sayFixed(tx, c, r, (await scopeOf(tx, checkout))?.repoKey);
    return repo;
  });
  if ((await linkOf(c, m)).can(CAP_PROJECT_ENV_COPY)) {
    await nodeCall(c, m, "project", { op: "project_env_copy", from: r.projectId, to: checkout.projectId }, READ_TIMEOUT_MS).catch((error) =>
      console.warn(`the project's environment was not copied to its new repo: ${failure(error)}`),
    );
  }
  // A new bot's intro waited for its first repo (./intro.ts), once the repo is there for any transaction to read.
  const resume = () => void viewing(byBot(r), () => resumeIntro(c.service, c.team, r));
  if (c.tx) afterCommit(c.tx, resume);
  else resume();
  return repo;
}

export async function list(tx: Tx, caller: Caller, input: { machineId: MachineId; projectId: string }): Promise<ProjectRepoListOutput> {
  requireRole(caller, "read", input.machineId);
  const r = { machineId: input.machineId, projectId: input.projectId };
  const [proj, got] = await together(projectGet(tx, r), repos.of(tx, r));
  if (!proj) throw unknownProject(r);
  const next = got.length === 0 ? "A plain folder: project_repo_add adds a repo by path or GitHub URL." : "project_repo_add adds another; project_repo_remove takes one out.";
  return { repos: await reposOn(tx, r, got, (await leadTarget(tx, r)).machineId), next };
}

export async function remove(tx: Tx, c: Dropping, caller: Caller, input: { machineId: MachineId; projectId: string; name: RepoName }): Promise<ProjectRepoRemoveOutput> {
  requireRole(caller, "operate", input.machineId);
  return removeFrom(tx, c, { machineId: input.machineId, projectId: input.projectId }, input.name, true);
}

/**
 * `project_repo_remove` once its caller may: the repo out of the project. `own`: a person's, who may drop the own repo
 * of a bot on fleetd's computers (`dropOwn`); elsewhere a bot's own directory is its repo's checkout, and stays.
 */
export async function removeFrom(tx: Tx, c: Dropping, project: ProjectRef, name: RepoName, own = false): Promise<ProjectRepoRemoveOutput> {
  const r = await known(tx, project, true);
  const repo = (await repoNamed(tx, r, name)) as ProjectRepo;
  if (same(repo.checkout, r)) {
    if (own && r.machineId === RUNNER_ID) return await dropOwn(tx, c, r, repo);
    throw new ToolError("invalid", `${repo.name} is the bot's own directory.`, "project_remove removes the bot itself");
  }
  await repos.detach(tx, r, repo.name);
  // The repo's live tasks end, once this commits (the leads area's removals).
  const cancelled = await endRemovedRepos(tx);
  // Every client lists the project's repos and its projects again.
  await append(tx, c.clock, {
    at: isoMs(c.clock.now()),
    type: "project.settings",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: `${repo.name} removed from the bot`,
    data: { repoRemoved: repo.name },
  });
  const path = repo.path ?? repo.checkout.projectId;
  let next = `Its checkout stays at ${path} on ${repo.checkout.machineId}, files and all.`;
  if ((await repos.holders(tx, repo.checkout)).length === 0) {
    next += " No bot holds it now, so it shows as a bot of its own again; project_remove forgets it (its files stay).";
  }
  return { removed: repo, cancelled, next };
}

/**
 * A bot on fleetd's computers off its own repo (`project_repo_remove` of it, a person's): the bot holds no repo, and
 * its folder starts as a plain one at its lead's next start. There its folder is no
 * checkout on a disk but a clone made on its lead's computer, so dropping the repo leaves nothing behind: what is the way
 * for a bot whose repo fleetd's GitHub App doesn't reach, whose lead can't start, to run again, and to take another
 * repo with project_repo_add after. Its folder moves to where a plain bot's goes. Its work's binding goes with it, so nothing makes the repo its own again
 * (`repos.ensureOwn`); its live tasks in it end. A bot with no lead whose messages wait starts its lead with them now,
 * not at their next try; one whose lead is up starts it again in the new folder.
 */
async function dropOwn(tx: Tx, c: Dropping, r: ProjectRef, repo: ProjectRepo): Promise<ProjectRepoRemoveOutput> {
  await repos.detach(tx, r, repo.name);
  await unbind(tx, r);
  const cancelled = await endRemovedRepos(tx);
  // Its folder is a plain bot's now, where one goes on fleetd's computers (`<home>/bots/<name>`), no longer the clone's
  // under `<home>/src`: the screens show where its lead works.
  const was = await projectGet(tx, r);
  const folder = await botFolder(tx, r.projectId, was?.workspaceRoot || r.projectId);
  if (was) await projectNamed(tx, r, was.title, folder, was.lastActivityAt);
  await append(tx, c.clock, {
    at: isoMs(c.clock.now()),
    type: "project.settings",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: `${repo.name} removed from the bot: it holds no repo now`,
    data: { repoRemoved: repo.name },
  });
  const what = (repo.repoKey && repoOfKey(repo.repoKey)) || repo.name;
  const title = was?.title ?? r.projectId;
  let next = `The bot holds no repo now: its lead starts in an empty folder, ${folder}, and what was pushed to ${what} stays there. Add a repo, in Settings › Bots › ${title} › Repos, adds another.`;
  // The bot's machine says the new folder on its stream, as a rename does (./settings.ts `rename`): the stream's last
  // word on a bot is written over its row at each of its sessions' updates, and would put the clone's path back.
  // Missed (fleetd's computers away), its lead's next start reports the plain folder.
  if (was && c.service && c.team !== undefined && c.seams) {
    const told = { service: c.service, team: c.team, seams: c.seams, clock: c.clock };
    afterCommit(tx, () =>
      void viewing(byBot(r), () => nodeCall(told, r.machineId, "project", { op: "project_upsert", projectId: r.projectId, title: was.title, workspaceRoot: folder }, READ_TIMEOUT_MS)).catch((e: unknown) =>
        console.warn(`hosted: ${c.team}: ${r.projectId}'s new folder wasn't said on its stream; its lead's next start says it: ${failure(e)}`),
      ),
    );
  }
  if (await leadGet(tx, r)) {
    // A lead up works in the clone still, and an instance taking its computer over would name the new folder for it: its
    // session ends as Restart lead ends one (its turn under way stopped, its history kept where it ran), and the next
    // starts in the new folder. One whose start is refused now stays as it is.
    const { switchSoon } = await import("../leads/fresh.ts");
    if (c.service && (await switchSoon(tx, c.service, r).then(() => true, () => false))) next += " Its lead starts again there now, in a new session.";
    return { removed: repo, cancelled, next };
  }
  const newest = (await held(tx, r)).at(-1);
  if (newest) {
    await addJob(tx, LEAD_MESSAGE_JOB, { projectRef: r, messageId: newest.messageId, now: false });
    next += " Its lead starts now with the messages waiting for it.";
  }
  return { removed: repo, cancelled, next };
}

/** What dropping a repo is told: a person's remove (`remove`) carries what reaches the bot's machine. */
type Dropping = Pick<Ctx, "clock"> & Partial<Pick<Ctx, "service" | "team" | "seams">>;

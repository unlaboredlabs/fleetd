// What adding a project reads before it adds anything: the node calls behind
// it (executor/repos.rs: scan a machine for checkouts, look at a path, make a folder, clone, `gh repo list` there),
// GitHub's view of a repository through the hub's gh, the machine a clone goes to, and project_discover. The node does
// the filesystem and git work on its machine; gh runs on the hub machine, and `gh repo list` falls back to the target
// worker when the hub has no gh login.
import { cloneUrl, hostOf, HOSTS, nameOf, parseRepo, repoToAdd } from "../../shared/git_host.ts";
import { tokenHostOf, tokenRemote } from "../../shared/git_login.ts";
import type {
  CloneTarget,
  GitHubCandidate,
  GitHubRepo,
  GitHubRepos,
  MachineId,
  MachineRepos,
  ProjectDiscoverInput,
  ProjectDiscoverOutput,
  ProjectId,
  ProjectInspect,
  ProjectProblem,
} from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { CAP_REPOS } from "../../shared/node_link.ts";
import type { GhRepo, GhRepos, RepoFacts, ScannedRepo, SessionCall } from "../../shared/sessions.ts";
import { jsPrefix } from "../../shared/text.ts";
import type { Hub } from "../api/hub.ts";
import { unknownMachine } from "../api/refusals.ts";
import type { Caller } from "../api/registry.ts";
import { allows } from "../auth/index.ts";
import { AppGh } from "../github_app/gh.ts";
import { githubApps } from "../github_app/index.ts";
import { sealedTo } from "../github_app/sessions.ts";
import { appHosts } from "../host_apps/clients.ts";
import { HostAppError, hostApps } from "../host_apps/index.ts";
import { ON_GITHUB } from "../host_apps/rules.ts";
import { cloneToken as hostCloneToken, NodeTooOld } from "../host_tokens/index.ts";
import { ExecutorError, executors, type NodeOperation } from "../executor/index.ts";
import { scrubbed } from "../host_tokens/rules.ts";
import { eligibleLeadMachines } from "../leads/placement.ts";
import { link } from "../link/index.ts";
import { rolesOn } from "../machine_roles/places.ts";
import { beingDeleted } from "../project_lead/erase.ts";
import { store } from "../store/hub_store.ts";
import { type HostApi, hostApi, hostReaders } from "../train/host_api.ts";
import {
  bestWorker as best,
  build,
  folder,
  type GitHubAnswers,
  isGitHubRepo,
  leadNeeds,
  noAnswers,
  repoGate,
  shortRemote,
  type Worker,
} from "./inspect.ts";
import { githubAskFix } from "../github_app/app_rules.ts";
import { problem, problemError } from "./adding.ts";
import { settingsPath } from "../../shared/settings_path.ts";

export { problem, problemError } from "./adding.ts";

/** A scan reads at most a few hundred directories; an older node never answers the call at all. */
export const SCAN_TIMEOUT_MS = 10_000;
/** gh lists the user's repos and each org's, one call per owner. */
export const GH_TIMEOUT_MS = 120_000;
/** A large repository over a slow link. */
export const CLONE_TIMEOUT_MS = 60 * 60_000;

/**
 * Where gh runs for adding a project: on the hub machine, as the workspace's GitHub App for a repo it reaches (so one
 * connected a moment ago can be added), else on the machine's own login. An inspection is not a train read, so it feeds
 * no status source. Tests set their own before the first call.
 */
export type AddingGh = { github: () => HostApi };

const noFresh = { expect() {}, forget() {}, touch() {}, fail() {} };

export const addingGh = (hub: Hub) =>
  hub.area<AddingGh>("project_adding_gh", (h) => ({
    github: () => hostReaders(new AppGh(githubApps(h)), noFresh, Date.now, Bun.sleep).github,
  }));



/** Whether `m`'s node can take the repo calls now. An older node drops its link on a call it can't decode, so it is never sent one. */
export const repoNode = (hub: Hub, m: MachineId): ProjectProblem | undefined =>
  repoGate(m, executors(hub).isConnected(m), link(hub).can(m, CAP_REPOS));

/** Throws the problem `repoNode` names. */
export function requireRepoNode(hub: Hub, m: MachineId): void {
  const p = repoNode(hub, m);
  if (p) throw problemError(p);
}

export function nodeProblem(m: MachineId, e: unknown): ProjectProblem {
  if (e instanceof ExecutorError && e.kind === "not_connected") {
    return problem("machine_offline", `${m} is offline`, `Start fleetd on ${m} (fleetd node run) or check its network, then try again`);
  }
  // An older node can't decode the call and never answers it.
  if (e instanceof ExecutorError && e.kind === "node_failed" && e.extra.nodeMessage?.startsWith("no answer within")) {
    return problem("node_too_old", `fleetd on ${m} did not answer: it may be too old to add bots`, `Run fleetd update on ${m}`);
  }
  return problem("other", e instanceof Error ? e.message : String(e), `fleetd doctor shows what is wrong on ${m}`);
}

/** Throws `nodeProblem`'s error for a failed node call. */
export const nodeError = (m: MachineId) => (e: unknown): never => {
  throw problemError(nodeProblem(m, e));
};

// ---- The node calls (executor/repos.rs).

function nonEmpty(m: MachineId, op: NodeOperation, what: string, value: string): string {
  if (value === "") throw ExecutorError.failed(m, op, `the ${what} is empty`);
  return value;
}

/** A machine's `repo_scan`: its checkouts, where a clone goes and where a new project's folder goes. */
export type RepoScan = { cloneRoot: string; projectsRoot?: string; repos: ScannedRepo[] };

export async function repoScan(hub: Hub, m: MachineId): Promise<RepoScan> {
  const out = await executors(hub).call(m, "read", { op: "repo_scan" }, SCAN_TIMEOUT_MS);
  if (out.kind !== "repos") throw ExecutorError.failed(m, "read", "the node sent no repo list");
  return { cloneRoot: out.cloneRoot, ...(out.projectsRoot !== undefined ? { projectsRoot: out.projectsRoot } : {}), repos: out.repos };
}

/** Makes a new project's folder at `path` (absolute, or `~/x`): its absolute path. Only to a node listing CAP_FOLDER_MAKE. */
export async function folderMake(hub: Hub, m: MachineId, path: string, gitInit: boolean, dryRun: boolean): Promise<string> {
  const call: SessionCall = { op: "folder_make", path: nonEmpty(m, "project", "path", path), gitInit, dryRun };
  const out = await executors(hub).call(m, "project", call, SCAN_TIMEOUT_MS);
  if (out.kind !== "folder") throw ExecutorError.failed(m, "project", "the node did not say where the folder is");
  return out.path;
}

export async function repoInspect(hub: Hub, m: MachineId, path: string): Promise<RepoFacts> {
  const out = await executors(hub).call(m, "read", { op: "repo_inspect", path: nonEmpty(m, "read", "path", path) }, SCAN_TIMEOUT_MS);
  if (out.kind !== "repo_facts") throw ExecutorError.failed(m, "read", "the node sent no repo facts");
  const { kind: _kind, ...facts } = out;
  return facts;
}

export async function ghRepoListOn(hub: Hub, m: MachineId): Promise<GhRepos> {
  const out = await executors(hub).call(m, "read", { op: "gh_repo_list" }, GH_TIMEOUT_MS);
  if (out.kind !== "gh_repos") throw ExecutorError.failed(m, "read", "the node sent no gh repo list");
  const { kind: _kind, ...repos } = out;
  return repos;
}

/** The workspace's GitHub App token for the GitHub repo at `url`, reaching that repo alone, sealed to machine `m`: what its clone reads a
 * private repo with, so no machine needs a `gh auth login` for it. Undefined where the App doesn't reach the repo
 * (the machine's own login clones it, as before) or the machine can't take a secret. */
export async function cloneToken(hub: Hub, m: MachineId, url: string): Promise<string | undefined> {
  if (tokenRemote(url)) {
    // GitCafe and Origin: the same, from the workspace's connection there. A node too old to keep such a token to its
    // host is refused in so many words, never sent one.
    try {
      return await hostCloneToken(hub, m, url);
    } catch (error) {
      if (error instanceof NodeTooOld) throw error;
      console.warn(`a clone of ${parseRepo(url)} on ${m} goes without the workspace's token: ${(error as Error).message}`);
      return undefined;
    }
  }
  if (!url.startsWith(`https://${HOSTS.github.key}/`)) return undefined;
  const repo = parseRepo(url);
  if (repo === undefined) return undefined;
  try {
    const token = await githubApps(hub).tokenFor(repo, [repo]);
    return token === undefined ? undefined : sealedTo(hub, m, token);
  } catch (error) {
    console.warn(`a clone of ${repo} on ${m} goes without the workspace's GitHub token: ${(error as Error).message}`);
    return undefined;
  }
}

/** Clones on the node; its progress frames go to the run's watcher (`clones`) until this returns. `needsCommit`: a clone
 * with no commit checked out is refused. */
export async function repoClone(hub: Hub, m: MachineId, addId: string, url: string, dest: string, needsCommit = false): Promise<RepoFacts> {
  const token = await cloneToken(hub, m, url);
  const call: SessionCall = {
    op: "repo_clone",
    addId: nonEmpty(m, "project", "add id", addId),
    url: nonEmpty(m, "project", "url", url),
    dest: nonEmpty(m, "project", "destination", dest),
    ...(token !== undefined ? { token } : {}),
    ...(needsCommit ? { needsCommit } : {}),
  };
  const out = await executors(hub).call(m, "project", call, CLONE_TIMEOUT_MS);
  if (out.kind !== "repo_facts") throw ExecutorError.failed(m, "project", "the node sent no repo facts");
  const { kind: _kind, ...facts } = out;
  return facts;
}

/** The bot at `workspaceRoot` on `m` as a folder list shows it: none while that bot is being deleted. */
function addedAt(hub: Hub, m: MachineId, workspaceRoot: string): ProjectId | undefined {
  const projectId = projectAt(hub, m, workspaceRoot);
  return projectId !== undefined && beingDeleted(hub, { machineId: m, projectId }) ? undefined : projectId;
}

/** The node project whose directory is `workspaceRoot` on `m`, as the hub has the machine's projects or checkouts cached. */
export function projectAt(hub: Hub, m: MachineId, workspaceRoot: string): ProjectId | undefined {
  const direct = store(hub)
    .projectsList(m)
    .find((p) => p.workspaceRoot === workspaceRoot)?.projectId;
  if (direct !== undefined) return direct;
  return hub.db.conn
    .query<{ node_project_id: string }, [string, string]>(
      "SELECT node_project_id FROM project_checkouts WHERE run_machine_id = ? AND workspace_root = ? ORDER BY updated_ms DESC LIMIT 1",
    )
    .get(m, workspaceRoot)?.node_project_id;
}

// ---- The machine a project goes to.

/** Every machine as a clone target, for `bestWorker`. */
function workers(hub: Hub): Worker[] {
  const ex = executors(hub);
  const running = ex.running();
  return store(hub)
    .machinesList()
    .map((m) => {
      const id = m.machineId;
      const load = link(hub).load(id);
      return {
        machineId: id,
        connected: ex.isConnected(id) && m.status !== "offline",
        capable: link(hub).can(id, CAP_REPOS),
        ready: ex.isReady(id),
        running: running.filter((r) => r.thread.machineId === id).length,
        ...(load ? { load: load.load1 / Math.max(load.cpus, 1) } : {}),
      };
    });
}

/** The machine a new bot goes to, of those `among` takes. */
export const bestWorker = (hub: Hub, among: (m: MachineId) => boolean = () => true): MachineId | undefined => {
  // Deterministic placement order: own machines that take agents and support repo calls, ascending by machineId.
  const ex = executors(hub);
  const placed = eligibleLeadMachines(
    store(hub)
      .machinesList()
      .filter((m) => among(m.machineId))
      .map((m) => ({
        machineId: m.machineId,
        online: ex.isConnected(m.machineId) && m.status !== "offline",
        agents: rolesOn(hub.db.conn, m.machineId).agents && m.agentsMac !== true,
        ready: link(hub).can(m.machineId, CAP_REPOS) && m.status !== "degraded",
      })),
  );
  if (placed[0]) return placed[0].machineId;
  return best(workers(hub).filter((w) => among(w.machineId)));
};

export function targetMachine(hub: Hub, given: MachineId | undefined): MachineId {
  const m = given ?? bestWorker(hub);
  if (m === undefined) {
    throw problemError(
      problem(
        "no_worker",
        "nothing is connected to run the bot: no computer is online",
        `Connect a computer in ${settingsPath()} › Machines, or start fleetd on one that joined`,
      ),
    );
  }
  const machine = store(hub).machineGet(m);
  if (!machine) throw unknownMachine(m);
  if (machine.agentsMac === true) {
    throw new ToolError(
      "invalid",
      `${m} is the agents' Mac: a tool for every bot's agents, where no bot lives`,
      "Add the bot on another machine; its agents use the Mac with `mac run` and `mac sim`",
    );
  }
  requireRepoNode(hub, m);
  return m;
}

export function repoOf(text: string): GitHubRepo {
  const repo = repoToAdd(text);
  if (repo === undefined) {
    throw new ToolError(
      "invalid",
      `${text} is not a GitHub repository`,
      `Give ${cloneUrl("owner/repo")}, git@${HOSTS.github.key}:owner/repo.git or owner/repo`,
    );
  }
  return repo;
}

export const remoteRepo = (facts: RepoFacts) => (facts.remote !== undefined ? repoToAdd(facts.remote) : undefined);

// ---- The host's view, and a checkout's.

/** GitHub's view of `repo` through the hub's gh. Throws only when gh is logged in but cannot see the repository. */
export async function readGithub(hub: Hub, repo: GitHubRepo, local: RepoFacts | undefined): Promise<ProjectInspect> {
  const seen = await hostApi({ github: addingGh(hub).github() }, repo).inspectRepo(repo, local);
  if (!("kind" in seen)) return seen;
  throw problemError(
    problem(
      "gh_no_access",
      `gh on the workspace's machine can't see ${repo}: it is private to another account, renamed, or misspelled`,
      `Check the name; or run \`gh auth login\` on the workspace's machine with an account that can read ${repo}`,
    ),
  );
}

/**
 * What a lead does about `repo`, which its host doesn't show: for GitHub, its chat gets the Connect GitHub button,
 * unless the App has the whole account already, when it is the name that is wrong. `fix`: any other host's.
 */
export function unreadFix(hub: Hub, repo: GitHubRepo, fix: string | undefined): string | undefined {
  if (tokenHostOf(repo) !== undefined) return fix;
  return githubApps(hub).reaches(repo) ? `GitHub is connected and has no ${repo} to show: ask the person for the right name` : githubAskFix(repo);
}

/**
 * The host's view of `repo`: GitHub's as `readGithub`, GitCafe's and Origin's through the workspace's own app there.
 * Throws why it can't be added: not connected, not reached by the app, or only a mirror of a GitHub repo.
 */
export async function readRepo(hub: Hub, repo: GitHubRepo, local: RepoFacts | undefined): Promise<ProjectInspect> {
  if (tokenHostOf(repo) === undefined) return readGithub(hub, repo, local);
  const name = hostOf(repo).name;
  const fix = `Settings › Connections › ${name} tests the connection and lists the repos it reaches`;
  try {
    await hostApps(hub).repoCheck(repo);
  } catch (error) {
    const message = scrubbed((error as Error).message);
    throw new ToolError(error instanceof HostAppError ? error.kind : "failed", message, message === ON_GITHUB ? undefined : fix);
  }
  // The app reaches it: what can't be read of its CI and rules is said, and doesn't keep the repo out, as on GitHub.
  let seen;
  try {
    seen = await hostApi({ github: addingGh(hub).github(), ...appHosts(hub) }, repo).inspectRepo(repo, local);
  } catch (error) {
    const why = `${name} didn't give the CI and merge rules of ${repo}: ${scrubbed((error as Error).message)}`;
    return { ...build(repo, noAnswers(), local, [jsPrefix(why, 300)], true), leadNeeds: `CI and merge rules unknown: ${name} didn't give them` };
  }
  if ("kind" in seen) throw new ToolError("not_found", `${name} doesn't show ${repo} to fleetd's app`, fix);
  return { ...seen, leadNeeds: jsPrefix(leadNeeds(seen, true, []), 300) };
}

/** A checkout's inspect: its host's view when its remote is on one fleetd is connected to, else what the checkout itself shows; a plain folder's says so. */
export async function inspectCheckout(hub: Hub, facts: RepoFacts): Promise<ProjectInspect> {
  if (!facts.isGit) return folder();
  const repo = remoteRepo(facts);
  const host = repo === undefined ? undefined : tokenHostOf(repo);
  if (repo !== undefined && (host === undefined || hostApps(hub).connected(host))) return readRepo(hub, repo, facts);
  const own = build(undefined, noAnswers(), facts, [], true);
  if (repo === undefined) return own;
  const name = hostOf(repo).name;
  return { ...own, repo, leadNeeds: `${name} isn't connected: the lead can work here, and opening and merging PRs needs ${name} in Settings › Connections` };
}

/** The directory at `path` on `m` (a git checkout, or a plain folder), or why it can't be a project. */
export async function checkout(hub: Hub, m: MachineId, path: string): Promise<RepoFacts> {
  requireRepoNode(hub, m);
  const facts = await repoInspect(hub, m, path).catch(nodeError(m));
  if (!facts.exists) {
    throw problemError(
      problem(
        "path_missing",
        `${path} does not exist on ${m}`,
        `Check the path on ${m}, or clone the repo there by giving its GitHub URL instead`,
      ),
    );
  }
  return facts;
}

export async function cloneTarget(hub: Hub, m: MachineId, repo: GitHubRepo, dest: string | undefined): Promise<CloneTarget> {
  requireRepoNode(hub, m);
  let path: string;
  if (dest !== undefined) path = dest.endsWith("/") ? dest.slice(0, -1) : dest;
  else {
    const root = (await repoScan(hub, m).catch(nodeError(m))).cloneRoot;
    const name = nameOf(repo);
    path = `${root.replace(/\/+$/, "")}/${name}`;
  }
  const facts = await repoInspect(hub, m, path).catch(nodeError(m));
  const projectId = addedAt(hub, m, path);
  return {
    machineId: m,
    path,
    exists: facts.exists,
    sameRemote: facts.isGit && remoteRepo(facts) === repo,
    ...(projectId !== undefined ? { projectId } : {}),
  };
}

// ---- project_discover.

export async function discover(hub: Hub, caller: Caller, input: ProjectDiscoverInput): Promise<ProjectDiscoverOutput> {
  const machines = store(hub)
    .machinesList()
    .map((m) => m.machineId)
    .filter((m) => input.machineId === undefined || input.machineId === m)
    .filter((m) => allows(caller, "read", m));
  const scans = await Promise.all(
    machines.map(async (m): Promise<MachineRepos> => {
      const gate = repoNode(hub, m);
      if (gate) return { machineId: m, online: executors(hub).isConnected(m), repos: [], problem: gate };
      try {
        const scan = await repoScan(hub, m);
        return {
          machineId: m,
          online: true,
          cloneRoot: scan.cloneRoot,
          ...(scan.projectsRoot !== undefined ? { projectsRoot: scan.projectsRoot } : {}),
          repos: scan.repos.map((r) => {
            const projectId = addedAt(hub, m, r.path);
            const repo = r.remote !== undefined ? repoToAdd(r.remote) : undefined;
            return {
              path: r.path,
              name: r.path.split("/").pop() ?? r.path,
              ...(r.remote !== undefined ? { remote: shortRemote(r.remote) } : {}),
              ...(repo !== undefined ? { repo } : {}),
              ...(projectId !== undefined ? { projectId } : {}),
            };
          }),
        };
      } catch (e) {
        return { machineId: m, online: true, repos: [], problem: nodeProblem(m, e) };
      }
    }),
  );
  const bestMachine = bestWorker(hub, (m) => allows(caller, "read", m));
  const github: GitHubRepos =
    input.github === false ? { owners: [], repos: [] } : await ghList(hub, input.machineId === undefined ? bestMachine : machines[0], scans);
  return {
    machines: scans,
    github,
    ...(bestMachine !== undefined ? { best: bestMachine } : {}),
    next: "Add one with project_add (path on a machine, or url to clone); project_add with dryRun shows its CI and merge rules first.",
  };
}

/**
 * `gh repo list` on the hub, else on `fallback`'s node, with the repositories the workspace's GitHub App is installed
 * on: most recently pushed first. The App's list stands alone where gh is logged in nowhere.
 */
async function ghList(hub: Hub, fallback: MachineId | undefined, scans: MachineRepos[]): Promise<GitHubRepos> {
  const [gh, app] = await Promise.all([ghOnly(hub, fallback, scans), appList(hub, scans)]);
  if (app === undefined) return gh;
  const seen = new Set(app.repos.map((r) => r.repo.toLowerCase()));
  const repos = [...app.repos, ...gh.repos.filter((r) => !seen.has(r.repo.toLowerCase()))];
  repos.sort((a, b) => (b.pushedAt ?? "").localeCompare(a.pushedAt ?? ""));
  const owners = [...app.owners, ...gh.owners.filter((o) => !app.owners.includes(o))];
  // gh's problem matters only while the App lists nothing either.
  if (app.repos.length === 0) return { ...gh, owners };
  return { ghOn: gh.ghOn ?? "app", owners, repos };
}

/** The App's repositories as candidates; undefined without an App, or when GitHub doesn't answer. */
async function appList(hub: Hub, scans: MachineRepos[]): Promise<{ owners: string[]; repos: GitHubCandidate[] } | undefined> {
  let listed: Awaited<ReturnType<ReturnType<typeof githubApps>["repoList"]>>;
  try {
    listed = await githubApps(hub).repoList();
  } catch (e) {
    console.warn(`project_discover: the GitHub App's repositories not read: ${(e as Error).message}`);
    return undefined;
  }
  if (listed === undefined) return undefined;
  const repos = listed.repos
    .filter((r) => isRepo(r.repo))
    .map((r) => ({
      repo: r.repo,
      url: r.url,
      private: r.private,
      ...(r.description !== undefined ? { description: jsPrefix(r.description, 300) } : {}),
      ...(r.pushedAt !== undefined ? { pushedAt: r.pushedAt } : {}),
      checkouts: checkoutsOf(scans, r.repo),
    }));
  return { owners: listed.owners, repos };
}

const checkoutsOf = (scans: MachineRepos[], repo: string) =>
  scans.flatMap((s) =>
    s.repos
      .filter((f) => f.repo === repo)
      .map((f) => ({ machineId: s.machineId, path: f.path, ...(f.projectId !== undefined ? { projectId: f.projectId } : {}) })),
  );

/** `gh repo list` on the hub, else on `fallback`'s node. */
async function ghOnly(hub: Hub, fallback: MachineId | undefined, scans: MachineRepos[]): Promise<GitHubRepos> {
  let listed = await addingGh(hub).github().repoList();
  let ghOn: string | undefined = "hub";
  if (listed.problem !== undefined && fallback !== undefined && repoNode(hub, fallback) === undefined) {
    try {
      const theirs = await ghRepoListOn(hub, fallback);
      if (theirs.problem === undefined) {
        listed = theirs;
        ghOn = fallback;
      }
    } catch {}
  }
  const p =
    listed.problem !== undefined
      ? problem(
          "gh_unavailable",
          `gh repo list did not run: ${listed.problem} on the workspace's machine${ghOn === "hub" ? "" : " or the worker"}`,
          "Run `gh auth login` on the workspace's machine, or paste the repository's URL",
        )
      : undefined;
  if (p) ghOn = undefined;
  const repos: GitHubCandidate[] = [];
  for (const r of listed.repos as GhRepo[]) {
    const repo = r.nameWithOwner;
    if (!isRepo(repo)) continue;
    const checkouts = checkoutsOf(scans, repo);
    repos.push({
      repo,
      url: r.url,
      private: r.isPrivate ?? false,
      ...(r.description != null ? { description: jsPrefix(r.description, 300) } : {}),
      ...(r.pushedAt != null ? { pushedAt: r.pushedAt } : {}),
      checkouts,
    });
  }
  return { ...(ghOn !== undefined ? { ghOn } : {}), owners: listed.owners, repos, ...(p ? { problem: p } : {}) };
}

const isRepo = (s: unknown): s is string => typeof s === "string" && isGitHubRepo(s);

// What adding a project reads before it adds anything (the hub's hub/projects/discover.ts): the node calls behind it
// (scan a machine for checkouts, look at a path, make a folder, clone, `gh repo list` there), GitHub's view of a
// repository, the machine a clone goes to, and project_discover.
//
// What differs from the hub:
// - A node call goes over the link to whichever instance holds the machine's socket (./seams.ts `call`), and no
//   transaction is held while it runs: each read of the team's rows is a short transaction of its own.
// - GitHub is read through the team's GitHub App (`GitHubSide`), not a gh logged in on the hub machine. A team with
//   none reads no CI or merge rules, as a hub whose gh isn't logged in, and lists repos with gh on its best machine.
// - A repo on GitCafe or Origin is read, and listed, through the team's own connection there (src/hosts); one on a
//   host the team hasn't connected is refused by address, and its checkout is added as any other folder of git.
import { offline } from "fleetd/hub/api/refusals";
import { problem, problemError } from "fleetd/hub/projects/adding";
import { cloneUrl, githubRemoteRepo, hostOf, HOSTS, nameOf, parseRepo, withoutHttpUsername } from "fleetd/shared/git_host";
import type { CloneTarget, GitHubCandidate, GitHubRepo, GitHubRepos, MachineId, MachineRepos, ProjectDiscoverInput, ProjectDiscoverOutput, ProjectInspect, ProjectProblem } from "fleetd/contracts";
import { bestWorker as best, build, folder, githubRepo, isGitHubRepo, leadNeeds, noAnswers, repoGate, shortRemote, type Worker } from "fleetd/hub/projects/inspect";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { CAP_GIT_HOSTS, CAP_REPOS } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { GhRepo, GhRepos, RepoFacts, ScannedRepo, SessionCall } from "fleetd/shared/sessions";
import { jsPrefix } from "fleetd/shared/text";
import { allows, type Caller, type Service, type Tx } from "../area.ts";
import { githubAskFix } from "fleetd/hub/github_app/app_rules";
import { reaches } from "../github/app.ts";
import { access, connected, connectedHosts, hostClient, onGithub } from "../hosts/index.ts";
import { machineLink } from "../link/area.ts";
import { call, GITHUB_APP, MachineError, type NodeOperation, type Seams } from "./seams.ts";
import { forEveryBot, sees } from "../hidden.ts";
import { addedAt, folderPath } from "./store.ts";
import { providedOn } from "../plugs.ts";
import { cantRunAgents } from "../machines/own_runners.ts";
import { computerCantFetch } from "../plugs/machines.ts";
import { pickOf } from "../plugs/tasks.ts";
import { settingsPath } from "../settings_path.ts";

/** A scan reads at most a few hundred directories; an older node never answers the call at all. */
export const SCAN_TIMEOUT_MS = 10_000;
/** gh lists the user's repos and each org's, one call per owner. */
export const GH_TIMEOUT_MS = 120_000;
/** A large repository over a slow link. */
export const CLONE_TIMEOUT_MS = 60 * 60_000;
/** The executor's wait for a plain read or a project call. */
export const READ_TIMEOUT_MS = 30_000;

/**
 * Who adds, and where: what every function here works with. `tx`: a job's own transaction, which every read and write
 * of the call and every call to the link run in, so no second connection is taken under it.
 */
export type Ctx = { readonly service: Service; readonly team: string; readonly seams: Seams; readonly clock: Clock; readonly tx?: Tx };

/** A short transaction of the team's own, or the job's it runs in. */
export const inTx = <T>(c: Ctx, work: (tx: Tx) => Promise<T>): Promise<T> => (c.tx ? work(c.tx) : c.service.db.transaction(c.team, work));

/** The same, for work that goes on after its job's transaction is over (a clone, and what it tells at its end). */
export const detached = (c: Ctx): Ctx => ({ service: c.service, team: c.team, seams: c.seams, clock: c.clock });

export const unknownMachine = (machineId: MachineId) =>
  new ToolError(
    "not_found",
    `No machine ${machineId}.`,
    "Call fleetd_status to list machines.",
    undefined,
    `This workspace has no machine by that id: ${settingsPath()} › Machines lists the ones it has, or ask an admin.`,
  );

/** A failed node call as a tool's refusal (executor/tools.ts `fromExecutor`). */
export function fromMachine(error: unknown): ToolError {
  if (!(error instanceof MachineError)) throw error;
  if (error.kind === "not_connected") return offline(error.machineId);
  return new ToolError("failed", error.message, error.fix ?? "Retry; if it keeps failing, check the machine with fleetd_status.");
}

/** Whether the machine's link is up, and whether it has `cap`. */
/** `m`'s link now; `known`: it linked once (its row is there), so a link that is down is one that dropped. */
export async function linkOf(c: Ctx, m: MachineId): Promise<{ linked: boolean; known: boolean; can(cap: string): boolean }> {
  const l = await inTx(c, (tx) => c.seams.machines.link(tx, m));
  return { linked: l?.linked === true, known: l !== undefined, can: (cap) => l?.linked === true && l.capabilities.includes(cap) };
}

/** Whether `m`'s node can take the repo calls now. An older node drops its link on a call it can't decode, so it is never sent one. */
export async function repoNode(c: Ctx, m: MachineId, wait = false): Promise<ProjectProblem | undefined> {
  // An action (making or adding a bot) waits for fleetd's computers to reconnect; a listing says so at once.
  const l = wait ? await linkSoon(c, m) : await linkOf(c, m);
  // fleetd's computers' link down is them reconnecting (the service updating), never "start the node": nobody runs one there.
  if (!l.linked && m === RUNNER_ID) return offlineProblem(m);
  return repoGate(m, l.linked, l.can(CAP_REPOS));
}

export async function requireRepoNode(c: Ctx, m: MachineId): Promise<void> {
  const p = await repoNode(c, m, true);
  if (p) throw problemError(p);
}

/** `m`'s link is down: for fleetd's own computers (the machine `hosted`), where nobody runs a node, that is the
 * service moving or updating it, back in a moment. */
export const offlineProblem = (m: MachineId): ProjectProblem =>
  m === RUNNER_ID
    ? problem("machine_offline", "fleetd's computers are reconnecting", "Try again in a minute")
    : problem("machine_offline", `${m} is offline`, `Start the node on ${m} (fleetd node run) or check its network, then retry`);

/** How long a call on fleetd's computers waits for their link to come back (an update of the service moves it to
 * another instance) before it says they are reconnecting. Never inside a transaction. */
export const RECONNECT_WAIT_MS = 20_000;
const RECONNECT_LOOK_MS = 1_000;

/** `m`'s link, waited for up to RECONNECT_WAIT_MS when it is fleetd's computers' and dropped (it linked once); one that
 * never linked (a team not on them yet) is said at once. */
export async function linkSoon(c: Ctx, m: MachineId, look: (ms: number) => Promise<unknown> = Bun.sleep): ReturnType<typeof linkOf> {
  let l = await linkOf(c, m);
  for (let waited = 0; !l.linked && l.known && m === RUNNER_ID && !c.tx && waited < RECONNECT_WAIT_MS; waited += RECONNECT_LOOK_MS) {
    await look(RECONNECT_LOOK_MS);
    l = await linkOf(c, m);
  }
  return l;
}

export function nodeProblem(m: MachineId, e: unknown): ProjectProblem {
  if (e instanceof MachineError && e.kind === "not_connected") return offlineProblem(m);
  if (m === RUNNER_ID) return problem("other", `fleetd's computers didn't answer: ${e instanceof Error ? e.message : String(e)}`, "Try again in a minute");
  // An older node can't decode the call and never answers it.
  if (e instanceof MachineError && e.kind === "node_failed" && e.nodeMessage?.startsWith("no answer within")) {
    return problem("node_too_old", `${m}'s node did not answer: it may predate adding bots`, `Run fleetd update on ${m}`);
  }
  return problem("other", e instanceof Error ? e.message : String(e), `fleetd doctor shows what is wrong on ${m}`);
}

export const nodeError =
  (m: MachineId) =>
  (e: unknown): never => {
    throw problemError(nodeProblem(m, e));
  };

// ---- The node calls.

function nonEmpty(m: MachineId, op: NodeOperation, what: string, value: string): string {
  if (value === "") throw MachineError.failed(m, op, `the ${what} is empty`);
  return value;
}

export const nodeCall = (c: Ctx, m: MachineId, op: NodeOperation, sent: SessionCall, waitMs: number) => call(c.seams, c.service, c.team, m, op, sent, waitMs, c.tx);

export type RepoScan = { cloneRoot: string; projectsRoot?: string; repos: ScannedRepo[] };

export async function repoScan(c: Ctx, m: MachineId): Promise<RepoScan> {
  const out = await nodeCall(c, m, "read", { op: "repo_scan" }, SCAN_TIMEOUT_MS);
  if (out.kind !== "repos") throw MachineError.failed(m, "read", "the node sent no repo list");
  return { cloneRoot: out.cloneRoot, ...(out.projectsRoot !== undefined ? { projectsRoot: out.projectsRoot } : {}), repos: out.repos };
}

/** Makes a new project's folder at `path` (absolute, or `~/x`): its absolute path. Only to a node listing CAP_FOLDER_MAKE. */
export async function folderMake(c: Ctx, m: MachineId, path: string, gitInit: boolean, dryRun: boolean): Promise<string> {
  const out = await nodeCall(c, m, "project", { op: "folder_make", path: nonEmpty(m, "project", "path", path), gitInit, dryRun }, SCAN_TIMEOUT_MS);
  if (out.kind !== "folder") throw MachineError.failed(m, "project", "the node did not say where the folder is");
  return out.path;
}

export async function repoInspect(c: Ctx, m: MachineId, path: string): Promise<RepoFacts> {
  const out = await nodeCall(c, m, "read", { op: "repo_inspect", path: nonEmpty(m, "read", "path", path) }, SCAN_TIMEOUT_MS);
  if (out.kind !== "repo_facts") throw MachineError.failed(m, "read", "the node sent no repo facts");
  const { kind: _kind, ...facts } = out;
  return facts;
}

export async function ghRepoListOn(c: Ctx, m: MachineId): Promise<GhRepos> {
  const out = await nodeCall(c, m, "read", { op: "gh_repo_list" }, GH_TIMEOUT_MS);
  if (out.kind !== "gh_repos") throw MachineError.failed(m, "read", "the node sent no gh repo list");
  const { kind: _kind, ...repos } = out;
  return repos;
}

/** The repo a clone address names on GitCafe or Origin, when it is that host's own over HTTPS: the only addresses fleetd's node offers its token to. */
function otherHostRepo(url: string): string | undefined {
  const repo = url === url.trim() ? parseRepo(url) : undefined;
  return repo !== undefined && !onGithub(repo) && url.startsWith(`https://${hostOf(repo).key}/`) ? repo : undefined;
}

/**
 * The workspace's own token for git on machine `m` to clone `repo` with, sealed to it; undefined while nothing gives
 * one. A node that can't keep it to its host is refused before one is made (the hub's `NodeTooOld`).
 */
async function hostCloneToken(service: Service, team: string, m: MachineId, repo: string): Promise<string | undefined> {
  const { gitToken } = access(service).hosts;
  // A host the team hasn't connected gives no token whatever the node is: git there goes on as it does without one.
  if (!gitToken || !(await connected(service, team, repo))) return undefined;
  const link = await service.db.transaction(team, (tx) => machineLink(tx, m));
  if (!link?.linked) throw MachineError.notConnected(m);
  if (!link.capabilities.includes(CAP_GIT_HOSTS)) {
    const fix = `Update fleetd on ${m} and retry`;
    throw MachineError.failed(m, "project", `fleetd on ${m} is too old to work on ${hostOf(repo).name} repos. ${fix}.`, fix);
  }
  return await gitToken(service, team, repo, m);
}

export async function cloneCall(service: Service, team: string, m: MachineId, addId: string, url: string, dest: string, github = GITHUB_APP): Promise<Extract<SessionCall, { op: "repo_clone" }>> {
  // Only an exact HTTPS remote gets a token. As before, host and .git are case-insensitive.
  const prefix = `https://${HOSTS.github.key}/`;
  const repo = url.toLowerCase().startsWith(prefix) && url === url.trim()
    ? githubRemoteRepo(prefix + url.slice(prefix.length).replace(/\.git\/?$/i, ".git"))
    : undefined;
  const elsewhere = otherHostRepo(url);
  let token: string | undefined;
  if (m !== RUNNER_ID && elsewhere) {
    try {
      token = await hostCloneToken(service, team, m, elsewhere);
    } catch (error) {
      if (error instanceof MachineError) throw error;
      const { name } = hostOf(elsewhere);
      const fix = `Retry the clone. If it still fails, check the workspace's connection to ${name}`;
      throw MachineError.failed(m, "project", `Couldn't prepare the ${name} token for ${elsewhere} on ${m}. ${fix}.`, fix);
    }
  }
  if (m !== RUNNER_ID && repo) {
    try {
      token = await github.cloneToken?.(service, team, m, repo);
    } catch (error) {
      if (error instanceof MachineError) throw error;
      const fix = `Retry the clone. If it still fails, relink ${m}`;
      throw MachineError.failed(m, "project", `Couldn't prepare the GitHub App token for ${repo} on ${m}. ${fix}.`, fix);
    }
  }
  return {
    op: "repo_clone",
    addId: nonEmpty(m, "project", "add id", addId),
    url: nonEmpty(m, "project", "url", url),
    dest: nonEmpty(m, "project", "destination", dest),
    ...(token !== undefined ? { token } : {}),
  };
}

/** Clones on the node; its `clone_progress` frames reach the area's handler on whichever instance holds the link. */
export async function repoClone(c: Ctx, m: MachineId, addId: string, url: string, dest: string): Promise<RepoFacts> {
  const sent = await cloneCall(c.service, c.team, m, addId, url, dest, c.seams.github);
  const out = await nodeCall(c, m, "project", sent, CLONE_TIMEOUT_MS);
  if (out.kind !== "repo_facts") throw MachineError.failed(m, "project", "the node sent no repo facts");
  const { kind: _kind, ...facts } = out;
  return facts;
}

export async function projectUpsert(c: Ctx, m: MachineId, projectId: string, title: string, workspaceRoot: string): Promise<void> {
  await nodeCall(c, m, "project", { op: "project_upsert", projectId, title: nonEmpty(m, "project", "title", title), workspaceRoot: nonEmpty(m, "project", "path", workspaceRoot) }, READ_TIMEOUT_MS);
}

// ---- The machine a project goes to.

async function workers(c: Ctx): Promise<Worker[]> {
  return await inTx(c, async (tx) => {
    const running = await c.seams.machines.running(tx);
    const noAgents = new Set(
      (await tx<{ machine_id: string }[]>`select machine_id from machine_roles where agents = 0`).map((r) => r.machine_id),
    );
    const out: Worker[] = [];
    for (const m of await c.seams.machines.list(tx)) {
      if (m.agentsMac === true || (m.machineId !== RUNNER_ID && noAgents.has(m.machineId))) continue;
      const l = await c.seams.machines.link(tx, m.machineId);
      out.push({
        machineId: m.machineId,
        connected: l?.linked === true && m.status !== "offline",
        capable: l?.linked === true && l.capabilities.includes(CAP_REPOS),
        ready: l?.ready === true,
        running: running.get(m.machineId) ?? 0,
        ...(l?.load ? { load: l.load.load1 / Math.max(l.load.cpus, 1) } : {}),
      });
    }
    return out;
  });
}

/**
 * Deterministic machine choice for a new bot: the workspace's own eligible machines
 * that take agents first (sorted by `machineId` ascending), then fleetd's computers when the workspace has them,
 * respecting `What runs where` (`pickOf`: `hosted_only`, `own_only`, `own_first`) and `cantRunAgents`. `among`: only
 * these machines, where the choice is shown to a caller (`discover`) rather than used.
 */
export const bestWorker = async (c: Ctx, among: (m: MachineId) => boolean = () => true): Promise<MachineId | undefined> => {
  const all = (await workers(c)).filter((w) => among(w.machineId));
  const after = await inTx(c, async (tx) => ((await providedOn(tx)) ? { pick: await pickOf(tx), cant: await cantRunAgents(tx) } : undefined));
  if (after?.pick === "hosted_only") return best(all.filter((w) => w.machineId === RUNNER_ID));
  const able = after ? all.filter((w) => !after.cant.has(w.machineId)) : all;
  const eligible = (w: Worker) => w.connected && w.capable;
  const own = able.filter((w) => w.machineId !== RUNNER_ID && eligible(w)).sort((a, b) => (a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0));
  // Prefer ready own machines first in deterministic order, else any connected capable own machine.
  const readyOwn = own.find((w) => w.ready) ?? own[0];
  if (readyOwn) return readyOwn.machineId;
  if (after?.pick === "own_only") return undefined;
  return best(able.filter((w) => w.machineId === RUNNER_ID));
};

export async function targetMachine(c: Ctx, given: MachineId | undefined): Promise<MachineId> {
  const m = given ?? (await bestWorker(c));
  if (m === undefined && (await inTx(c, providedOn))) {
    const { pick, cant } = await inTx(c, async (tx) => ({ pick: await pickOf(tx), cant: await cantRunAgents(tx) }));
    const [unable, why] = [...cant][0] ?? [];
    throw problemError(
      pick === "hosted_only"
        ? problem("no_worker", "fleetd's computers aren't ready to take the bot yet", "Try again in a minute")
        : unable !== undefined
          ? problem("no_worker", `${unable} can't run agents now (${why}), and the workspace's agents run on its own machines only`, `Pick Your machines first or fleetd's computers for Linux machine in ${settingsPath("Machines")}, or try again once it can`)
          : problem("no_worker", "none of the workspace's computers is online to run the bot", `Start one, or pick fleetd's computers for Linux machine in ${settingsPath("Machines")}`),
    );
  }
  if (m === undefined) {
    throw problemError(
      problem(
        "no_worker",
        "nothing is connected to run the bot: no computer is online and fleetd's computers aren't on for the workspace",
        `Connect a computer in ${settingsPath()} › Machines`,
      ),
    );
  }
  const machine = (await inTx(c, (tx) => c.seams.machines.list(tx))).find((x) => x.machineId === m);
  if (!machine) throw unknownMachine(m);
  if (machine.agentsMac === true) {
    throw new ToolError(
      "invalid",
      `${m} is the agents' Mac: a tool for every bot's agents, where no bot lives`,
      "Add the bot on another machine; its agents use the Mac with `mac run` and `mac sim`",
    );
  }
  await requireRepoNode(c, m);
  return m;
}

/** A repo as a person types or pastes it, or as a checkout's remote names it: GitHub's forms, or a GitCafe or Origin address. */
function hostedRepo(text: string): GitHubRepo | undefined {
  const github = githubRepo(text);
  if (github !== undefined) return github;
  const repo = parseRepo(withoutHttpUsername(text.trim()));
  return repo !== undefined && !onGithub(repo) ? repo : undefined;
}

export function repoOf(text: string): GitHubRepo {
  const repo = hostedRepo(text);
  if (repo === undefined) {
    throw new ToolError("invalid", `${text} is not a GitHub repository`, `Give ${cloneUrl("owner/repo")}, git@${HOSTS.github.key}:owner/repo.git or owner/repo`);
  }
  return repo;
}

export const remoteRepo = (facts: Pick<RepoFacts, "remote">) => (facts.remote !== undefined ? hostedRepo(facts.remote) : undefined);

// ---- The host's view, and a checkout's.

/**
 * A repo added by URL to a bot on fleetd's computers: refused before its clone begins when they can't fetch it (the
 * App doesn't reach it, though a public repo reads without a token), in the words its clone would end with. Elsewhere a
 * machine's own git clones it.
 */
export async function boxCanFetch(c: Ctx, m: MachineId, repo: GitHubRepo): Promise<void> {
  if (m !== RUNNER_ID) return;
  const why = await computerCantFetch(c.service, c.team, repo);
  if (why) throw problemError(problem(why.code === "git" ? "gh_no_access" : "other", why.message, why.fix));
}

/** How fleetd's client for either host refuses to look at a repo that mirrors one on GitHub, after the host's name or alone. */
export const ON_GITHUB = "This repo lives on GitHub. Add it from there.";

/**
 * What a lead does about `repo`, refused with `fix` as fleetd's GitHub App doesn't reach it, or as a machine's own git
 * was refused it (`code`): its chat gets the Connect GitHub button (the hub's `unreadFix`). Any other fix stays, and so
 * does one for a repo the App has, whose name or access is what is wrong.
 */
export async function unreadFix(c: Ctx, repo: GitHubRepo, fix: string | undefined, code?: ProjectProblem["code"]): Promise<string | undefined> {
  if (!onGithub(repo) || (code !== "gh_no_access" && fix?.includes(settingsPath("Connections")) !== true)) return fix;
  return (await inTx(c, (tx) => reaches(tx, repo))) ? `Check the name with the person first${fix === undefined ? "" : `. ${fix}`}` : githubAskFix(repo);
}

/** GitHub's view of `repo`. Throws only when GitHub answers that the App can't see the repository. */
async function readGithub(c: Ctx, repo: GitHubRepo, local: RepoFacts | undefined): Promise<ProjectInspect> {
  const seen = await c.seams.github.inspectRepo(c.service, c.team, repo, local);
  if (!("kind" in seen)) return seen;
  if (seen.unreached) {
    throw problemError(
      problem(
        "gh_no_access",
        `fleetd's GitHub App doesn't reach ${repo}, or there's no such repository`,
        `An owner or admin installs fleetd's GitHub App on the account that owns ${repo}, with ${repo} among its repositories, in ${settingsPath("Connections")}, then adds it again. Or check the name`,
      ),
    );
  }
  if (seen.gh) {
    throw problemError(
      problem(
        "gh_no_access",
        `gh on the workspace's machine can't see ${repo}: it is private to another account, renamed, or misspelled`,
        `Check the name; or run \`gh auth login\` on the workspace's machine with an account that can read ${repo}`,
      ),
    );
  }
  throw problemError(
    problem(
      "gh_no_access",
      `GitHub can't show ${repo} to this workspace: it is private to an account fleetd's GitHub App isn't installed on, renamed, or misspelled`,
      `Check the name; or an owner or admin installs fleetd's GitHub App on the account that owns ${repo}, in ${settingsPath("Connections")}`,
    ),
  );
}

/**
 * The view of `repo` its own host gives: GitHub's as `readGithub`, another's through the team's connection there. Throws
 * when the team hasn't connected that host, it doesn't show the repo, or the repo only mirrors one on GitHub. A look
 * that failed throws too: the client doesn't tell which read did, so the repo may be such a mirror.
 */
export async function readRepo(c: Ctx, repo: GitHubRepo, local: RepoFacts | undefined): Promise<ProjectInspect> {
  if (onGithub(repo)) return readGithub(c, repo, local);
  const { name } = hostOf(repo);
  const client = await hostClient(c.service, c.team, repo);
  let seen;
  try {
    seen = await client.inspectRepo(repo, local);
  } catch (error) {
    if (error instanceof Error && error.message.endsWith(ON_GITHUB)) throw problemError(problem("other", ON_GITHUB, "Give the repo's address on GitHub instead"));
    const why = `${name} didn't say enough about ${repo} to add it: ${error instanceof Error ? error.message : String(error)}`;
    throw problemError(problem("other", jsPrefix(why, 300), `Try again in a few minutes. If it goes on, check that fleetd's app on ${name} may read the repo`));
  }
  if ("kind" in seen) {
    throw problemError(problem("gh_no_access", `${name} doesn't show ${repo} to fleetd, or there's no such repository`, `Check the name, and that fleetd's app on ${name} may read it`));
  }
  return { ...seen, leadNeeds: jsPrefix(leadNeeds(seen, true, []), 300) };
}

/** A checkout's inspect: its host's view when its remote is on one the team can read, else what the checkout itself shows; a plain folder's says so. */
export async function inspectCheckout(c: Ctx, facts: RepoFacts): Promise<ProjectInspect> {
  if (!facts.isGit) return folder();
  const repo = remoteRepo(facts);
  if (repo !== undefined && (await connected(c.service, c.team, repo))) return readRepo(c, repo, facts);
  const own = build(undefined, noAnswers(), facts, [], true);
  if (repo === undefined) return own;
  const { name } = hostOf(repo);
  return { ...own, leadNeeds: `fleetd isn't connected to ${name}: the lead can work here, but the merge train can't open or merge PRs on ${repo}` };
}

/** The directory at `path` on `m` (a git checkout, or a plain folder), or why it can't be a project. */
export async function checkout(c: Ctx, m: MachineId, path: string): Promise<RepoFacts> {
  await requireRepoNode(c, m);
  const facts = await repoInspect(c, m, path).catch(nodeError(m));
  if (!facts.exists) {
    throw problemError(problem("path_missing", `${path} does not exist on ${m}`, `Check the path on ${m}, or clone the repo there by giving its GitHub URL instead`));
  }
  return facts;
}

export async function cloneTarget(c: Ctx, m: MachineId, repo: GitHubRepo, dest: string | undefined): Promise<CloneTarget> {
  await requireRepoNode(c, m);
  let path: string;
  if (dest !== undefined) path = folderPath(dest);
  else {
    const root = (await repoScan(c, m).catch(nodeError(m))).cloneRoot;
    const name = nameOf(repo);
    path = `${root.replace(/\/+$/, "")}/${name}`;
  }
  const facts = await repoInspect(c, m, path).catch(nodeError(m));
  const [projectId, shown] = await inTx(c, async (tx) => {
    const id = await forEveryBot(tx, "a folder is taken whosever bot has it", () => addedAt(tx, m, path));
    return [id, id === undefined || (await sees(tx, { machineId: m, projectId: id }))];
  });
  // The folder of a bot the asker doesn't see is taken, by nothing to add as it is, and no more is said of it.
  if (!shown) return { machineId: m, path, exists: true, sameRemote: false };
  return { machineId: m, path, exists: facts.exists, sameRemote: facts.isGit && remoteRepo(facts) === repo, ...(projectId !== undefined ? { projectId } : {}) };
}

// ---- project_discover.

export async function discover(c: Ctx, caller: Caller, input: ProjectDiscoverInput): Promise<ProjectDiscoverOutput> {
  const machines = (await inTx(c, (tx) => c.seams.machines.list(tx)))
    .map((m) => m.machineId)
    .filter((m) => input.machineId === undefined || input.machineId === m)
    .filter((m) => allows(caller, "read", m));
  const hosts = await connectedHosts(c.service, c.team);
  const listable = (repo: string) => onGithub(repo) || hosts.some((h) => h.id === hostOf(repo).id);
  const scans = await Promise.all(
    machines.map(async (m): Promise<MachineRepos> => {
      const gate = await repoNode(c, m);
      if (gate) return { machineId: m, online: (await linkOf(c, m)).linked, repos: [], problem: gate };
      try {
        const scan = await repoScan(c, m);
        const repos = await inTx(c, async (tx) => {
          const out: MachineRepos["repos"] = [];
          for (const r of scan.repos) {
            const projectId = await addedAt(tx, m, r.path);
            const repo = remoteRepo(r);
            out.push({
              path: r.path,
              name: r.path.split("/").pop() ?? r.path,
              ...(r.remote !== undefined ? { remote: shortRemote(r.remote) } : {}),
              ...(repo !== undefined && listable(repo) ? { repo } : {}),
              ...(projectId !== undefined ? { projectId } : {}),
            });
          }
          return out;
        });
        return { machineId: m, online: true, cloneRoot: scan.cloneRoot, ...(scan.projectsRoot !== undefined ? { projectsRoot: scan.projectsRoot } : {}), repos };
      } catch (e) {
        return { machineId: m, online: true, repos: [], problem: nodeProblem(m, e) };
      }
    }),
  );
  const bestMachine = await bestWorker(c, (m) => allows(caller, "read", m));
  // `gh` lists on the machine asked for, when the caller reads it: `machines` has it then, and is empty else.
  const github: GitHubRepos = input.github === false ? { owners: [], repos: [] } : await repoLists(c, input.machineId === undefined ? bestMachine : machines[0], scans, hosts);
  return {
    machines: scans,
    github,
    ...(bestMachine !== undefined ? { best: bestMachine } : {}),
    next: "Add one with project_add (path on a machine, or url to clone); project_add with dryRun shows its CI and merge rules first.",
  };
}

/** A list's repos as candidates, each with the checkouts the scans found of it; `mine` picks the host's own. */
function candidates(list: GhRepo[], scans: MachineRepos[], mine: (repo: string) => boolean): GitHubCandidate[] {
  const repos: GitHubCandidate[] = [];
  for (const r of list) {
    const repo = r.nameWithOwner;
    if (!(typeof repo === "string" && mine(repo))) continue;
    const checkouts = scans.flatMap((s) =>
      s.repos.filter((f) => f.repo === repo).map((f) => ({ machineId: s.machineId, path: f.path, ...(f.projectId !== undefined ? { projectId: f.projectId } : {}) })),
    );
    repos.push({
      repo,
      url: r.url,
      private: r.isPrivate ?? false,
      ...(r.description != null ? { description: jsPrefix(r.description, 300) } : {}),
      ...(r.pushedAt != null ? { pushedAt: r.pushedAt } : {}),
      checkouts,
    });
  }
  return repos;
}

/** GitHub's repos, then those of each other host the team has connected; a host that can't list its own is named as the problem. */
async function repoLists(c: Ctx, fallback: MachineId | undefined, scans: MachineRepos[], hosts: Awaited<ReturnType<typeof connectedHosts>>): Promise<GitHubRepos> {
  const [github, ...others] = await Promise.all([
    ghList(c, fallback, scans),
    ...hosts.map(async (h) => ({ ...h, listed: await h.client.repoList() })),
  ]);
  if (others.length === 0) return github;
  const unread = others.flatMap(({ name, listed }) => (listed.problem === undefined ? [] : [problem("other", `Your repos on ${name} can't be listed: ${listed.problem}`, "Paste the repo's URL, or try again")]));
  const found = github.problem ?? unread[0];
  return {
    ...github,
    owners: [...new Set([...github.owners, ...others.flatMap((h) => h.listed.owners)])],
    repos: [...github.repos, ...others.flatMap((h) => candidates(h.listed.repos, scans, (repo) => hostOf(repo).id === h.id))],
    ...(found ? { problem: found } : {}),
  };
}

/** The repos the team's GitHub App sees, else `gh repo list` on `fallback`'s node. */
async function ghList(c: Ctx, fallback: MachineId | undefined, scans: MachineRepos[]): Promise<GitHubRepos> {
  let listed = await c.seams.github.repoList(c.service, c.team);
  let ghOn: string | undefined = "hub";
  if (listed.problem !== undefined && fallback !== undefined && (await repoNode(c, fallback)) === undefined) {
    try {
      const theirs = await ghRepoListOn(c, fallback);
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
          `Your repos can't be listed: ${listed.problem}`,
          `Paste the repo's URL, or an owner or admin installs fleetd's GitHub App in ${settingsPath("Connections")}`,
        )
      : undefined;
  if (p) ghOn = undefined;
  const repos = candidates(listed.repos as GhRepo[], scans, isGitHubRepo);
  return { ...(ghOn !== undefined ? { ghOn } : {}), owners: listed.owners, repos, ...(p ? { problem: p } : {}) };
}

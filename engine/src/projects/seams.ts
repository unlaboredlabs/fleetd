// What projects reach in other areas, each behind a small interface: the machine link (the
// link area's `links(service)` and `machineLink`), the team's GitHub App (the github area), what an erase leaves to
// other areas (files in object storage, the time digests), the team's Claude API key's models and the vault's part
// of a project's variables. `projectsArea(seams)` takes them; `area` runs on the service's own.
//
// On the hub these are its executor (`executors(hub).call`), its gh on the hub machine (`addingGh`), and its files
// under the home. `call` below is the executor's session-call layer over the link's request.
import { isGitHubRepo } from "fleetd/shared/git_host";
import type { EnvVarName, EnvVarSet, MachineId, ProfileModel, ProjectRef } from "fleetd/contracts";
import { NodeCommandError } from "fleetd/hub/link/commands";
import type { GhRepos, SessionCall, SessionOutput, SessionResult } from "fleetd/shared/sessions";
import type { RepoCreateCall } from "fleetd/hub/projects/repo_create_rules";
import { randomUUID } from "node:crypto";
import { acquireLease, type Caller, type Service, type Tx } from "../area.ts";
import { type Deps, getApp, reposToken, teamRepos, testApp, TOKEN_MARGIN_MS } from "../github/app.ts";
import { GithubError } from "../github/client.ts";
import type { Created } from "../github/create.ts";
import { DEPS } from "../github/deps.ts";
import { appGet, type AppReach, GitHubUnread, type InspectGet, type InspectRepo, inspectWith } from "../github/inspect.ts";
import { NoLogin } from "../github/login.ts";
import { forEveryBot } from "../hidden.ts";
import { links, machineLink } from "../link/area.ts";
import { machineBoxKey } from "../link/rows.ts";
import { settingsPath } from "../settings_path.ts";
import { sealTo } from "../vault/team_keys.ts";
import { API_KEY } from "./models.ts";

/** The hub's executor operations, which name a failed call in its words. */
export type NodeOperation = "launch" | "send" | "interrupt" | "stop" | "answer" | "read" | "project";

/** A machine as projects read it: the machines area's row. */
export type MachineRow = { machineId: MachineId; status?: string; agentsMac?: boolean };

/** What the link says of a machine (the link's `machineLink`); undefined: it never linked. */
export type MachineLink = {
  linked: boolean;
  ready: boolean;
  capabilities: readonly string[];
  load?: { load1: number; cpus: number };
};

export type MachineSide = {
  /** Every machine of the team. */
  list(tx: Tx): Promise<MachineRow[]>;
  link(tx: Tx, machineId: MachineId): Promise<MachineLink | undefined>;
  /** How many threads run on each machine now. */
  running(tx: Tx): Promise<Map<MachineId, number>>;
  /**
   * One `session_call` to the machine, wherever its socket is, and its `session_reply`; rejects with the link's
   * NodeCommandError (offline, lost, no_reply). A caller inside a transaction hands it over as `tx`: who holds the link
   * is then read in it, never in a second connection under it.
   */
  request(service: Service, team: string, machineId: MachineId, call: SessionCall, waitSec: number, tx?: Tx): Promise<{ result: SessionResult }>;
};

/** GitHub's view, through the team's GitHub App. */
export type GitHubSide = {
  /** Its view of a repo, `local` its checkout's own facts when there is one; `no_access` when the App can't see it. */
  inspectRepo: InspectRepo;
  /** The repositories the App sees, as `gh repo list` gives them; `problem` when it can't list. */
  repoList(service: Service, team: string): Promise<GhRepos>;
  cloneToken?(service: Service, team: string, machineId: MachineId, repo: string): Promise<string | undefined>;
  /**
   * Makes a repository on GitHub with the team's own connection, a README its first commit (the lead's `repo_create`);
   * throws a refusal that names what is missing and where it is granted. None: GitHub isn't set up.
   */
  create?(service: Service, team: string, input: RepoCreateCall): Promise<Created>;
  /** Whether the service has the computer's own GitHub login to use (src/github/login.ts), with no App of the team's: it asks GitHub for labelled issues itself. */
  ownLogin?(): boolean;
};

/** What an erase deleted the rows of: screen recordings, attachment files no other row holds, skill bundles. */
export type Erased = {
  recordings: string[];
  blobs: string[];
  /** Its skills' bundles (`skills/<sha>`) no other skill holds. */
  skillBundles: string[];
  /** The lead sessions the workspace kept a copy of (src/leads/copies.ts `copyPath`). */
  leadCopies?: string[];
  /** The bots and added repos whose folder's copies are kept in object storage (`hosted/b/<projectId>`). */
  folderCopies?: string[];
};

/**
 * What an erase leaves to other areas, after its rows are gone, in its transaction: the recordings', attachments' and
 * skill bundles' files in object storage (./erased.ts).
 */
export type Erasing = { erased(tx: Tx, r: ProjectRef, what: Erased): Promise<void> };

/** The models the team's Claude API key lists (the Claude accounts' part): undefined while it has none or lists none. */
export type ClaudeSide = { models(service: Service, team: string): Promise<[ProfileModel[], "api" | "builtin"] | undefined> };

/**
 * The vault's part of a project's variables (src/vault/env.ts, the hub's vault/aliases.ts): what it takes stays out of
 * `forNode`, and what doesn't goes to the node, the hub's locked-vault path for it.
 */
export type VaultSide = {
  envIntoVault(
    service: Service,
    team: string,
    caller: Caller,
    r: ProjectRef,
    set: EnvVarSet[],
    remove: EnvVarName[],
  ): Promise<{ forNode: { set: EnvVarSet[]; remove: EnvVarName[] }; missed: string[] }>;
  /** The node's variables move into the vault, in the background. */
  adoptSoon(service: Service, team: string, machineId: MachineId): void;
};

export type Seams = { machines: MachineSide; github: GitHubSide; erasing: Erasing; claude: ClaudeSide; vault: VaultSide };

/** The hub's ExecutorError, in its words: why a machine call gave no answer. */
export class MachineError extends Error {
  constructor(
    readonly kind: "not_connected" | "node_failed",
    readonly machineId: MachineId,
    message: string,
    readonly nodeMessage?: string,
    readonly fix?: string,
  ) {
    super(message);
    this.name = "MachineError";
  }

  static notConnected(machineId: MachineId): MachineError {
    return new MachineError("not_connected", machineId, `machine ${machineId} has no live node link`);
  }

  static failed(machineId: MachineId, operation: NodeOperation, message: string, fix?: string): MachineError {
    return new MachineError("node_failed", machineId, `the node on ${machineId} refused or failed the ${operation} request: ${message}`, message, fix);
  }
}

/** The executor's `call`: the call's output, or a MachineError. */
export async function call(seams: Seams, service: Service, team: string, m: MachineId, operation: NodeOperation, sent: SessionCall, waitMs: number, tx?: Tx): Promise<SessionOutput> {
  let reply: { result: SessionResult };
  try {
    reply = await seams.machines.request(service, team, m, sent, Math.ceil(waitMs / 1000), tx);
  } catch (error) {
    if (error instanceof NodeCommandError && error.reason === "offline") throw MachineError.notConnected(m);
    if (error instanceof NodeCommandError && error.reason === "no_reply") throw MachineError.failed(m, operation, `no answer within ${Math.floor(waitMs / 1000)} s`);
    throw MachineError.failed(m, operation, error instanceof Error ? error.message : String(error));
  }
  if ("ok" in reply.result) return reply.result.ok;
  throw MachineError.failed(m, operation, reply.result.err.message, reply.result.err.fix);
}

/** The team's machines' rows, as the hub's `store.machinesList` reads them. */
async function machineRows(tx: Tx): Promise<MachineRow[]> {
  return (await tx<{ machine_id: string; data: { status?: string; agentsMac?: boolean } }[]>`select machine_id, data from machines order by machine_id`).map((row) => ({
    machineId: row.machine_id,
    ...(row.data.status !== undefined ? { status: row.data.status } : {}),
    ...(row.data.agentsMac === true ? { agentsMac: true } : {}),
  }));
}

/**
 * The link area's: a machine's link as its row says, and a call that goes to whichever instance holds its socket.
 * What runs on a machine now is the tasks' rows: the tasks running, by their project's machine.
 */
export const LINKED: MachineSide = {
  list: machineRows,
  link: async (tx, m) => {
    const l = await machineLink(tx, m);
    if (!l) return undefined;
    return { linked: l.linked, ready: l.ready, capabilities: l.capabilities, ...(l.load ? { load: { load1: l.load.load1, cpus: l.load.cpus } } : {}) };
  },
  running: async (tx) => {
    const rows = await forEveryBot(tx, "a computer is as busy as all its bots make it", () => tx<{ machine_id: string; n: string }[]>`select machine_id, count(*) as n from tasks where state = 'running' group by machine_id`.execute());
    return new Map(rows.map((row) => [row.machine_id, Number(row.n)]));
  },
  request: async (service, team, m, sent, waitSec, tx) => {
    const reply = await links(service).request(team, m, { t: "session_call", id: "", call: sent }, { waitSec, ...(tx ? { tx } : {}) });
    return { result: (reply as unknown as { result: SessionResult }).result };
  },
};

/** How often a miss may read the App's installations again, per team. */
export const REREAD_SECONDS = 60;

/** The App's list and the login's, most recently pushed first, as the hub has them: the login's problem matters only while the App lists nothing. */
function bothLists(app: GhRepos, login: GhRepos): GhRepos {
  const seen = new Set(app.repos.map((r) => r.nameWithOwner.toLowerCase()));
  const repos = [...app.repos, ...login.repos.filter((r) => !seen.has(r.nameWithOwner.toLowerCase()))].sort((a, b) => (b.pushedAt ?? "").localeCompare(a.pushedAt ?? ""));
  const owners = [...new Set([...app.owners, ...login.owners])];
  return { owners, repos, ...(app.repos.length === 0 && login.problem !== undefined ? { problem: login.problem } : {}) };
}

/** The team's own GitHub App (the github area): a repo as it shows one (`get`, one read of it), and a list of what its installations reach. */
export function githubApp(deps: Deps, reach: AppReach = appReach(deps)): GitHubSide & { get: InspectGet } {
  const get = appGet(deps, reach);
  // What the team's installations reach, as the onboarding's picker lists them.
  const appList = async (service: Service, team: string): Promise<GhRepos> => {
    let found: Awaited<ReturnType<AppReach["repos"]>>;
    try {
      found = await reach.repos(service, team);
    } catch (error) {
      if (error instanceof GithubError) return { owners: [], repos: [], problem: "GitHub didn't answer just now" };
      throw error;
    }
    if (!found) return { owners: [], repos: [], problem: "fleetd's GitHub App isn't installed for this workspace yet" };
    return {
      owners: [...new Set(found.repos.map((r) => r.owner))],
      repos: found.repos.map((r) => ({ nameWithOwner: r.fullName, url: `${deps.endpoints.web}/${r.fullName}`, isPrivate: r.private, ...(r.pushedAt ? { pushedAt: r.pushedAt } : {}) })),
    };
  };
  return {
    cloneToken: async (service, team, machineId, repo) => {
      if (!deps.app || !isGitHubRepo(repo)) return undefined;
      // A clone only reads.
      const got = await reposToken(deps, service, team, [repo], 10 * 60_000, "read");
      if (!got || "refused" in got) {
        if (got?.unreached) return undefined;
        const fix = `Check the GitHub App's access to ${repo} in ${settingsPath("Connections")} and retry`;
        throw MachineError.failed(machineId, "project", `${got ? "GitHub refused" : "fleetd couldn't get"} a GitHub App token for ${repo}. ${fix}.`, fix);
      }
      const key = await service.db.transaction(team, (tx) => machineBoxKey(tx, machineId));
      const box = Buffer.from(key ?? "", "base64");
      if (box.length !== 32) {
        const fix = `Update fleetd on ${machineId}, relink it and retry`;
        throw MachineError.failed(machineId, "project", `${machineId} has no valid key to receive the GitHub App token. ${fix}.`, fix);
      }
      return Buffer.from(sealTo(box, Buffer.from(got.token))).toString("base64");
    },
    get,
    inspectRepo: inspectWith(get),
    repoList: async (service, team) => {
      const { login } = deps;
      if (!login) return appList(service, team);
      const [app, own] = await Promise.all([
        appList(service, team),
        login.repoList(service, team).catch((error: unknown): GhRepos => {
          if (error instanceof GithubError) return { owners: [], repos: [], problem: error.message };
          throw error;
        }),
      ]);
      return bothLists(app, own);
    },
    ownLogin: () => deps.login !== undefined,
    create: async (service, team, input) => {
      const { login } = deps;
      // Without a login, an App that is there may still make it; with neither, the login's refusal says what to do.
      if (login && (!(await reach.hasApp(service, team)) || !(await login.missing()))) return login.create(service, team, input);
      return (await import("../github/create.ts")).createRepo(deps, service, team, input);
    },
  };
}

/** The github area's own: its App row, and an installation token for the repository. */
export const appReach = (deps: Deps): AppReach => ({
  hasApp: async (service, team) => (await service.db.transaction(team, (tx) => getApp(tx, deps))) !== undefined,
  forRepo: async (service, team, repo) => {
    try {
      return await (await import("../github/index.ts")).forRepo(service, team, repo, TOKEN_MARGIN_MS, deps);
    } catch (error) {
      throw error instanceof GithubError && !(error instanceof NoLogin) ? new GitHubUnread(error.message) : error;
    }
  },
  reread: async (service, team) => {
    // Once a minute at most per team, whichever instance asks: a lease no one renews runs out by itself.
    const due = await service.db.transaction(team, (tx) => acquireLease(tx, "projects:github-reread", randomUUID(), REREAD_SECONDS));
    if (due) await testApp(deps, service, team);
  },
  repos: (service, team) => teamRepos(deps, service, team),
});

/**
 * On the github area's own deps (src/github/deps.ts, which imports nothing that leads back here). `forRepo` is
 * imported when a read is made: the github area reads the projects' rows, and machines' removal these seams, so a
 * static import of github/index.ts loads one in the middle of the other.
 */
export const GITHUB_APP: GitHubSide = githubApp(DEPS);

/** No team has a GitHub App: GitHub is not read (a test's). */
export const NO_GITHUB: GitHubSide = {
  inspectRepo: inspectWith(async () => undefined),
  repoList: async () => ({ owners: [], repos: [], problem: "the workspace has no GitHub App" }),
};

/** The job an erase leaves its leftovers to (./erased.ts). */
export const ERASE_OBJECTS_JOB = "projects.erase_objects";

/** An erase that leaves nothing to other areas (a test's). */
export const NOTHING_ELSE: Erasing = { erased: async () => {} };

/**
 * The erase's leftovers (./erased.ts), imported when an erase is made: that file reaches the store and the browser,
 * which load this one, so it isn't loaded while this file loads.
 */
const ERASING: Erasing = { erased: async (tx, r, what) => (await import("./erased.ts")).ERASED.erased(tx, r, what) };

/** A vault that takes none of a project's variables: every change goes to the node, as with the hub's vault locked (a test's). */
export const NODE_KEEPS_THEM: VaultSide = {
  envIntoVault: async (_service, _team, _caller, _r, set, remove) => ({ forNode: { set, remove }, missed: [] }),
  adoptSoon: () => {},
};

/**
 * The team's own API key's models (./models.ts), read when asked: that file reaches the link and the tasks area,
 * which load this one, so its binding isn't read while this file loads.
 */
const CLAUDE: ClaudeSide = { models: (service, team) => API_KEY.models(service, team) };

/**
 * The vault's part of a project's variables (src/vault/env.ts), imported when a change is made: the vault reads the
 * projects' rows, so a static import here loads one in the middle of the other.
 */
const VAULT: VaultSide = {
  envIntoVault: async (...args) => (await import("../vault/env.ts")).envIntoVault(...args),
  adoptSoon: () => {},
};

export const STAND_INS: Seams = { machines: LINKED, github: GITHUB_APP, erasing: ERASING, claude: CLAUDE, vault: VAULT };

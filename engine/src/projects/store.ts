// The rows of a project (the hub's store/hub_store.ts projects part, repos/store.ts, project_lead/store.ts,
// projects/icon.ts's `of`): the cache of what its node reports (`projects`), its repos (`repos`), what the hub keeps
// beyond that (`project_settings`, `project_icons`, `project_avatars`), and the repo and base its work lands on
// (`work_projects`). Each function runs inside the caller's team transaction: the hub's synchronous reads between
// two writes are statements of one transaction here.
//
// Other areas read projects through these: the executor's machine events call
// `projectsUpsert` and `projectForget`, `project_get` reads `projectGet` and `projectsList`.
import { COLORS, derived, FACES } from "fleetd/hub/projects/derived_icon";
import { nameFor } from "fleetd/hub/repos/names";
import { ToolError } from "fleetd/shared/errors";
import { githubRepoOfKey, repoKeyOf, repoOfKey } from "fleetd/shared/git_host";
import type { Merger, MergeMode, PersonRef, ProjectCreator, ProjectRef, ProjectRepo, ProjectSummary, RepoId, RepoName, RiskRules, Task } from "fleetd/contracts";
import { botLookOf } from "fleetd/contracts";
import type { SQL } from "bun";
import { posix } from "node:path";
import { isoMs } from "fleetd/hub/store/time";
import { DEFAULT_RISK_RULES } from "fleetd/hub/train/merge_rules";
import { together, type Tx } from "../area.ts";
import { deliverPendingInstructions } from "../artifacts/instructions_migration.ts";
import { wakeRefresh } from "../artifacts/refresh_tick.ts";
import { forEveryBot, sees } from "../hidden.ts";
import { machineTables } from "../plugs/machines.ts";

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** An empty machine or project id is the hub's own, not a project's. */
export function aProject(r: ProjectRef): void {
  if (r.machineId === "" || r.projectId === "") {
    throw new Error("an empty machine or bot id is the hub's own, not a bot's: nothing was erased");
  }
}

// ---- Repos (repos/store.ts).

type RepoRow = {
  n: string;
  name: string;
  checkout_machine_id: string;
  checkout_project_id: string;
  repo_key: string | null;
  base: string | null;
  machine_id: string;
  project_id: string;
  path: string | null;
};

function repoOf(row: RepoRow): ProjectRepo {
  const repo: ProjectRepo = { repoId: `R${row.n}`, name: row.name, checkout: { machineId: row.checkout_machine_id, projectId: row.checkout_project_id } };
  if (row.repo_key !== null) repo.repoKey = row.repo_key;
  if (row.base !== null) repo.base = row.base;
  if (row.path !== null) repo.path = row.path;
  return repo;
}

const refOf = (row: { machine_id: string; project_id: string }): ProjectRef => ({ machineId: row.machine_id, projectId: row.project_id });

/** The checkout's directory comes from the node's row of it in `projects`. */
const repoRows = (tx: Tx, where: SQL.Query<unknown>) => tx<RepoRow[]>`
  select r.n, r.name, r.checkout_machine_id, r.checkout_project_id, r.repo_key, r.base, r.machine_id, r.project_id,
    cp.data ->> 'workspaceRoot' as path
  from repos r
  left join projects cp on cp.team_id = r.team_id and cp.machine_id = r.checkout_machine_id and cp.project_id = r.checkout_project_id
  where ${where} order by r.n`;

export const repos = {
  /** For older checkouts only a saved, successful no-repo proposal proves fleetd created the folder.
   * Path imports can live anywhere, including in the machine's projects directory. */
  async rememberOrigin(tx: Tx, r: ProjectRef, repo: ProjectRepo): Promise<void> {
    if (!repo.path || repo.repoKey || !same(repo.checkout, r)) return;
    await tx`update repos set fleetd_created = true
      where n = ${repo.repoId.slice(1)} and fleetd_created is null and repo_key is null
        and exists (select 1 from project_proposals
          where result ->> 'projectId' = ${r.projectId} and result ->> 'path' = ${repo.path}
            and result -> 'created' = 'true'::jsonb and proposal::jsonb -> 3 = 'null'::jsonb)`;
  },

  /** The project's repos, oldest first. */
  async of(tx: Tx, r: ProjectRef): Promise<ProjectRepo[]> {
    return (await repoRows(tx, tx`r.machine_id = ${r.machineId} and r.project_id = ${r.projectId}`)).map(repoOf);
  },

  /** The repo and the project it is in. */
  async get(tx: Tx, repoId: RepoId): Promise<{ project: ProjectRef; repo: ProjectRepo } | undefined> {
    const n = Number.parseInt(repoId.slice(1), 10);
    if (Number.isNaN(n)) return undefined;
    const [row] = await repoRows(tx, tx`r.n = ${n}`);
    return row ? { project: refOf(row), repo: repoOf(row) } : undefined;
  },

  async byName(tx: Tx, r: ProjectRef, name: RepoName): Promise<ProjectRepo | undefined> {
    const [row] = await repoRows(tx, tx`r.machine_id = ${r.machineId} and r.project_id = ${r.projectId} and r.name = ${name}`);
    return row ? repoOf(row) : undefined;
  },

  /** The project's own repo: the one whose checkout is the project's directory. */
  async own(tx: Tx, r: ProjectRef): Promise<ProjectRepo | undefined> {
    const [row] = await repoRows(
      tx,
      tx`r.machine_id = ${r.machineId} and r.project_id = ${r.projectId} and r.checkout_machine_id = ${r.machineId} and r.checkout_project_id = ${r.projectId}`,
    );
    return row ? repoOf(row) : undefined;
  },

  /** Whether any other bot holds the checkout as one of its repos, whoever asks: for what would take or forget it. */
  held: (tx: Tx, checkout: ProjectRef): Promise<boolean> =>
    forEveryBot(tx, "a folder is taken whosever bot has it", async () => (await repos.holders(tx, checkout)).length > 0),

  /**
   * The other projects holding the checkout as one of their repos, each with that repo.
   * Only what the asker sees: it names the bots; `held` tells whether any bot has it.
   */
  async holders(tx: Tx, checkout: ProjectRef): Promise<{ project: ProjectRef; repo: ProjectRepo }[]> {
    const rows = await repoRows(
      tx,
      tx`r.checkout_machine_id = ${checkout.machineId} and r.checkout_project_id = ${checkout.projectId}
        and not (r.machine_id = ${checkout.machineId} and r.project_id = ${checkout.projectId})`,
    );
    return rows.map((row) => ({ project: refOf(row), repo: repoOf(row) }));
  },

  /** The projects holding a repo of the GitHub key `key` (`github.com/acme/shop`, any case), each once, in the order they took it. */
  async withKey(tx: Tx, key: string): Promise<ProjectRef[]> {
    const rows = await tx<{ machine_id: string; project_id: string }[]>`
      select machine_id, project_id from repos where lower(repo_key) = ${key.toLowerCase()} group by machine_id, project_id order by min(n)`;
    return rows.map(refOf);
  },

  /** `name`, or `name-2`, `name-3`… when the project already has a repo by that name. */
  async freeName(tx: Tx, r: ProjectRef, name: RepoName): Promise<RepoName> {
    let candidate = name;
    for (let k = 2; await repos.byName(tx, r, candidate); k++) {
      const suffix = `-${k}`;
      candidate = `${name.slice(0, Math.min(name.length, 32 - suffix.length)).replace(/-+$/, "")}${suffix}`;
    }
    return candidate;
  },

  /** Adds a repo to the project, its files in `checkout`, its key and base those the checkout's work is bound to. */
  async attach(tx: Tx, r: ProjectRef, name: RepoName, checkout: ProjectRef): Promise<ProjectRepo> {
    const scope = await scopeOf(tx, checkout);
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key, base)
      values (${r.machineId}, ${r.projectId}, ${name}, ${checkout.machineId}, ${checkout.projectId}, ${scope?.repoKey ?? null}, ${scope?.base ?? null})`;
    return (await repos.byName(tx, r, name)) as ProjectRepo;
  },

  /** Takes the repo out of the project; its checkout stays as it is. */
  async detach(tx: Tx, r: ProjectRef, name: RepoName): Promise<boolean> {
    const gone = await tx`delete from repos where machine_id = ${r.machineId} and project_id = ${r.projectId} and name = ${name} returning n`;
    return gone.length > 0;
  },

  /**
   * Makes sure the project has its own repo when its directory is a git repo, and that the repo's key and base (and
   * those of every project's repo in this checkout) are the ones its work is bound to. The directory is known to be a
   * git repo when `gitRoot`, where the caller saw it, is given, or when the project is cached and its work is bound.
   */
  async ensureOwn(tx: Tx, r: ProjectRef, gitRoot?: string): Promise<ProjectRepo | undefined> {
    const scope = await scopeOf(tx, r);
    const repoKey = scope?.repoKey ?? null;
    const base = scope?.base ?? null;
    if (await repos.own(tx, r)) {
      await forEveryBot(tx, "a folder's repo and base are those of every bot that has it", () => tx`update repos set repo_key = ${repoKey}, base = ${base}
        where checkout_machine_id = ${r.machineId} and checkout_project_id = ${r.projectId}
          and (repo_key is distinct from ${repoKey} or base is distinct from ${base})`.execute());
      return await repos.own(tx, r);
    }
    let root: string;
    if (gitRoot !== undefined) root = gitRoot;
    else if (scope) {
      const [cached] = await tx<{ root: string | null }[]>`select data ->> 'workspaceRoot' as root from projects where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
      if (!cached) return undefined;
      root = cached.root ?? "";
    } else return undefined;
    const name = await repos.freeName(tx, r, nameFor(repoKey ?? root));
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key, base)
      values (${r.machineId}, ${r.projectId}, ${name}, ${r.machineId}, ${r.projectId}, ${repoKey}, ${base})`;
    return await repos.own(tx, r);
  },
};

/** A private folder copy has no history. Only a reader of a plain folder or a repo fleetd made can use one. */
export async function folderReader(tx: Tx, task: Task): Promise<boolean> {
  if (task.kind !== "read" || task.helperOf !== undefined) return false;
  const { machineId, projectId } = task.projectRef;
  const rows = await tx<{ eligible: boolean; n: string | null }[]>`
    select r.n, r.fleetd_created and r.repo_key is null
      and r.checkout_machine_id = p.machine_id and r.checkout_project_id = p.project_id as eligible
    from projects p
    left join repos r on r.team_id = p.team_id and r.machine_id = p.machine_id and r.project_id = p.project_id
    where p.machine_id = ${machineId} and p.project_id = ${projectId}
      and not exists (select 1 from work_projects where machine_id = p.machine_id and project_id = p.project_id)
    limit 2`;
  // Bots with added repos keep their existing placement and checkout rules.
  const [row] = rows;
  if (!row || rows.length > 1) return false;
  return row.n === null ? task.repoId === undefined : row.eligible === true && (!task.repoId || task.repoId === `R${row.n}`);
}

// ---- Work's binding: the repo and base branch a bot's work is for.

export type WorkScope = { repoKey: string; base: string };

export async function scopeOf(tx: Tx, r: ProjectRef): Promise<WorkScope | undefined> {
  const [row] = await tx<{ repo_key: string; base: string }[]>`select repo_key, base from work_projects where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return row ? { repoKey: row.repo_key, base: row.base } : undefined;
}

/** That the repo's connected host named its base: when, and the folder's own `origin/HEAD` then ("" with none). */
export type Confirmed = { head: string; atMs: number };

/** `confirmed`: left out while no host named that base. */
export async function bindWork(tx: Tx, r: ProjectRef, scope: WorkScope, atMs: number, confirmed?: Confirmed): Promise<void> {
  await tx`insert into work_projects (machine_id, project_id, repo_key, base, updated_ms, confirmed_head, confirmed_ms)
    values (${r.machineId}, ${r.projectId}, ${scope.repoKey}, ${scope.base}, ${atMs}, ${confirmed?.head ?? null}, ${confirmed?.atMs ?? null})
    on conflict (team_id, machine_id, project_id) do update set repo_key = excluded.repo_key, base = excluded.base, updated_ms = excluded.updated_ms,
      confirmed_head = excluded.confirmed_head, confirmed_ms = excluded.confirmed_ms`;
}

/** Every binding of the team's to the GitHub repo `from` (`owner/name`) moved to `to`, where GitHub renamed or moved it:
 * the bots that work in it, and the repos added to bots. Returns the bots whose own work moved. */
export async function followRename(tx: Tx, from: string, to: string): Promise<string[]> {
  const was = repoKeyOf(from).toLowerCase();
  const now = repoKeyOf(to);
  await tx`update repos set repo_key = ${now} where lower(repo_key) = ${was}`;
  const moved = await tx<{ project_id: string }[]>`update work_projects set repo_key = ${now} where lower(repo_key) = ${was} returning project_id`;
  return moved.map((r) => r.project_id);
}

// ---- What the hub keeps beyond the node's report (project_lead/store.ts).

// Every project is everyone's on its team. `merges`: fleetd's merge train merges its PRs; absent, people do, the
// default. `mergeMode`: its PRs merge, then verify; absent, test, then merge, the default. `review`: how deeply the
// train reviews its PRs; NULL in its row is auto.
export type Kept = {
  createdBy?: ProjectCreator;
  archivedAt?: string;
  avatarColor?: string;
  avatarShape?: string;
  merges?: "fleetd";
  issueOrdersOff?: true;
  /** A person turned its check-changes-on-screens switch on; absent: off. */
  proofByUse?: true;
  mergeMode?: "verify_after";
};

type KeptRow = {
  created_by_key: string | null;
  created_by_name: string | null;
  archived_ms: string | null;
  avatar_color: string | null;
  avatar_shape: string | null;
  merges: string | null;
  issue_orders: string | null;
  proof_by_use: string | null;
  merge_mode: string | null;
};

/** Undefined for a project with no row of its own. */
export async function kept(tx: Tx, r: ProjectRef): Promise<Kept | undefined> {
  const [row] = await tx<KeptRow[]>`
    select created_by_key, created_by_name, archived_ms, avatar_color, avatar_shape, merges, issue_orders, proof_by_use, merge_mode from project_settings
    where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  if (!row) return undefined;
  const out: Kept = {};
  if (row.created_by_key !== null) out.createdBy = { keyId: row.created_by_key, name: row.created_by_name ?? "" };
  if (row.archived_ms !== null) out.archivedAt = isoMs(Number(row.archived_ms));
  if (row.avatar_color !== null) out.avatarColor = row.avatar_color;
  // None is Pebble, the default: a summary leaves it out, as the hub's does.
  if (row.avatar_shape !== null) out.avatarShape = row.avatar_shape;
  if (mergerOf(row.merges) === "fleetd") out.merges = "fleetd";
  // Issues as orders (src/github/issues.ts): on unless a person turned it off.
  if (row.issue_orders !== null && Number(row.issue_orders) === 0) out.issueOrdersOff = true;
  if (proofOf(row.proof_by_use)) out.proofByUse = true;
  if (modeOf(row.merge_mode) === "verify_after") out.mergeMode = "verify_after";
  return out;
}

// ---- Who merges a bot's PRs, and its risk rules (the hub's project_lead/store.ts): the train reads them before each
// merge (src/train/who_merges.ts).

/** A row's `proof_by_use` or `cheap_helpers`: 1 is on; NULL, the default, off. */
const proofOf = (v: string | number | null | undefined) => v !== null && v !== undefined && Number(v) === 1;

/** Whether the bot's changes are checked on screens before they merge (`proofByUse`, the hub's `proofByUseOn`): off unless turned on. */
export async function proofByUseOn(tx: Tx, r: ProjectRef): Promise<boolean> {
  const [row] = await tx<{ v: string | null }[]>`select proof_by_use as v from project_settings where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return proofOf(row?.v);
}

/** Whether the bot's cheap-helpers switch is on (the hub's `cheapHelpersOn`, src/tasks/ladder.ts): off unless turned on. */
export async function cheapHelpersOn(tx: Tx, r: ProjectRef): Promise<boolean> {
  const [row] = await tx<{ v: string | null }[]>`select cheap_helpers as v from project_settings where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return proofOf(row?.v);
}

/** Turns the bot's cheap-helpers switch on or off (the hub's `setCheapHelpers`); off, the default, is kept as none. */
export async function setCheapHelpers(tx: Tx, r: ProjectRef, on: boolean): Promise<void> {
  await tx`insert into project_settings (machine_id, project_id, cheap_helpers) values (${r.machineId}, ${r.projectId}, ${on ? 1 : null})
    on conflict (team_id, machine_id, project_id) do update set cheap_helpers = excluded.cheap_helpers`;
}

/** A row's `merges`: NULL is people, the default. */
const mergerOf = (v: string | null | undefined): Merger => (v === "fleetd" ? "fleetd" : "people");

/** Who merges the project's PRs: people for a project with no row of its own, as a new one has none. */
export async function mergesOf(tx: Tx, r: ProjectRef): Promise<Merger> {
  const [row] = await tx<{ v: string | null }[]>`select merges as v from project_settings where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return mergerOf(row?.v);
}

/** A row's `merge_mode`: NULL is test, then merge, the default. */
const modeOf = (v: string | null | undefined): MergeMode => (v === "verify_after" ? "verify_after" : "test_first");

/** How the train merges the project's PRs (the hub's `mergeModeOf`): test, then merge for a project with no row of its own. */
export async function mergeModeOf(tx: Tx, r: ProjectRef): Promise<MergeMode> {
  const [row] = await tx<{ v: string | null }[]>`select merge_mode as v from project_settings where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return modeOf(row?.v);
}

/** Sets how the train merges the project's PRs; test, then merge, the default, is kept as none. */
export async function setMergeMode(tx: Tx, r: ProjectRef, mode: MergeMode): Promise<void> {
  await tx`insert into project_settings (machine_id, project_id, merge_mode) values (${r.machineId}, ${r.projectId}, ${mode === "verify_after" ? "verify_after" : null})
    on conflict (team_id, machine_id, project_id) do update set merge_mode = excluded.merge_mode`;
}

/** Sets who merges the project's PRs; people, the default, is kept as none. */
export async function setMerges(tx: Tx, r: ProjectRef, merges: Merger): Promise<void> {
  await tx`insert into project_settings (machine_id, project_id, merges) values (${r.machineId}, ${r.projectId}, ${merges === "fleetd" ? "fleetd" : null})
    on conflict (team_id, machine_id, project_id) do update set merges = excluded.merges`;
}

/** The project's risk rules: the defaults until a person edits them (or for a row that can't be read). */
export async function riskRulesOf(tx: Tx, r: ProjectRef): Promise<RiskRules> {
  const [row] = await tx<{ v: string | null }[]>`select merge_rules as v from project_settings where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  if (!row?.v) return DEFAULT_RISK_RULES;
  try {
    const kept = JSON.parse(row.v) as Partial<RiskRules>;
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);
    return { itself: list(kept.itself) ?? DEFAULT_RISK_RULES.itself, person: list(kept.person) ?? DEFAULT_RISK_RULES.person };
  } catch {
    return DEFAULT_RISK_RULES;
  }
}

/** Replaces the project's risk rules; the defaults are kept as none. */
export async function setRiskRules(tx: Tx, r: ProjectRef, rules: RiskRules): Promise<void> {
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  const isDefault = same(rules.itself, DEFAULT_RISK_RULES.itself) && same(rules.person, DEFAULT_RISK_RULES.person);
  const kept = isDefault ? null : JSON.stringify({ itself: rules.itself, person: rules.person });
  await tx`insert into project_settings (machine_id, project_id, merge_rules) values (${r.machineId}, ${r.projectId}, ${kept})
    on conflict (team_id, machine_id, project_id) do update set merge_rules = excluded.merge_rules`;
}

/** A new project's approvals start in the mode a new project takes (project_lead/checker.ts `startNew`). */
export const NEW_PROJECT_MODE = "yolo";

export async function startApprovals(tx: Tx, r: ProjectRef): Promise<void> {
  await tx`insert into project_approvals (machine_id, project_id, mode) values (${r.machineId}, ${r.projectId}, ${NEW_PROJECT_MODE}) on conflict do nothing`;
}

/** A new bot's shape and color, from its id as the hub picks them (`botLookOf`), so a list of new bots looks varied;
 * kept like a person's pick, the defaults (Pebble, grey) as none. A bot made before shapes has none, so stays Pebble. */
export async function startLook(tx: Tx, r: ProjectRef): Promise<void> {
  const look = botLookOf(r.projectId);
  const shape = look.shape === "pebble" ? null : look.shape;
  const color = look.color === "grey" ? null : look.color;
  await tx`insert into project_settings (machine_id, project_id, avatar_shape, avatar_color) values (${r.machineId}, ${r.projectId}, ${shape}, ${color})
    on conflict (team_id, machine_id, project_id) do update set avatar_shape = excluded.avatar_shape, avatar_color = excluded.avatar_color`;
}

// ---- The icon (projects/icon.ts): one a person never picked is derived from the project's id.

// ---- The node's report (store/hub_store.ts).

/** What a node's report keeps in the `projects` row: the hub's own fields are served from its tables. */
function nodeRow(machineId: string, project: ProjectSummary): ProjectSummary {
  const { repos: _r, createdBy: _c, archivedAt: _a, archivedBy: _ab, avatar: _v, avatarColor: _ac, avatarShape: _as, icon: _i, merges: _m, issueOrders: _io, proofByUse: _pu, simpleMode: _simple, mergeMode: _mm, review: _rv, ...row } = project;
  return { ...row, machineId };
}

/** The node's report of its projects, written over what was cached; each git one gets its own repo. */
export async function projectsUpsert(tx: Tx, machineId: string, projects: ProjectSummary[]): Promise<void> {
  for (const project of projects) {
    const row = nodeRow(machineId, project);
    const [saved] = await tx`insert into projects (machine_id, project_id, search, last_activity_at, data)
      values (${machineId}, ${row.projectId}, ${`${row.title}\n${row.workspaceRoot}`}, ${row.lastActivityAt}, ${row}::jsonb)
      on conflict (team_id, machine_id, project_id) do update set search = excluded.search, last_activity_at = excluded.last_activity_at, data = excluded.data
      returning old.team_id is null as made`;
    if (saved?.made) await wakeRefresh(tx);
    await repos.ensureOwn(tx, { machineId, projectId: row.projectId });
  }
  if (projects.length > 0) await deliverPendingInstructions(tx, Date.now());
}

/**
 * What a node answered to `project_upsert`, cached at once so the next call, on any instance, sees it: a new row
 * with no threads, or the cached one renamed and moved. The node's own report follows and overwrites it.
 */
export async function projectNamed(tx: Tx, r: ProjectRef, title: string, workspaceRoot: string, at: string): Promise<void> {
  const row: ProjectSummary = { machineId: r.machineId, projectId: r.projectId, title, workspaceRoot, lastActivityAt: at, threads: { failed: 0, idle: 0, running: 0, waiting: 0 } };
  const [saved] = await tx`insert into projects (machine_id, project_id, search, last_activity_at, data)
    values (${r.machineId}, ${r.projectId}, ${`${title}\n${workspaceRoot}`}, ${at}, ${row}::jsonb)
    on conflict (team_id, machine_id, project_id) do update set search = excluded.search,
      data = projects.data || jsonb_build_object('title', ${title}::text, 'workspaceRoot', ${workspaceRoot}::text)
    returning old.team_id is null as made`;
  if (saved?.made) await wakeRefresh(tx);
  await deliverPendingInstructions(tx, Date.now());
}

export type ProjectsQuery = { machineId?: string; query?: string; shown?: boolean };

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

type ProjectJoinedRow = {
  data: ProjectSummary;
  created_by_key: string | null;
  created_by_name: string | null;
  archived_ms: string | null;
  /** Who archived it, by the name they go by now. */
  archived_by: PersonRef | null;
  avatar_color: string | null;
  avatar_shape: string | null;
  merges: string | null;
  issue_orders: string | null;
  proof_by_use: string | null;
  simple_mode: string | null;
  merge_mode: string | null;
  avatar: string | null;
  face: string | null;
  color: string | null;
};

/** `simple_mode` of a bot made without a repo: Simple until it has one, or a person picks. 1: a person's on; none: off. */
const SIMPLE_UNTIL_REPO = 2;

/** Whether the bot shows its Simple view. The empty repo of its own folder is not yet a repo: nobody added it. */
function simpleOn(stored: string | null, r: ProjectRef, held: ProjectRepo[]): boolean {
  if (stored === null || Number(stored) !== SIMPLE_UNTIL_REPO) return proofOf(stored);
  return held.every((repo) => repo.repoKey === undefined && same(repo.checkout, r));
}

/** `simpleOn`, as a condition of a query on bot `r`. */
export const isSimple = (tx: Tx, r: ProjectRef) => tx`exists (select 1 from project_settings s where s.machine_id = ${r.machineId} and s.project_id = ${r.projectId}
  and (s.simple_mode = 1 or s.simple_mode = ${SIMPLE_UNTIL_REPO} and not exists (select 1 from repos r where r.machine_id = s.machine_id and r.project_id = s.project_id
    and (r.repo_key is not null or r.checkout_machine_id <> s.machine_id or r.checkout_project_id <> s.project_id))))`;

/** Stores a person's pick of the bot's view, or `untilRepo` as it is made without a repo; whether that changed the row. */
export async function setSimpleMode(tx: Tx, r: ProjectRef, on: boolean | "untilRepo"): Promise<boolean> {
  const value = on === "untilRepo" ? SIMPLE_UNTIL_REPO : on ? 1 : null;
  const changed = await tx`insert into project_settings (machine_id, project_id, simple_mode) values (${r.machineId}, ${r.projectId}, ${value}::bigint)
    on conflict (team_id, machine_id, project_id) do update set simple_mode = excluded.simple_mode where project_settings.simple_mode is distinct from excluded.simple_mode returning 1`;
  return changed.length > 0;
}

/** Assembles a stored project row with its repos, settings, picture and icon. */
function assembleProject(row: ProjectJoinedRow, held: ProjectRepo[]): ProjectSummary {
  const stored = row.data;
  const r = { machineId: stored.machineId, projectId: stored.projectId };
  const out = nodeRow(stored.machineId, stored);
  if (held.length > 0) out.repos = held;
  if (row.created_by_key !== null) out.createdBy = { keyId: row.created_by_key, name: row.created_by_name ?? "" };
  if (row.archived_ms !== null) out.archivedAt = isoMs(Number(row.archived_ms));
  if (row.archived_ms !== null && row.archived_by !== null) out.archivedBy = row.archived_by;
  if (row.avatar_color !== null) out.avatarColor = row.avatar_color;
  if (row.avatar_shape !== null) out.avatarShape = row.avatar_shape;
  // A project with no row of its own is new: people merge its PRs.
  out.merges = mergerOf(row.merges);
  // Its issues-as-orders switch, shown once it has a repo on GitHub to watch.
  if (held.some((x) => githubRepoOfKey(x.repoKey))) out.issueOrders = !(row.issue_orders !== null && Number(row.issue_orders) === 0);
  out.proofByUse = proofOf(row.proof_by_use);
  out.simpleMode = simpleOn(row.simple_mode, r, held);
  if (modeOf(row.merge_mode) === "verify_after") out.mergeMode = "verify_after";
  if (row.avatar !== null) out.avatar = row.avatar;
  const knownIcon =
    row.face !== null &&
    row.color !== null &&
    (FACES as readonly string[]).includes(row.face) &&
    (COLORS as readonly string[]).includes(row.color);
  out.icon = knownIcon ? { face: row.face as string, color: row.color as string } : derived(r);
  return out;
}

/**
 * Every project the nodes reported, newest activity first; `query` matches title or workspace root,
 * case-insensitively. `shown`: as people and leads see them, without a checkout another project holds as a repo, or
 * a bot being deleted (`project_erases`): it leaves every list as Delete answers.
 * Only what the asker sees: bots are listed to those who see them.
 */
export async function projectsList(tx: Tx, q: ProjectsQuery = {}): Promise<ProjectSummary[]> {
  const like = q.query ? `%${escapeLike(q.query)}%` : null;
  const machineId = q.machineId ?? null;
  // Two bulk queries in one round trip, however many projects there are.
  const [rows, allRepos] = await together(
    tx<ProjectJoinedRow[]>`
      select p.data,
        s.created_by_key, s.created_by_name, s.archived_ms, (select jsonb_build_object('personId', w.person_id, 'name', w.name) from people w where w.person_id = s.archived_by) as archived_by, s.avatar_color, s.avatar_shape, s.merges, s.issue_orders, s.proof_by_use, s.simple_mode, s.merge_mode,
        a.avatar, i.face, i.color
      from projects p
      left join project_settings s on s.team_id = p.team_id and s.machine_id = p.machine_id and s.project_id = p.project_id
      left join project_avatars a on a.team_id = p.team_id and a.machine_id = p.machine_id and a.project_id = p.project_id
      left join project_icons i on i.team_id = p.team_id and i.machine_id = p.machine_id and i.project_id = p.project_id
      where (${machineId}::text is null or p.machine_id = ${machineId}::text)
        and (${like}::text is null or p.search ilike ${like}::text escape '\\')
        and not (${q.shown === true} and exists (select 1 from repos r where r.checkout_machine_id = p.machine_id
          and r.checkout_project_id = p.project_id and not (r.machine_id = p.machine_id and r.project_id = p.project_id)))
        and not (${q.shown === true} and exists (select 1 from project_erases e where e.machine_id = p.machine_id and e.project_id = p.project_id))
      order by p.last_activity_at desc`,
    tx<RepoRow[]>`
      select r.n, r.name, r.checkout_machine_id, r.checkout_project_id, r.repo_key, r.base, r.machine_id, r.project_id,
        cp.data ->> 'workspaceRoot' as path
      from repos r
      left join projects cp on cp.team_id = r.team_id and cp.machine_id = r.checkout_machine_id and cp.project_id = r.checkout_project_id
      where (${machineId}::text is null or r.machine_id = ${machineId}::text)
      order by r.n`,
  );
  const byProject = new Map<string, ProjectRepo[]>();
  for (const r of allRepos) {
    const key = `${r.machine_id}\u0000${r.project_id}`;
    const list = byProject.get(key);
    if (list) list.push(repoOf(r));
    else byProject.set(key, [repoOf(r)]);
  }
  return rows.map((row) => assembleProject(row, byProject.get(`${row.data.machineId}\u0000${row.data.projectId}`) ?? []));
}

/**
 * Each project's id and title as `projectsList` with `shown` lists them, in one read: what finds a bot by its name
 * needs, without each one's repos, settings and pictures (six reads a bot). `checkouts`: those another project holds as
 * a repo too, so every project not being deleted.
 * Only what the asker sees: bots are named to those who see them.
 */
export async function shownTitles(tx: Tx, checkouts = false): Promise<{ machineId: string; projectId: string; title: string }[]> {
  const rows = await tx<{ machine_id: string; project_id: string; title: string }[]>`
    select machine_id, project_id, data ->> 'title' as title from projects
    where (${checkouts}::boolean or not exists (select 1 from repos r where r.checkout_machine_id = projects.machine_id
      and r.checkout_project_id = projects.project_id and not (r.machine_id = projects.machine_id and r.project_id = projects.project_id)))
      and not exists (select 1 from project_erases e where e.machine_id = projects.machine_id and e.project_id = projects.project_id)
    order by last_activity_at desc`;
  return rows.map((row) => ({ machineId: row.machine_id, projectId: row.project_id, title: row.title }));
}

/** The project's title, in one read; undefined for none. */
export async function projectTitle(tx: Tx, r: ProjectRef): Promise<string | undefined> {
  const [row] = await tx<{ title: string | null }[]>`select data ->> 'title' as title from projects where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return row?.title ?? undefined;
}

export async function projectGet(tx: Tx, r: ProjectRef): Promise<ProjectSummary | undefined> {
  const [[row], held] = await together(
    tx<ProjectJoinedRow[]>`
      select p.data,
        s.created_by_key, s.created_by_name, s.archived_ms, (select jsonb_build_object('personId', w.person_id, 'name', w.name) from people w where w.person_id = s.archived_by) as archived_by, s.avatar_color, s.avatar_shape, s.merges, s.issue_orders, s.proof_by_use, s.simple_mode, s.merge_mode,
        a.avatar, i.face, i.color
      from projects p
      left join project_settings s on s.team_id = p.team_id and s.machine_id = p.machine_id and s.project_id = p.project_id
      left join project_avatars a on a.team_id = p.team_id and a.machine_id = p.machine_id and a.project_id = p.project_id
      left join project_icons i on i.team_id = p.team_id and i.machine_id = p.machine_id and i.project_id = p.project_id
      where p.machine_id = ${r.machineId} and p.project_id = ${r.projectId}`,
    repos.of(tx, r),
  );
  return row ? assembleProject(row, held) : undefined;
}

/** A folder as a bot's is kept: one spelling of it, however it was typed (`//`, `/./`, `..`, a last slash), so the same one is found again. */
export const folderPath = (path: string): string => posix.normalize(path).replace(/(.)\/$/, "$1");

/**
 * The node project whose directory is `workspaceRoot` on `m`, as the machine's projects are cached.
 * Only what the asker sees: the bot of a folder is found for whoever sees it; `takenAt` says that a folder is in use.
 */
export async function projectAt(tx: Tx, m: string, workspaceRoot: string): Promise<string | undefined> {
  const [row] = await tx<{ project_id: string }[]>`
    select project_id from projects where machine_id = ${m} and data ->> 'workspaceRoot' = ${workspaceRoot} order by last_activity_at desc limit 1`;
  return row?.project_id;
}

/**
 * The bot at `workspaceRoot` on `m` as a folder list shows it: none while that bot is being deleted.
 * Only what the asker sees: the bot of a folder is found for whoever sees it; `takenAt` says that a folder is in use.
 */
export async function addedAt(tx: Tx, m: string, workspaceRoot: string): Promise<string | undefined> {
  const [row] = await tx<{ project_id: string }[]>`
    select project_id from projects p where machine_id = ${m} and data ->> 'workspaceRoot' = ${workspaceRoot}
      and not exists (select 1 from project_erases e where e.machine_id = p.machine_id and e.project_id = p.project_id)
    order by last_activity_at desc limit 1`;
  return row?.project_id;
}

/**
 * `find`'s bot (`projectAt`, `addedAt`) for a folder about to become or hold a bot's: refused where that bot is one the
 * asker doesn't see, which then looked free and was written over. Never says whose it is.
 */
export async function takenAt(tx: Tx, m: string, workspaceRoot: string, find = projectAt): Promise<string | undefined> {
  const id = await forEveryBot(tx, "a folder is taken whosever bot has it", () => find(tx, m, workspaceRoot));
  if (id !== undefined && !(await sees(tx, { machineId: m, projectId: id }))) throw new ToolError("invalid", "This folder is already in use.", "Pick another folder.");
  return id;
}

/** Drops a person's references to the project from a list they keep (their sidebar order, their pins). */
export async function forgetRef(tx: Tx, table: "sidebar_orders" | "chat_pins", r: ProjectRef): Promise<void> {
  const rows = table === "sidebar_orders" ? await tx<{ person_id: string; refs: string }[]>`select person_id, refs from sidebar_orders` : await tx<{ person_id: string; refs: string }[]>`select person_id, refs from chat_pins`;
  for (const { person_id, refs } of rows) {
    let list: ProjectRef[];
    try {
      list = JSON.parse(refs) as ProjectRef[];
    } catch {
      if (table === "sidebar_orders") continue;
      list = [];
    }
    if (!Array.isArray(list) || !list.some((o) => same(o, r))) continue;
    const left = JSON.stringify(list.filter((o) => !same(o, r)).map((o) => ({ machineId: o.machineId, projectId: o.projectId })));
    if (table === "sidebar_orders") await tx`update sidebar_orders set refs = ${left} where person_id = ${person_id}`;
    else await tx`update chat_pins set refs = ${left} where person_id = ${person_id}`;
  }
}

/** The repo on its host that bot `r`'s own folder is a clone of: a repo only added to the bot is none. */
export async function hostRepo(tx: Tx, r: ProjectRef): Promise<string | undefined> {
  const own = (await repos.of(tx, r)).find((x) => x.checkout.projectId === r.projectId);
  return own?.repoKey ? repoOfKey(own.repoKey) : undefined;
}

/** The branch a bot's folder made a repo on fleetd's computers starts on. */
export const BOT_BRANCH = "main";

/** The tables `projectForget` clears of the project, by machine and project (store.projectRemove). */
export const FORGOTTEN = [
  "projects", "threads", "project_settings", "project_env", "mcp_servers", "order_env", "memory_refreshes", "memory_refresh_lines",
  "project_sites", "project_approvals", "project_auto_approved", "project_avatars", "project_icons", "project_setup_changes",
  "project_setup_clones", "skill_versions", "skill_uses", "artifact_versions", "artifact_seen", "browser_signins",
] as const;

/** The job that takes an erased bot off another computer of the team's it worked on (./remove.ts `leaveJob`). */
export const LEAVE_JOB = "projects.leave";
/** The lease that says the delete which erased `taskId` as it was being started asked for its worktree's removal too. */
export const worktreeGoes = (taskId: string) => `worktree goes:${taskId}`;
/** Whether an erased bot's project is still to be taken off `machineId`: what its node says of it makes no new bot. */
export const leaving = async (tx: Tx, machineId: string, projectId: string): Promise<boolean> =>
  (await tx`select 1 from jobs where kind = ${LEAVE_JOB} and data ->> 'machineId' = ${machineId} and data ->> 'projectId' = ${projectId} limit 1`).length > 0;

/** Drops the project, its cached threads, its settings and its repos, once its node no longer has it. */
export async function projectForget(tx: Tx, r: ProjectRef): Promise<void> {
  aProject(r);
  for (const table of [...FORGOTTEN, ...machineTables().botGone]) await tx.unsafe(`delete from ${table} where machine_id = $1 and project_id = $2`, [r.machineId, r.projectId]);
  await tx`delete from repos where (machine_id = ${r.machineId} and project_id = ${r.projectId}) or (checkout_machine_id = ${r.machineId} and checkout_project_id = ${r.projectId})`;
  // What the vault delivered to its file and its orders' (src/vault/deliver.ts): with no row of it the next pass would
  // take each back from its node, which has no such bot and refuses on every pass.
  await tx`delete from vault_deliveries where machine_id = ${r.machineId}
    and (target = ${`project:${r.projectId}`} or starts_with(target, ${`order:${r.projectId}/`}))`;
  await forgetRef(tx, "sidebar_orders", r);
  await forgetRef(tx, "chat_pins", r);
}

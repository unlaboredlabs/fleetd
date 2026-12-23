// Repo rows: `repos`, one per repo of a project, with the node checkout holding its files (`checkout_*`) and the repo
// and base its work lands on.
import type { Database } from "bun:sqlite";
import { cloneUrl, githubRemoteRepo, githubRepoOfKey } from "../../shared/git_host.ts";
import type { ProjectRef, ProjectRepo, RepoId, RepoName } from "../../shared/contracts.ts";
import { scopeOf } from "../work/store.ts";
import { nameFor } from "./names.ts";

export { nameFor } from "./names.ts";

/** The checkout's directory comes from the node's row of it in `projects`. */
const COLUMNS = `n, name, checkout_machine_id, checkout_project_id, repo_key, base, remote_url, remote_used, machine_id, project_id,
     (SELECT json_extract(p.data, '$.workspaceRoot') FROM projects p
      WHERE p.machine_id = repos.checkout_machine_id AND p.project_id = repos.checkout_project_id) AS path`;

type Row = {
  n: number;
  name: string;
  checkout_machine_id: string;
  checkout_project_id: string;
  repo_key: string | null;
  base: string | null;
  remote_url: string | null;
  remote_used: string | null;
  machine_id: string;
  project_id: string;
  path: string | null;
};

function repoOf(row: Row): ProjectRepo {
  const repo: ProjectRepo = {
    repoId: `R${row.n}`,
    name: row.name,
    checkout: { machineId: row.checkout_machine_id, projectId: row.checkout_project_id },
  };
  if (row.repo_key !== null) repo.repoKey = row.repo_key;
  if (row.base !== null) repo.base = row.base;
  if (row.path !== null) repo.path = row.path;
  return repo;
}

const projectOf = (row: Row): ProjectRef => ({ machineId: row.machine_id, projectId: row.project_id });

/** The project's repos, oldest first. */
export function of(db: Database, project: ProjectRef): ProjectRepo[] {
  return db
    .query<Row, [string, string]>(`SELECT ${COLUMNS} FROM repos WHERE machine_id = ? AND project_id = ? ORDER BY n`)
    .all(project.machineId, project.projectId)
    .map(repoOf);
}

/** All repos grouped by `${machineId}\0${projectId}`, oldest first, in one query. */
export function allByProject(db: Database): Map<string, ProjectRepo[]> {
  const rows = db.query<Row, []>(`SELECT ${COLUMNS} FROM repos ORDER BY n`).all();
  const out = new Map<string, ProjectRepo[]>();
  for (const row of rows) {
    const key = `${row.machine_id}\0${row.project_id}`;
    let list = out.get(key);
    if (!list) {
      list = [];
      out.set(key, list);
    }
    list.push(repoOf(row));
  }
  return out;
}

/** The repo's `n`: `R12` → 12. */
export function number(repoId: RepoId): number | undefined {
  const n = Number.parseInt(repoId.slice(1), 10);
  return Number.isNaN(n) ? undefined : n;
}

/** The repo and the project it is in. */
export function get(db: Database, repoId: RepoId): { project: ProjectRef; repo: ProjectRepo } | undefined {
  const n = number(repoId);
  if (n === undefined) return undefined;
  const row = db.query<Row, [number]>(`SELECT ${COLUMNS} FROM repos WHERE n = ?`).get(n);
  return row ? { project: projectOf(row), repo: repoOf(row) } : undefined;
}

export function byName(db: Database, project: ProjectRef, name: RepoName): ProjectRepo | undefined {
  const row = db
    .query<Row, [string, string, string]>(`SELECT ${COLUMNS} FROM repos WHERE machine_id = ? AND project_id = ? AND name = ?`)
    .get(project.machineId, project.projectId, name);
  return row ? repoOf(row) : undefined;
}

/** The project's own repo: the one whose checkout is the project's directory. */
export function own(db: Database, project: ProjectRef): ProjectRepo | undefined {
  const row = db
    .query<Row, [string, string]>(
      `SELECT ${COLUMNS} FROM repos WHERE machine_id = ?1 AND project_id = ?2
         AND checkout_machine_id = ?1 AND checkout_project_id = ?2`,
    )
    .get(project.machineId, project.projectId);
  return row ? repoOf(row) : undefined;
}

/** A bot's repo as a move clones it: `machineId` has its checkout, which `isOwn` when it is the bot's own folder. */
export type RepoRemote = { name: string; machineId: string; repoKey?: string; remoteUrl?: string; remoteUsed?: string; base?: string; isOwn: boolean };

/** Cloneable remote URL stored for each repo of `project`, keyed by repo name (for fresh clones on move). */
export function remotesOf(db: Database, project: ProjectRef): RepoRemote[] {
  return db
    .query<Row, [string, string]>(`SELECT ${COLUMNS} FROM repos WHERE machine_id = ? AND project_id = ? ORDER BY n`)
    .all(project.machineId, project.projectId)
    .map((row) => ({
      name: row.name,
      machineId: row.checkout_machine_id,
      ...(row.repo_key !== null ? { repoKey: row.repo_key } : {}),
      ...(row.remote_url !== null ? { remoteUrl: row.remote_url } : {}),
      ...(row.remote_used !== null ? { remoteUsed: row.remote_used } : {}),
      ...(row.base !== null ? { base: row.base } : {}),
      isOwn: row.checkout_machine_id === row.machine_id && row.checkout_project_id === row.project_id,
    }));
}

/** Cloneable URL for a repo row: stored `remote_url`, else `https://github.com/...` from `repoKey`. */
export function cloneUrlOf(repo: { remoteUrl?: string; repoKey?: string }): string | undefined {
  if (repo.remoteUrl) return repo.remoteUrl;
  const github = githubRepoOfKey(repo.repoKey);
  if (github) return `${cloneUrl(github)}.git`;
  return undefined;
}

/** The same GitHub repo over the other of https and ssh, for a machine that can use only one of them. */
export function otherTransport(url: string): string | undefined {
  const repo = githubRemoteRepo(url);
  if (!repo) return undefined;
  return url.startsWith("https://") ? `git@github.com:${repo}.git` : `${cloneUrl(repo)}.git`;
}

/** Where other machines clone a repo from: `url`, and what git on its own machine made of its origin (`used`), read with it. */
export type Address = { url: string; used?: string };

/**
 * The address of a repo whose origin is configured as `origin`, which git on its machine makes `remote` of
 * (`insteadOf`). A full address means the same on any machine, so it is kept as configured. A shorthand
 * (`lab:acme/shop`) means something only on its own machine, so what git makes of it is kept. A node from before
 * `origin` says only `remote`.
 */
export function addressIn({ origin, remote }: { origin?: string; remote?: string }): Address | undefined {
  const full = origin !== undefined && /^(?:(?:https?|ssh|git|file|ftps?):\/\/|\/|[^/:]*[@.][^/:]*:)/i.test(origin);
  const url = full ? origin : remote;
  return url ? { url, ...(remote ? { used: remote } : {}) } : undefined;
}

/** Records where the repo whose checkout is `checkout` is cloned from, both parts at once; undefined: nowhere. */
export function setAddress(db: Database, checkout: ProjectRef, address: Address | undefined): void {
  db.query(
    `UPDATE repos SET remote_url = ?3, remote_used = ?4 WHERE checkout_machine_id = ?1 AND checkout_project_id = ?2
       AND (remote_url IS NOT ?3 OR remote_used IS NOT ?4)`,
  ).run(checkout.machineId, checkout.projectId, address?.url ?? null, address?.used ?? null);
}

/** The project's own repoId only, skipping the projects subquery. */
export function ownId(db: Database, project: ProjectRef): RepoId | undefined {
  const row = db
    .query<{ n: number }, [string, string]>(
      `SELECT n FROM repos WHERE machine_id = ?1 AND project_id = ?2
         AND checkout_machine_id = ?1 AND checkout_project_id = ?2`,
    )
    .get(project.machineId, project.projectId);
  return row ? (`R${row.n}` as RepoId) : undefined;
}

/** Every project's own repoId, keyed by `machineId\0projectId`, in one query. */
export function ownIds(db: Database): Map<string, RepoId> {
  const out = new Map<string, RepoId>();
  for (const row of db
    .query<{ machine_id: string; project_id: string; n: number }, []>(
      `SELECT machine_id, project_id, n FROM repos
         WHERE machine_id = checkout_machine_id AND project_id = checkout_project_id`,
    )
    .all()) {
    out.set(`${row.machine_id}\u0000${row.project_id}`, `R${row.n}` as RepoId);
  }
  return out;
}

/**
 * Makes sure the project has its own repo when its directory is a git repo, and that the repo's key and base (and
 * those of every project's repo in this checkout) are the ones its work is bound to (`work_projects`). The directory
 * is known to be a git repo when `gitRoot`, where the caller saw it, is given, or when the hub has the project cached
 * and its work is bound (it has an origin). Otherwise the project stays as it is. Returns the own repo.
 */
export function ensureOwn(db: Database, project: ProjectRef, gitRoot?: string, address?: Address): ProjectRepo | undefined {
  const scope = scopeOf(db, project);
  const repoKey = scope?.repoKey ?? null;
  const base = scope?.base ?? null;
  if (own(db, project)) {
    db.query(
      `UPDATE repos SET repo_key = ?3, base = ?4 WHERE checkout_machine_id = ?1 AND checkout_project_id = ?2
             AND (repo_key IS NOT ?3 OR base IS NOT ?4)`,
    ).run(project.machineId, project.projectId, repoKey, base);
    if (address) setAddress(db, project, address);
    return own(db, project);
  }
  let root: string;
  if (gitRoot !== undefined) root = gitRoot;
  else if (scope) {
    const cached = db
      .query<{ root: string | null }, [string, string]>(
        "SELECT json_extract(data, '$.workspaceRoot') AS root FROM projects WHERE machine_id = ? AND project_id = ?",
      )
      .get(project.machineId, project.projectId);
    if (!cached) return undefined;
    root = cached.root ?? "";
  } else return undefined;
  const name = freeName(db, project, nameFor(repoKey ?? root));
  db.query(
    `INSERT INTO repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key, base)
         VALUES (?1, ?2, ?3, ?1, ?2, ?4, ?5)`,
  ).run(project.machineId, project.projectId, name, repoKey, base);
  if (address) setAddress(db, project, address);
  return own(db, project);
}

/** `name`, or `name-2`, `name-3`… when the project already has a repo by that name. */
export function freeName(db: Database, project: ProjectRef, name: RepoName): RepoName {
  let candidate = name;
  for (let k = 2; byName(db, project, candidate); k++) {
    const suffix = `-${k}`;
    candidate = `${name.slice(0, Math.min(name.length, 32 - suffix.length)).replace(/-+$/, "")}${suffix}`;
  }
  return candidate;
}

/** Adds a repo to the project, its files in `checkout`, its key, base and address those the checkout's work is bound to. */
export function attach(db: Database, project: ProjectRef, name: RepoName, checkout: ProjectRef, address?: Address): ProjectRepo {
  const scope = scopeOf(db, checkout);
  const kept =
    address ??
    db
      .query<{ url: string; used: string | null }, [string, string]>(
        "SELECT remote_url AS url, remote_used AS used FROM repos WHERE checkout_machine_id = ? AND checkout_project_id = ? AND remote_url IS NOT NULL LIMIT 1",
      )
      .get(checkout.machineId, checkout.projectId);
  db.query(
    `INSERT INTO repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key, base, remote_url, remote_used)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    project.machineId,
    project.projectId,
    name,
    checkout.machineId,
    checkout.projectId,
    scope?.repoKey ?? null,
    scope?.base ?? null,
    kept?.url ?? null,
    kept?.used ?? null,
  );
  return byName(db, project, name) as ProjectRepo;
}

/** Takes the repo out of the project; its checkout stays as it is. */
export function detach(db: Database, project: ProjectRef, name: RepoName): boolean {
  return (
    db
      .query("DELETE FROM repos WHERE machine_id = ? AND project_id = ? AND name = ?")
      .run(project.machineId, project.projectId, name).changes > 0
  );
}

/** The other projects holding the checkout as one of their repos, each with that repo. */
export function holders(db: Database, checkout: ProjectRef): { project: ProjectRef; repo: ProjectRepo }[] {
  return db
    .query<Row, [string, string]>(
      `SELECT ${COLUMNS} FROM repos WHERE checkout_machine_id = ?1 AND checkout_project_id = ?2
         AND NOT (machine_id = ?1 AND project_id = ?2) ORDER BY n`,
    )
    .all(checkout.machineId, checkout.projectId)
    .map((row) => ({ project: projectOf(row), repo: repoOf(row) }));
}

/**
 * Whether the checkout is a bot's (W845), which adding a repo never takes from it: another project holds it as a repo,
 * or it is a live bot of its own, one the hub knows and that isn't archived, whether its lead ever ran or not. Only an
 * archived bot's folder may be added as it is.
 */
export function inUse(db: Database, checkout: ProjectRef): boolean {
  const held = db
    .query(
      `SELECT 1 FROM repos WHERE checkout_machine_id = ?1 AND checkout_project_id = ?2
         AND NOT (machine_id = ?1 AND project_id = ?2) LIMIT 1`,
    )
    .get(checkout.machineId, checkout.projectId);
  if (held !== null) return true;
  return (
    db
      .query(
        `SELECT 1 FROM projects p
           LEFT JOIN project_settings s ON s.machine_id = p.machine_id AND s.project_id = p.project_id
           WHERE p.machine_id = ?1 AND p.project_id = ?2 AND s.archived_ms IS NULL LIMIT 1`,
      )
      .get(checkout.machineId, checkout.projectId) !== null
  );
}

/** Forgets the project's repos and every repo whose files were in it: its node no longer has it. */
export function removeProject(db: Database, project: ProjectRef): void {
  db.query(
    `DELETE FROM repos WHERE (machine_id = ?1 AND project_id = ?2)
         OR (checkout_machine_id = ?1 AND checkout_project_id = ?2)`,
  ).run(project.machineId, project.projectId);
}

type RefRow = { machine_id: string; project_id: string };
const refOf = (r: RefRow): ProjectRef => ({ machineId: r.machine_id, projectId: r.project_id });

/** The projects the hub has cached whose repos, or own directory's work, are on `repoKey`. */
export function withKey(db: Database, repoKey: string): ProjectRef[] {
  return db
    .query<RefRow, [string]>(
      `SELECT p.machine_id, p.project_id FROM (
           SELECT machine_id, project_id FROM repos WHERE repo_key = ?1
           UNION
           SELECT machine_id, project_id FROM work_projects WHERE repo_key = ?1
         ) m JOIN projects p ON p.machine_id = m.machine_id AND p.project_id = m.project_id
         ORDER BY p.machine_id, p.project_id`,
    )
    .all(repoKey)
    .map(refOf);
}

/** Every project the hub has cached. */
export function cachedProjects(db: Database): ProjectRef[] {
  return db.query<RefRow, []>("SELECT machine_id, project_id FROM projects ORDER BY machine_id, project_id").all().map(refOf);
}

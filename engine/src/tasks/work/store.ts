// The work rows (the hub's hub/work/store.ts): `work_claims` (the Claim whole in `data`, plus the columns queries
// filter on), `work_projects` (the repo and base each project's work lands on), `repos`, and `landings` as the
// landing scanner writes them. Every function runs in the caller's transaction as the team, so it sees the team's
// rows and no other's.
//
// What the hub leans on that an instance doesn't have: its one write transaction, inside which a claim is decided
// against its scope's claims and stored. Here that transaction first locks the scope's row of `work_scopes`
// (`lockScope`), held until it ends: two instances claiming on one repo and base take turns, and a dead one lets go
// with its connection. A claim's number is the team's next (`work_claims`, locked until commit).
import type { Change, Claim, LandingRoute, ProjectRef, Task } from "fleetd/contracts";
import { parseMs } from "fleetd/hub/store/time";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, next, type Tx } from "../../area.ts";
import type { FetchError, Landing } from "fleetd/hub/work/landing_rules";
import { type Confirmed, repos } from "../../projects/store.ts";
import { type Landed, LANDINGS_SHOWN_MS, type WorkScope } from "./rules.ts";

const numberOf = (claimId: string) => Number.parseInt(claimId.slice(1), 10) || 0;

/** Locks the scope for the rest of the transaction, waiting while another holds it. */
export async function lockScope(tx: Tx, scope: WorkScope): Promise<void> {
  await tx`insert into work_scopes (repo_key, base) values (${scope.repoKey}, ${scope.base}) on conflict do nothing`;
  await tx`select repo_key from work_scopes where repo_key = ${scope.repoKey} and base = ${scope.base} for update`;
}

/** Numbers the claim (`C<n>`) and stores it. `claim.claimId` is ignored. */
export async function insertClaim(tx: Tx, claim: Claim): Promise<Claim> {
  const n = await next(tx, "work_claims");
  const numbered: Claim = { ...claim, claimId: `C${n}` };
  await tx`insert into work_claims (n, repo_key, base, state, owner_key, expires_ms, ended_ms, data)
    values (${n}, ${claim.repoKey}, ${claim.base}, ${claim.state}, ${claim.owner.keyId}, ${parseMs(claim.expiresAt) ?? 0}, null, ${numbered}::jsonb)`;
  return numbered;
}

export async function putClaim(tx: Tx, claim: Claim): Promise<void> {
  const endedMs = claim.end ? (parseMs(claim.end.at) ?? null) : null;
  await tx`update work_claims set state = ${claim.state}, expires_ms = ${parseMs(claim.expiresAt) ?? 0}, ended_ms = ${endedMs}, data = ${claim}::jsonb
    where n = ${numberOf(claim.claimId)}`;
}

/** The claim, its row locked until the transaction ends when `forUpdate`. */
export async function getClaim(tx: Tx, claimId: string, forUpdate = false): Promise<Claim | undefined> {
  const n = numberOf(claimId);
  const [row] = forUpdate
    ? await tx<{ data: Claim }[]>`select data from work_claims where n = ${n} for update`
    : await tx<{ data: Claim }[]>`select data from work_claims where n = ${n}`;
  return row?.data;
}

/** The scope's active claims, and those that expired after `expiredSinceMs`. Newest first. */
export async function inScope(tx: Tx, scope: WorkScope, expiredSinceMs: number): Promise<Claim[]> {
  const rows = await tx<{ data: Claim }[]>`
    select data from work_claims where repo_key = ${scope.repoKey} and base = ${scope.base}
      and (state = 'active' or (state = 'expired' and ended_ms > ${expiredSinceMs}))
    order by n desc`;
  return rows.map((r) => r.data);
}

/** Active claims whose time ran out by `nowMs`, oldest first. */
export async function due(tx: Tx, nowMs: number): Promise<Claim[]> {
  const rows = await tx<{ data: Claim }[]>`select data from work_claims where state = 'active' and expires_ms <= ${nowMs} order by n`;
  return rows.map((r) => r.data);
}

/**
 * Locks every active claim, in the order of their numbers, until the transaction ends: what a run of the loop does
 * before it ends any, so it never holds the event counter while it waits on a claim another transaction holds.
 */
export async function lockActive(tx: Tx): Promise<void> {
  await tx`select n from work_claims where state = 'active' order by n for update`;
}

type ScopeRow = { repo_key: string; base: string };
const scopeRow = (row: ScopeRow | undefined): WorkScope | undefined => (row ? { repoKey: row.repo_key, base: row.base } : undefined);

/** The repo and base a project's work lands on. */
export async function scopeOf(tx: Tx, project: ProjectRef): Promise<WorkScope | undefined> {
  const [row] = await tx<ScopeRow[]>`select repo_key, base from work_projects where machine_id = ${project.machineId} and project_id = ${project.projectId}`;
  return scopeRow(row);
}

/** `scopeOf`, and whether the connected host named that base (./bind.ts): absent while it hasn't. */
export type Binding = WorkScope & { confirmed?: Confirmed };
export async function bindingOf(tx: Tx, project: ProjectRef): Promise<Binding | undefined> {
  const [row] = await tx<(ScopeRow & { confirmed_head: string | null; confirmed_ms: string | null })[]>`
    select repo_key, base, confirmed_head, confirmed_ms from work_projects where machine_id = ${project.machineId} and project_id = ${project.projectId}`;
  return row && { repoKey: row.repo_key, base: row.base, ...(row.confirmed_head === null ? {} : { confirmed: { head: row.confirmed_head, atMs: Number(row.confirmed_ms) } }) };
}
/** The host named the same base again, for a binding that is still that one. */
export async function confirmedAgain(tx: Tx, project: ProjectRef, scope: WorkScope, atMs: number): Promise<void> {
  await tx`update work_projects set confirmed_ms = ${atMs}
    where machine_id = ${project.machineId} and project_id = ${project.projectId} and repo_key = ${scope.repoKey} and base = ${scope.base} and confirmed_head is not null`;
}

/** The repo and base the repo's work lands on; undefined for an unknown repo or one with no remote. */
export async function scopeOfRepo(tx: Tx, repoId: string): Promise<WorkScope | undefined> {
  const n = Number.parseInt(repoId.slice(1), 10);
  if (Number.isNaN(n)) return undefined;
  const [row] = await tx<{ repo_key: string | null; base: string | null }[]>`select repo_key, base from repos where n = ${n}`;
  return row?.repo_key != null && row.base != null ? { repoKey: row.repo_key, base: row.base } : undefined;
}

type RepoRow = { machine_id: string; project_id: string; checkout_machine_id: string; checkout_project_id: string };

/** The repo and base a project's task lands on: its repo's when that is one of the project's other repos, else the project's own. */
export async function scopeOfTask(tx: Tx, task: Pick<Task, "projectRef" | "repoId">): Promise<WorkScope | undefined> {
  const project = task.projectRef;
  if (task.repoId !== undefined) {
    const n = Number.parseInt(task.repoId.slice(1), 10);
    const [found] = Number.isNaN(n) ? [] : await tx<RepoRow[]>`select machine_id, project_id, checkout_machine_id, checkout_project_id from repos where n = ${n}`;
    const own = (machineId: string, projectId: string) => machineId === project.machineId && projectId === project.projectId;
    if (found && own(found.machine_id, found.project_id) && !own(found.checkout_machine_id, found.checkout_project_id)) return scopeOfRepo(tx, task.repoId);
  }
  return scopeOf(tx, project);
}

/** `projectsIn`'s projects as a query to join. */
const inScopeProjects = (tx: Tx, scope: WorkScope) => tx`
    select machine_id, project_id from work_projects where repo_key = ${scope.repoKey} and base = ${scope.base}
    union select machine_id, project_id from repos where repo_key = ${scope.repoKey} and base = ${scope.base}
      and not (checkout_machine_id = machine_id and checkout_project_id = project_id)`;

/** Every project whose work lands on the scope, in a stable order: by its own repo, or by another of its repos. */
export async function projectsIn(tx: Tx, scope: WorkScope): Promise<ProjectRef[]> {
  const rows = await tx<{ machine_id: string; project_id: string }[]>`${inScopeProjects(tx, scope)} order by machine_id, project_id`;
  return rows.map((r) => ({ machineId: r.machine_id, projectId: r.project_id }));
}

type OtherRepo = { repo_key: string | null; base: string | null };

/**
 * The live tasks whose work lands on the scope: of each of its projects (`projectsIn`), in that order, the newest
 * `limit` in `states`, newest first, and of those the ones on it, as `scopeOfTask` says for each. One statement,
 * however many projects and tasks there are.
 * Only what the asker sees: an agent is told of the work beside its own that its bot sees.
 */
export async function tasksIn(tx: Tx, scope: WorkScope, states: readonly string[], limit: number): Promise<Task[]> {
  const rows = await tx<{ data: Task; other: OtherRepo | null; own_key: string | null; own_base: string | null }[]>`
    select t.data, w.repo_key as own_key, w.base as own_base,
      -- The project's other repo the task is in, if it is in one.
      (select jsonb_build_object('repo_key', r.repo_key, 'base', r.base) from repos r
        where r.n = substring(t.data ->> 'repoId' from '^.([0-9]{1,18})')::bigint and r.machine_id = p.machine_id and r.project_id = p.project_id
          and not (r.checkout_machine_id = r.machine_id and r.checkout_project_id = r.project_id)) as other
    from (${inScopeProjects(tx, scope)}) p
    left join work_projects w on w.machine_id = p.machine_id and w.project_id = p.project_id
    cross join lateral (
      select n, data from tasks where machine_id = p.machine_id and project_id = p.project_id
        and state = any (string_to_array(${states.join(",")}, ',')) order by n desc limit ${limit}
    ) t
    order by p.machine_id, p.project_id, t.n desc`;
  return rows
    .filter(({ other, own_key, own_base }) => (other ? other.repo_key === scope.repoKey && other.base === scope.base : own_key === scope.repoKey && own_base === scope.base))
    .map((r) => r.data);
}

/**
 * The scope's projects' Changes not in `ended`, among each project's newest `limit`: by project, then newest first.
 * Only what the asker sees: an agent is told of the work beside its own that its bot sees.
 */
export async function changesIn(tx: Tx, scope: WorkScope, ended: readonly string[], limit: number): Promise<Change[]> {
  const rows = await tx<{ data: Change }[]>`
    select c.data from (${inScopeProjects(tx, scope)}) p
    cross join lateral (
      select n, state, data from changes where machine_id = p.machine_id and project_id = p.project_id order by n desc limit ${limit}
    ) c
    where c.state <> all (string_to_array(${ended.join(",")}, ','))
    order by p.machine_id, p.project_id, c.n desc`;
  return rows.map((r) => r.data);
}

/** The tasks of these ids, in any state, by id. */
export async function tasksOf(tx: Tx, ids: readonly string[]): Promise<Map<string, Task>> {
  const ns = [...new Set(ids)].flatMap((id) => (/^T[1-9][0-9]*$/.test(id) ? [Number(id.slice(1))] : []));
  if (ns.length === 0) return new Map();
  const rows = await tx<{ data: Task }[]>`select data from tasks where n = any (string_to_array(${ns.join(",")}, ',')::bigint[])`;
  return new Map(rows.map((r) => [r.data.taskId, r.data]));
}

/**
 * The bases the repo's projects land on, most recently bound first.
 * Only what the asker sees: a base is guessed from the bots of whoever asks.
 */
export async function basesOf(tx: Tx, repoKey: string): Promise<string[]> {
  const rows = await tx<{ base: string }[]>`select base from work_projects where repo_key = ${repoKey} group by base order by max(updated_ms) desc`;
  return rows.map((r) => r.base);
}

/** Whether some project's work lands on the repo. */
export const repoBound = async (tx: Tx, repoKey: string) => (await basesOf(tx, repoKey)).length > 0;

type LandingData = { sha: string; at: string; route: LandingRoute; prNumber?: number | null; prUrl?: string | null; subject: string; authorEmail?: string | null; taskId?: string | null; claimIds: string[] };

/**
 * The scope's landings outside the train from the last LANDINGS_SHOWN_MS, newest first, at most `limit`: what the
 * landing scanner wrote (hub/work/landings.ts `landingStore`). Either hub's rows read the same: an absent field may
 * be null.
 */
export async function outsideLandings(tx: Tx, scope: WorkScope, nowMs: number, limit: number): Promise<Landed[]> {
  const rows = await tx<{ data: LandingData }[]>`
    select data from landings where repo_key = ${scope.repoKey} and base = ${scope.base} and at_ms >= ${nowMs - LANDINGS_SHOWN_MS} and route <> 'train'
    order by at_ms desc, sha limit ${limit}`;
  return rows.map(({ data: l }) => {
    const pr = l.prUrl ?? (l.prNumber != null ? `#${l.prNumber}` : undefined);
    return {
      sha: l.sha,
      atMs: parseMs(l.at) ?? 0,
      route: l.route,
      ...(pr != null ? { pr } : {}),
      subject: l.subject,
      ...(l.authorEmail != null ? { authorEmail: l.authorEmail } : {}),
      covers: [...(l.taskId != null ? [l.taskId] : []), ...l.claimIds],
    };
  });
}

// ---- The landing scanner's rows (the hub's hub/work/store.ts `landing_watch` and `landings`), and what it kept in
// memory beside them.

/** How far a watched base has been read: its newest commit seen, and when the watch started. */
export type Watch = { lastSha: string; sinceMs: number };

export async function watch(tx: Tx, scope: WorkScope): Promise<Watch | undefined> {
  const [row] = await tx<{ last_sha: string; since_ms: string }[]>`select last_sha, since_ms from landing_watch where repo_key = ${scope.repoKey} and base = ${scope.base}`;
  return row ? { lastSha: row.last_sha, sinceMs: Number(row.since_ms) } : undefined;
}

/** Starts the watch at `lastSha`, or moves it there. */
export async function watchAt(tx: Tx, scope: WorkScope, lastSha: string, nowMs: number): Promise<void> {
  await tx`insert into landing_watch (repo_key, base, last_sha, since_ms) values (${scope.repoKey}, ${scope.base}, ${lastSha}, ${nowMs})
    on conflict (team_id, repo_key, base) do update set last_sha = excluded.last_sha`;
}

/** Starts the watch at `lastSha`, where the base was as its repo was added; one already on goes on from where it is. */
export async function startWatch(tx: Tx, scope: WorkScope, lastSha: string, nowMs: number): Promise<void> {
  await tx`insert into landing_watch (repo_key, base, last_sha, since_ms) values (${scope.repoKey}, ${scope.base}, ${lastSha}, ${nowMs})
    on conflict (team_id, repo_key, base) do nothing`;
}

/**
 * Starts the watch, at `lastSha`, of a base whose reads failed before a failed first read began one: when the first of
 * the projects failing since they were bound to it was, as nothing says when their reads began to fail.
 */
export async function watchFailing(tx: Tx, scope: WorkScope, lastSha: string): Promise<void> {
  await tx`insert into landing_watch (repo_key, base, last_sha, since_ms)
    select ${scope.repoKey}, ${scope.base}, ${lastSha}, min(w.updated_ms) from work_projects w
      where w.repo_key = ${scope.repoKey} and w.base = ${scope.base} and w.scan_failing and w.scan_failed_ms >= w.updated_ms and not ${inArchive(tx)}
      having count(*) > 0
    on conflict (team_id, repo_key, base) do nothing`;
}

/** Those of `shas` already recorded on the scope's base. */
export async function landed(tx: Tx, scope: WorkScope, shas: string[]): Promise<Set<string>> {
  if (shas.length === 0) return new Set();
  const rows = await tx<{ sha: string }[]>`
    select sha from landings where repo_key = ${scope.repoKey} and base = ${scope.base} and sha = any (string_to_array(${shas.join(",")}, ','))`;
  return new Set(rows.map((r) => r.sha));
}

/** Whether a commit with this rewrite key, or from this PR, already landed on the scope's base. */
export async function rewriteOf(tx: Tx, scope: WorkScope, rewriteKey: string, prNumber: number | undefined): Promise<boolean> {
  const rows = await tx`
    select 1 from landings where repo_key = ${scope.repoKey} and base = ${scope.base} and (rewrite_key = ${rewriteKey} or pr_number = ${prNumber ?? null})
    limit 1`;
  return rows.length > 0;
}

/**
 * Stores the landing with what a rebase keeps of its commit; false when the commit was already recorded on that base.
 * Its `data` is every field as the hub's `encodeLanding` writes it, an absent one as null, so either hub reads it.
 */
export async function insertLanding(tx: Tx, l: Landing, rewriteKey: string): Promise<boolean> {
  const data = {
    repoKey: l.repoKey,
    base: l.base,
    sha: l.sha,
    at: l.at,
    seenAt: l.seenAt,
    route: l.route,
    prNumber: l.prNumber ?? null,
    prUrl: l.prUrl ?? null,
    headBranch: l.headBranch ?? null,
    subject: l.subject,
    authorEmail: l.authorEmail ?? null,
    paths: l.paths,
    changeId: l.changeId ?? null,
    taskId: l.taskId ?? null,
    claimIds: l.claimIds,
  };
  const added = await tx`
    insert into landings (repo_key, base, sha, at_ms, route, pr_number, rewrite_key, data)
    values (${l.repoKey}, ${l.base}, ${l.sha}, ${parseMs(l.at) ?? 0}, ${l.route}, ${l.prNumber ?? null}, ${rewriteKey}, ${data}::jsonb)
    on conflict do nothing returning sha`;
  return added.length === 1;
}

/** The newest write task of one of `projects` on `branch`, in any state. */
export async function taskOnBranch(tx: Tx, projects: ProjectRef[], branch: string): Promise<Task | undefined> {
  for (const p of projects) {
    const [row] = await tx<{ data: Task }[]>`
      select data from tasks where machine_id = ${p.machineId} and project_id = ${p.projectId} and data ->> 'kind' = 'write' and data ->> 'branch' = ${branch}
      order by n desc limit 1`;
    if (row) return row.data;
  }
  return undefined;
}

/**
 * The scope's active claims, oldest first, each row locked until the transaction ends, in the order of their numbers
 * as a run of the work loop locks them (`lockActive`), so neither waits on the other with a claim in hand.
 */
export async function activeIn(tx: Tx, scope: WorkScope): Promise<Claim[]> {
  const rows = await tx<{ data: Claim }[]>`
    select data from work_claims where repo_key = ${scope.repoKey} and base = ${scope.base} and state = 'active' order by n for update`;
  return rows.map((r) => r.data);
}

/** A project's own checkout: where git runs for it. */
export type Root = { project: ProjectRef; root: string };

/** Why a base wasn't read that won't pass by itself (`fetchError`'s kinds): each is told, one that follows another too. */
const LASTING: string[] = ["gone", "no_app", "no_branch", "not_read", "no_ssh", "auth", "no_access", "refused"] satisfies FetchError["kind"][];
/** Those of them that nothing but a person's change ends, tried once an hour once told: the folder, the App's reach or the branch is gone, or the host isn't read. */
const WAITS: string[] = ["gone", "no_app", "no_branch", "not_read"] satisfies FetchError["kind"][];
/** The least time between two lines to a lead that its base can't be read, and between two tries of one that `WAITS`. */
const OUTAGE_GAP_MS = 3_600_000;

/**
 * Whether every bot that works in the project's folder (`w`'s row) is in the archive: its base is left unread, its watch
 * where it is, until one is taken out. A folder bots hold as a repo they added is theirs, whether or not the bot it once
 * was is in the archive; any other is its own bot's.
 */
const inArchive = (tx: Tx) => tx`coalesce(
  (select bool_and(s.archived_ms is not null) from repos r left join project_settings s on s.team_id = r.team_id and s.machine_id = r.machine_id and s.project_id = r.project_id
    where r.checkout_machine_id = w.machine_id and r.checkout_project_id = w.project_id and not (r.machine_id = w.machine_id and r.project_id = w.project_id)),
  exists (select 1 from project_settings s where s.machine_id = w.machine_id and s.project_id = w.project_id and s.archived_ms is not null))`;

/**
 * The projects whose own work lands on the scope and which aren't in the archive, with their roots as their nodes last
 * said, in a stable order: those on fleetd's own computers last, as no machine there has a checkout. One that waits for
 * a person (`WAITS`) is left out for OUTAGE_GAP_MS after each try.
 */
export async function rootsIn(tx: Tx, scope: WorkScope, nowMs: number): Promise<Root[]> {
  const rows = await tx<{ machine_id: string; project_id: string; root: string | null }[]>`
    select w.machine_id, w.project_id, p.data ->> 'workspaceRoot' as root from work_projects w
      join projects p on p.machine_id = w.machine_id and p.project_id = w.project_id
    where w.repo_key = ${scope.repoKey} and w.base = ${scope.base} and not ${inArchive(tx)}
      and not (w.scan_failing and w.scan_why = any (string_to_array(${WAITS.join(",")}, ',')) and w.scan_failed_ms > ${nowMs - OUTAGE_GAP_MS})
    order by w.machine_id = ${RUNNER_ID}, w.machine_id, w.project_id`;
  return rows.flatMap((r) => (r.root ? [{ project: { machineId: r.machine_id, projectId: r.project_id }, root: r.root }] : []));
}

/** The machine's projects, with their roots, in a stable order. */
export async function rootsOn(tx: Tx, machineId: string): Promise<Root[]> {
  const rows = await tx<{ project_id: string; root: string | null }[]>`
    select project_id, data ->> 'workspaceRoot' as root from projects where machine_id = ${machineId} order by project_id`;
  return rows.flatMap((r) => (r.root ? [{ project: { machineId, projectId: r.project_id }, root: r.root }] : []));
}

/** The machine's projects whose work lands somewhere, each with its scope and its root, in a stable order. */
export async function boundOn(tx: Tx, machineId: string): Promise<(Root & { scope: WorkScope })[]> {
  const rows = await tx<{ project_id: string; repo_key: string; base: string; root: string | null }[]>`
    select w.project_id, w.repo_key, w.base, p.data ->> 'workspaceRoot' as root from work_projects w
      join projects p on p.machine_id = w.machine_id and p.project_id = w.project_id
    where w.machine_id = ${machineId}
    order by w.repo_key, w.base, w.project_id`;
  return rows.flatMap((r) => (r.root ? [{ project: { machineId, projectId: r.project_id }, root: r.root, scope: { repoKey: r.repo_key, base: r.base } }] : []));
}

/** The project's root as its node last said; undefined for a project not known. */
export async function rootOf(tx: Tx, project: ProjectRef): Promise<string | undefined> {
  const [row] = await tx<{ root: string | null }[]>`
    select data ->> 'workspaceRoot' as root from projects where machine_id = ${project.machineId} and project_id = ${project.projectId}`;
  return row?.root ?? undefined;
}

/** Forgets the repo and base the project's work landed on: its origin went away. */
export async function unbind(tx: Tx, project: ProjectRef): Promise<void> {
  await tx`delete from work_projects where machine_id = ${project.machineId} and project_id = ${project.projectId}`;
}

/** Every scope the own work of some project that isn't in the archive lands on. */
export async function scopes(tx: Tx): Promise<WorkScope[]> {
  return scopesOf(await tx<ScopeRow[]>`select distinct repo_key, base from work_projects w where not ${inArchive(tx)} order by repo_key, base`);
}

/** The scopes the machine's projects' work lands on, but for those in the archive. */
export async function scopesOn(tx: Tx, machineId: string): Promise<WorkScope[]> {
  return scopesOf(await tx<ScopeRow[]>`select distinct repo_key, base from work_projects w where machine_id = ${machineId} and not ${inArchive(tx)} order by repo_key, base`);
}

const scopesOf = (rows: ScopeRow[]) => rows.flatMap((r) => scopeRow(r) ?? []);

/**
 * The bots at work in the project's folder that aren't in the archive: those that hold it as a repo they added, or,
 * where none holds it, the project itself.
 */
async function botsIn(tx: Tx, project: ProjectRef): Promise<ProjectRef[]> {
  const holders = (await repos.holders(tx, project)).map((held) => held.project);
  const bots: ProjectRef[] = [];
  for (const bot of holders.length > 0 ? holders : [project]) {
    if ((await tx`select 1 from project_settings where machine_id = ${bot.machineId} and project_id = ${bot.projectId} and archived_ms is not null`).length === 0) bots.push(bot);
  }
  return bots;
}

export const botKey = (bot: ProjectRef): string => `${bot.machineId}/${bot.projectId}`;

/**
 * Notes why the scanner can't read the project's base, and answers the bots whose leads are to be told: each at work in
 * its folder (`botsIn`) once per outage (`scan_failing`; `scan_told`: who was), whatever the reason is by then. `before`:
 * the `LASTING` reason told, for bots that come to it while a passing trouble hides it: they hear of both. An outage
 * is told as soon as OUTAGE_GAP_MS has passed since the last one was (`scan_failed_ms`), so one that begins right after
 * another waits for its turn, and is never passed over; a `LASTING` reason other than the one told (`scan_why`) is a new
 * one. For a told reason that `WAITS`, `scan_failed_ms` is when it was last tried: a passing trouble in between leaves
 * both where they are. None for a project no longer bound.
 */
export async function scanFailed(tx: Tx, project: ProjectRef, { kind }: FetchError, nowMs: number): Promise<{ bots: ProjectRef[]; before?: FetchError["kind"] }> {
  const [before] = await tx<{ told: string | null; failing: boolean; why: FetchError["kind"] | null; who: string | null }[]>`
    select scan_failed_ms as told, scan_failing as failing, scan_why as why, scan_told as who from work_projects
    where machine_id = ${project.machineId} and project_id = ${project.projectId} for update`;
  if (!before) return { bots: [] };
  const news = !before.failing || (LASTING.includes(kind) && before.why !== kind);
  if (news && before.told !== null && nowMs - Number(before.told) < OUTAGE_GAP_MS) return { bots: [] };
  if (news || WAITS.includes(kind)) await tx`update work_projects set scan_failing = true, scan_why = ${kind}, scan_failed_ms = ${nowMs} where machine_id = ${project.machineId} and project_id = ${project.projectId}`;
  const heard = news ? [] : (before.who ?? botKey(project)).split("\n");
  const bots = (await botsIn(tx, project)).filter((bot) => !heard.includes(botKey(bot)));
  if (news || bots.length > 0) await tx`update work_projects set scan_told = ${[...heard, ...bots.map(botKey)].join("\n")} where machine_id = ${project.machineId} and project_id = ${project.projectId}`;
  return !news && before.why && before.why !== kind && LASTING.includes(before.why) ? { bots, before: before.why } : { bots };
}

/** The scanner read the project's base. */
export async function scanOk(tx: Tx, project: ProjectRef): Promise<void> {
  await tx`update work_projects set scan_failing = false where machine_id = ${project.machineId} and project_id = ${project.projectId} and scan_failing`;
}

/** The landing scanner's job kind, one per scope (./landings.ts). */
export const SCAN_JOB = "tasks.scan";

/**
 * Queues the scope's scan, due in `dueInSeconds`, unless one is queued or under way (its job still exists), under the
 * scope's row lock; the job's id, or undefined when one was queued already.
 */
export async function queueScan(tx: Tx, scope: WorkScope, dueInSeconds = 0): Promise<string | undefined> {
  await lockScope(tx, scope);
  const [row] = await tx<{ live: boolean }[]>`
    select exists (select 1 from jobs where job_id = s.scan_job) as live from work_scopes s where repo_key = ${scope.repoKey} and base = ${scope.base}`;
  if (row?.live) return undefined;
  const jobId = await addJob(tx, SCAN_JOB, scope, dueInSeconds);
  const set = await tx`update work_scopes set scan_job = ${jobId} where repo_key = ${scope.repoKey} and base = ${scope.base} returning 1`;
  if (set.length !== 1) throw new Error(`the scope's row went before its scan was queued: ${scope.repoKey} ${scope.base}`);
  return jobId;
}

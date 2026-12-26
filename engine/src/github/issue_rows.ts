// Issues as orders' rows (`issue_orders`, the hub's hub/issues index.ts `get`, `put`, `byWorkstream`, `watched`), and
// what the webhook and the train ask of them: which bot watches a repo, a delivery queued for it, the `Fixes` lines a
// batch's squash carries, and the jobs a PR of an issue's order queues as it joins the train and as it lands. Only
// the area's frame is imported here, so the train reads it without loading ./issues.ts's orders and leads.
import { isGitHubRepo, repoKeyOf } from "fleetd/shared/git_host";
import type { Change, ProjectRef } from "fleetd/contracts";
import { fixesLine, type IssueEvent, type IssueRow } from "fleetd/hub/issues/rules";
import { addJob, type Service, type Tx } from "../area.ts";

/** One delivery about an issue (./issues.ts `issueJob`): a labelling or a close. */
export const ISSUE_JOB = "github.issue";
/** The comment that the issue's order started, owed until it is on the issue or the order closed. */
export const STARTED_JOB = "github.issue_started";
/** A PR of an issue's order joined the train: its description gets the `Fixes` line it lacks. */
export const FIXES_JOB = "github.issue_fixes";
/** A PR of an issue's order landed: the issue's comment for it. */
export const LANDED_JOB = "github.issue_landed";

/** The most of an issue's body a delivery keeps: the order's text quotes far less (rules.ts ORDER_CHARS). */
const BODY_KEPT = 8000;

/** `owner/name` as GitHub names a repository: what a path to it may hold. */
export const isRepo = isGitHubRepo;

export type Kept = { repo: string; number: number; projectRef: ProjectRef; row: IssueRow };
type Row = { repo: string; number: string; machine_id: string; project_id: string; data: IssueRow };

const kept = (row: Row): Kept => ({ repo: row.repo, number: Number(row.number), projectRef: { machineId: row.machine_id, projectId: row.project_id }, row: row.data });

/** The issue's row; `lock` holds it until commit, for a write that reads it first. */
export async function get(tx: Tx, repo: string, n: number, lock = false): Promise<Kept | undefined> {
  const [row] = await (lock
    ? tx<Row[]>`select repo, number, machine_id, project_id, data from issue_orders where repo = ${repo} and number = ${n} for update`
    : tx<Row[]>`select repo, number, machine_id, project_id, data from issue_orders where repo = ${repo} and number = ${n}`);
  return row ? kept(row) : undefined;
}

export async function put(tx: Tx, k: Kept): Promise<void> {
  await tx`insert into issue_orders (repo, number, machine_id, project_id, workstream_id, data)
    values (${k.repo}, ${k.number}, ${k.projectRef.machineId}, ${k.projectRef.projectId}, ${k.row.workstreamId ?? null}, ${k.row}::jsonb)
    on conflict (team_id, repo, number) do update set machine_id = excluded.machine_id, project_id = excluded.project_id,
      workstream_id = excluded.workstream_id, data = excluded.data`;
}

/** The issue whose order `workstreamId` is, while it is one. */
export async function ofOrder(tx: Tx, workstreamId: string): Promise<Kept | undefined> {
  const [row] = await tx<Row[]>`select repo, number, machine_id, project_id, data from issue_orders where workstream_id = ${workstreamId} limit 1`;
  const k = row ? kept(row) : undefined;
  return k?.row.state === "order" ? k : undefined;
}

/**
 * The bot an issue in `repo` (`owner/name`) goes to, or undefined when none watches it: one of the team's bots with
 * the repo on GitHub, its switch on and not archived, the one whose own directory is the repo first. Never a checkout
 * another bot holds as one of its repos: that project is hidden (no person sees it in the sidebar, as projects_list's
 * `shown`), and its holder, the bot people use, takes the issue.
 */
export async function botFor(tx: Tx, repo: string): Promise<ProjectRef | undefined> {
  const [row] = await tx<{ machine_id: string; project_id: string }[]>`
    select r.machine_id, r.project_id from repos r
    join projects p on p.machine_id = r.machine_id and p.project_id = r.project_id
    left join project_settings s on s.machine_id = r.machine_id and s.project_id = r.project_id
    where lower(r.repo_key) = ${repoKeyOf(repo.toLowerCase())} and s.issue_orders is distinct from 0 and s.archived_ms is null
      and not exists (select 1 from repos h where h.checkout_machine_id = r.machine_id and h.checkout_project_id = r.project_id
        and not (h.machine_id = r.machine_id and h.project_id = r.project_id))
    order by (r.checkout_machine_id = r.machine_id and r.checkout_project_id = r.project_id) desc, r.n
    limit 1`;
  return row ? { machineId: row.machine_id, projectId: row.project_id } : undefined;
}

/** A delivery's labelling no team took: queued in one watching team, which tells the issue how to connect GitHub. */
export type Unlinked = { unlinked: true };

/**
 * When the team's person who connected the GitHub account `userId` to fleetd (Settings › Account › GitHub) joined the
 * team, or undefined when none of its people has. By GitHub's numeric id, which a rename of the login keeps.
 */
export async function connectedSince(tx: Tx, userId: number): Promise<number | undefined> {
  const [row] = await tx<{ since: string | null }[]>`
    select min(p.created_ms) as since from github_accounts a join people p on p.person_id = a.person_id
    where (a.data ->> 'userId')::bigint = ${userId} and coalesce((a.data ->> 'lapsed')::boolean, false) = false and p.removed_ms is null`;
  return row?.since === null || row?.since === undefined ? undefined : Number(row.since);
}

/**
 * A signed delivery, for the teams that bound its installation (`teams`), from the GitHub user `senderId` (the
 * delivery's `sender.id`). A close goes to each team with a bot watching the repo: only one with an order acts on it.
 * A labelling goes to one team only, so one issue opens one order at most: of the watching teams where the labeller's
 * GitHub account is connected to one of the team's people, the one that person joined first (the team's id after
 * that), so a person's issue becomes their own team's order and never another's that shares the installation. A bot's
 * labelling, or one no team takes, goes to the first watching team: it leaves a bot's, and tells a person no team has
 * how to connect GitHub (`unlinked`). What it queued, by team.
 */
export async function deliver(service: Service, teams: readonly string[], event: IssueEvent, senderId?: number): Promise<Map<string, "taken" | "unlinked">> {
  const out = new Map<string, "taken" | "unlinked">();
  if (!isRepo(event.issue.repo)) return out;
  const body = [...event.issue.body];
  const issue = body.length > BODY_KEPT ? { ...event.issue, body: body.slice(0, BODY_KEPT).join("") } : event.issue;
  const kept = { ...event, issue };
  const watching: { team: string; since?: number }[] = [];
  for (const team of [...teams].sort()) {
    const seen = await service.db.transaction(team, async (tx) => {
      if (!(await botFor(tx, issue.repo))) return undefined;
      if (event.kind === "closed") await addJob(tx, ISSUE_JOB, kept);
      const person = event.kind === "labelled" && !event.labelling.actorIsBot && senderId !== undefined;
      return { team, ...(person ? { since: await connectedSince(tx, senderId) } : {}) };
    });
    if (seen) watching.push(seen.since === undefined ? { team } : { team, since: seen.since });
  }
  if (event.kind === "closed") {
    for (const w of watching) out.set(w.team, "taken");
    return out;
  }
  const own = watching.filter((w) => w.since !== undefined).sort((x, y) => (x.since as number) - (y.since as number) || (x.team < y.team ? -1 : 1))[0];
  const to = own ?? watching[0];
  if (!to) return out;
  const unlinked = own === undefined && !event.labelling.actorIsBot;
  await service.db.transaction(to.team, (tx) => addJob(tx, ISSUE_JOB, unlinked ? ({ ...kept, unlinked: true } satisfies IssueEvent & Unlinked) : kept));
  out.set(to.team, unlinked ? "unlinked" : "taken");
  return out;
}

/** The `Fixes` lines of the Changes whose orders are issues', once each, for the squash that lands them. */
export async function fixesOf(tx: Tx, changes: readonly Change[]): Promise<string[]> {
  const out: string[] = [];
  for (const c of changes) {
    const k = await ofOrder(tx, c.workstreamId);
    const line = k ? fixesLine(k, c.repo) : undefined;
    if (line !== undefined && !out.includes(line)) out.push(line);
  }
  return out;
}

/** What a landed PR's comment names (the hub's `pr.merged` event's data). */
export type Landed = { workstreamId: string; repo: string; prNumber: number; mergedSha?: string; batchPr?: number };

/** A Change joined the train: when its order is an issue's, its PR's description gets the `Fixes` line. */
export async function queued(tx: Tx, change: Pick<Change, "workstreamId" | "repo" | "prNumber">): Promise<void> {
  if (await ofOrder(tx, change.workstreamId)) await addJob(tx, FIXES_JOB, { workstreamId: change.workstreamId, repo: change.repo, prNumber: change.prNumber });
}

/** A Change landed: when its order is an issue's, the issue's comment for it. */
export async function landed(tx: Tx, data: Landed): Promise<void> {
  if (await ofOrder(tx, data.workstreamId)) await addJob(tx, LANDED_JOB, data);
}

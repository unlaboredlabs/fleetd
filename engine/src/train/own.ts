// The changes that land without a pull request, as rows (`own_changes`): what a git host keeps of a pull request, kept
// here for one that has none. The train's own row of it (`changes`, ./records.ts) is the same as a pull request's and
// names it by its number (`ownNumber`, fleetd/shared/git_host). Every function runs in the caller's transaction as the
// team; a repo is stored lowercased, as the train has it.
import { ToolError } from "fleetd/shared/errors";
import { changeLabel, isOwn, ownNumber } from "fleetd/shared/git_host";
import { next, type Tx } from "../area.ts";
import { openFor } from "./records.ts";

export type OwnChange = {
  repo: string;
  number: number;
  branch: string;
  base: string;
  title: string;
  body: string;
  taskId?: string;
  draft: boolean;
  labels: string[];
  hostMarker?: string;
  hostPr?: number;
  hostClosed?: boolean;
  hostMergedBy?: { login: string; type?: string };
  hostHold?: boolean;
  /** The branch's newest commit seen that wasn't on the base yet. */
  tip?: string;
  /** The commit that would land: `tip`, the branch's, as one commit on `base`, the base branch's. */
  landing?: { sha: string; tip: string; base: string };
  /** Every commit the base was asked to move to. */
  tried: string[];
  /** Its commit on the base. */
  landedSha?: string;
  createdMs: number;
  /** When it landed or was withdrawn. */
  closedMs?: number;
};
type Row = {
  repo: string; number: string; branch: string; base: string; title: string; body: string; task_id: string | null; draft: boolean; labels: string[];
  host_merged_by: OwnChange["hostMergedBy"] | null;
  host_marker: string | null; host_pr: string | null; host_closed: boolean; host_hold: boolean;
  tip: string | null; landing_sha: string | null; landing_base: string | null; tried: string[]; landed_sha: string | null; created_ms: string; closed_ms: string | null;
};

const columns = (tx: Tx) => tx`repo, number, branch, base, title, body, task_id, draft, labels,
  host_marker, host_pr, host_closed, host_hold, host_merged_by, tip, landing_sha, landing_base, tried, landed_sha, created_ms, closed_ms`;

const read = (r: Row): OwnChange => ({
  repo: r.repo,
  number: Number(r.number),
  branch: r.branch,
  base: r.base,
  title: r.title,
  body: r.body,
  ...(r.task_id !== null ? { taskId: r.task_id } : {}),
  draft: r.draft,
  labels: r.labels,
  ...(r.host_marker && { hostMarker: r.host_marker }),
  ...(r.host_pr && { hostPr: Number(r.host_pr) }),
  ...(r.host_merged_by && { hostMergedBy: r.host_merged_by }),
  ...(r.host_closed && { hostClosed: true }),
  ...(r.host_hold && { hostHold: true }),
  ...(r.tip !== null ? { tip: r.tip } : {}),
  ...(r.landing_sha !== null ? { landing: { sha: r.landing_sha, tip: r.tip!, base: r.landing_base! } } : {}),
  tried: r.tried,
  ...(r.landed_sha !== null ? { landedSha: r.landed_sha } : {}),
  createdMs: Number(r.created_ms),
  ...(r.closed_ms !== null ? { closedMs: Number(r.closed_ms) } : {}),
});

/**
 * Only a landing frees a branch for a new number. Handed in again, a withdrawn change reopens with its holds
 * and previous attempts on the same base intact. Its landing branch was deleted, so the train has to prepare it again.
 */
export async function handIn(tx: Tx, given: Pick<OwnChange, "repo" | "branch" | "base" | "title" | "body" | "taskId" | "draft">, nowMs: number): Promise<{ change: OwnChange; made: boolean }> {
  const repo = given.repo.toLowerCase();
  let existing = await unlanded(tx, repo, given.branch);
  // Two first hand-ins can race. Once we hold the counter lock we see the other's insert if it got there first.
  if (!existing) {
    const number = ownNumber(await next(tx, `own_changes:${repo}`));
    existing = await unlanded(tx, repo, given.branch);
    if (!existing) {
      const [row] = await tx<Row[]>`
        insert into own_changes (repo, number, branch, base, title, body, task_id, draft, created_ms)
        values (${repo}, ${number}, ${given.branch}, ${given.base}, ${given.title}, ${given.body}, ${given.taskId ?? null}, ${given.draft}, ${nowMs}) returning ${columns(tx)}`;
      return { change: read(row!), made: true };
    }
  }
  if (given.taskId !== existing.taskId) throw new ToolError("forbidden", "That branch belongs to another writer.");
  if (existing.closedMs !== undefined) {
    await tx`update own_changes set closed_ms = null, landing_sha = null, landing_base = null
      where repo = ${repo} and number = ${existing.number}`;
  }
  return { change: await edit(tx, repo, existing.number, given), made: false };
}

export async function get(tx: Tx, repo: string, number: number): Promise<OwnChange | undefined> {
  const [row] = await tx<Row[]>`select ${columns(tx)} from own_changes where repo = ${repo.toLowerCase()} and number = ${number}`;
  return row && read(row);
}

export async function pendingHostPr(tx: Tx, repo: string, marker: string): Promise<OwnChange | undefined> {
  const [row] = await tx<Row[]>`select ${columns(tx)} from own_changes where repo = ${repo.toLowerCase()} and host_marker::text = ${marker} and host_pr is null`;
  return row && read(row);
}

/** A GitHub draft is another address for the same change. */
export async function canonical(tx: Tx, repo: string, number: number): Promise<number> {
  if (isOwn(number)) return number;
  const [row] = await tx`select number from own_changes where repo = ${repo.toLowerCase()} and host_pr = ${number}`;
  return row ? Number(row.number) : number;
}

export async function drafts(tx: Tx, repo: string): Promise<Map<number, number>> {
  const links = await tx<{ number: string; host_pr: string }[]>`select number, host_pr from own_changes where repo = ${repo.toLowerCase()} and host_pr is not null`;
  return new Map(links.map((r) => [Number(r.number), Number(r.host_pr)]));
}

/** The repo's open ones, newest first. */
export async function open(tx: Tx, repo: string): Promise<OwnChange[]> {
  return (await tx<Row[]>`select ${columns(tx)} from own_changes where repo = ${repo.toLowerCase()} and closed_ms is null order by number desc`).map(read);
}

/** The newest hundred that were made or ended last, open or not, the latest first. */
export async function recent(tx: Tx, repo: string): Promise<OwnChange[]> {
  return (await tx<Row[]>`select ${columns(tx)} from own_changes where repo = ${repo.toLowerCase()} order by coalesce(closed_ms, created_ms) desc, number desc limit 100`).map(read);
}

async function unlanded(tx: Tx, repo: string, branch: string): Promise<OwnChange | undefined> {
  const [row] = await tx<Row[]>`select ${columns(tx)} from own_changes where repo = ${repo} and branch = ${branch} and landed_sha is null for update`;
  return row && read(row);
}

/** Those from the branch, open or not, newest first. */
export async function from(tx: Tx, repo: string, branch: string): Promise<OwnChange[]> {
  return (await tx<Row[]>`select ${columns(tx)} from own_changes where repo = ${repo.toLowerCase()} and branch = ${branch} order by number desc`).map(read);
}

const found = (row: Row | undefined, repo: string, number: number): OwnChange => {
  if (!row) throw new Error(`${repo} has no open change ${changeLabel(number)}`);
  return read(row);
};

/** Changes what is given of an open one, and nothing of one that ended. */
export async function edit(tx: Tx, repo: string, number: number, to: Partial<Pick<OwnChange, "title" | "body" | "base" | "draft">>): Promise<OwnChange> {
  // The known tip and attempted landings only prove a merge on the original base.
  // Serialize with trying() so we never discard an advance that GitHub could still accept.
  let retarget = false;
  if (to.base !== undefined) {
    const [current] = await tx`select base from own_changes where repo = ${repo.toLowerCase()} and number = ${number} for update`;
    retarget = current?.base !== to.base;
    if (retarget && (await pending(tx, repo, number)).length) {
      throw new ToolError("invalid", "This change may already have landed. Wait for confirmation before changing its base.");
    }
  }
  const [row] = await tx<Row[]>`
    update own_changes set
      tip = case when ${retarget} then null else tip end,
      tried = case when ${retarget} then '{}' else tried end,
      landing_sha = case when ${retarget} then null else landing_sha end,
      landing_base = case when ${retarget} then null else landing_base end,
      title = coalesce(${to.title ?? null}, title), body = coalesce(${to.body ?? null}, body), base = coalesce(${to.base ?? null}, base), draft = coalesce(${to.draft ?? null}, draft)
    where repo = ${repo.toLowerCase()} and number = ${number} and closed_ms is null returning ${columns(tx)}`;
  return found(row, repo, number);
}

/** Puts the label on it, or takes it off. */
export async function label(tx: Tx, repo: string, number: number, name: string, on: boolean): Promise<void> {
  await tx`
    update own_changes set labels = case when ${on} then array_append(array_remove(labels, ${name}), ${name}) else array_remove(labels, ${name}) end
    where repo = ${repo.toLowerCase()} and number = ${number}`;
}

/** The branch has a new commit: the one made of an earlier commit no longer lands. */
export async function pushed(tx: Tx, repo: string, number: number, tip: string): Promise<void> {
  await tx`
    update own_changes set tip = ${tip}, landing_sha = null, landing_base = null
    where repo = ${repo.toLowerCase()} and number = ${number} and closed_ms is null and tip is distinct from ${tip}`;
}

/** A push or a retarget while the commit was being made invalidates it. */
export async function landing(tx: Tx, repo: string, number: number, baseBranch: string, made: NonNullable<OwnChange["landing"]>): Promise<OwnChange> {
  const [row] = await tx<Row[]>`
    update own_changes set landing_sha = ${made.sha}, landing_base = ${made.base}
    where repo = ${repo.toLowerCase()} and number = ${number} and closed_ms is null and base = ${baseBranch} and tip = ${made.tip} returning ${columns(tx)}`;
  if (!row) throw new Error(`${repo} ${changeLabel(number)} changed or closed while preparing its landing`);
  return read(row);
}

/** The same guard on the Merge button, its press, and the final write. */
export async function openThread(tx: Tx, repo: string, number: number): Promise<boolean> {
  return isOwn(number) && (await tx`select 1 from change_threads where repo = ${repo.toLowerCase()} and number = ${number}
    and data #> '{comments,0,by,person}' is not null and data -> 'resolved' is null limit 1`).length > 0;
}

/**
 * Before the base is asked to move to `sha`: written down, or undefined when that is not to happen, as the change ended,
 * is a draft, carries one of the labels in `unless`, or is to land as another commit.
 */
export async function trying(tx: Tx, repo: string, number: number, sha: string, unless: string[]): Promise<OwnChange | undefined> {
  // Lock first so the next statement sees any thread that arrived during checks.
  await tx`select 1 from own_changes where repo = ${repo.toLowerCase()} and number = ${number} for update`;
  if (await openThread(tx, repo, number)) return;
  const [row] = await tx<Row[]>`
    update own_changes set tried = case when ${sha} = any(tried) then tried else array_append(tried, ${sha}) end
    where repo = ${repo.toLowerCase()} and number = ${number} and closed_ms is null and not draft and not host_hold and (host_marker is null or host_pr is not null) and landing_sha = ${sha}
      and not exists (select 1 from unnest(labels) l where l in (select jsonb_array_elements_text(${JSON.stringify(unless)}::text::jsonb)))
    returning ${columns(tx)}`;
  return row && read(row);
}

const landKey = (repo: string, number: number) => `land:${repo.toLowerCase()}:${number}`;

/** A lease can expire while GitHub still has the request. A retry's refusal settles only that retry. */
export async function advancing(tx: Tx, change: OwnChange, attempt: string, now: number): Promise<void> {
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
    values (${landKey(change.repo, change.number)}, ${attempt}, ${change.repo}, ${change.landing!.base}, ${now}, ${change.base})`;
  // tried also tracks refused commits so we can detect an owner putting one on main.
  // Only an outstanding write for this attempt can prove a recovered train landing.
  const current = await openFor(tx, change.repo, change.number);
  if (current) await tx`update train_waits set state = jsonb_set(state::jsonb, '{attempt,advance}', to_jsonb(${attempt}::text))::text
    where change_id = ${current.changeId} and kind = 'change_checks' and head = ${change.landing!.sha}`;
}

export async function refused(tx: Tx, repo: string, number: number, attempt: string): Promise<void> {
  await tx`delete from train_waits where change_id = ${landKey(repo, number)} and kind = ${attempt}`;
  const current = await openFor(tx, repo, number);
  if (current) await tx`update train_waits set state = (state::jsonb #- '{attempt,advance}')::text
    where change_id = ${current.changeId} and kind = 'change_checks' and state::jsonb #>> '{attempt,advance}' = ${attempt}`;
}

export async function pending(tx: Tx, repo: string, number: number) {
  return await tx<{ kind: string; head: string; state: string }[]>`select kind, head, state from train_waits
    where change_id = ${landKey(repo, number)} and kind like 'advance:%'`;
}

/** Serialize the stop with trying, even if a lease expired during the git reads. */
export async function canStop(tx: Tx, repo: string, number: number): Promise<boolean> {
  const [row] = await tx`select landed_sha from own_changes where repo = ${repo.toLowerCase()} and number = ${number} for update`;
  if (row?.landed_sha !== null) return false;
  return (await pending(tx, repo, number)).length === 0;
}

/** Only the first observer of a landing can have a draft to close. */
export async function landed(tx: Tx, repo: string, number: number, sha: string, nowMs: number): Promise<boolean> {
  const [row] = await tx`update own_changes set landed_sha = ${sha}, closed_ms = ${nowMs}
    where repo = ${repo.toLowerCase()} and number = ${number} and landed_sha is null
    returning (host_pr is not null or host_marker is not null) and not host_closed as close_draft`;
  await tx`delete from train_waits where change_id = ${landKey(repo, number)} and kind like 'advance:%'`;
  return row?.close_draft === true;
}

export async function withdraw(tx: Tx, repo: string, number: number, nowMs: number): Promise<void> {
  await tx`update own_changes set closed_ms = ${nowMs} where repo = ${repo.toLowerCase()} and number = ${number} and closed_ms is null`;
}

/** What may be on this change's temporary landing ref. Keep both sides of a pending push across a crash. */
export async function landRef(tx: Tx, repo: string, number: number, before: string | undefined, next: string | undefined, now: number): Promise<void> {
  const key = landKey(repo, number);
  if (before) {
    const [known] = await tx`select 1 from train_waits where change_id = ${key} and kind = 'land_ref' and (head = ${before} or state = ${before})`;
    if (!known) throw new Error(`The landing branch for ${changeLabel(number)} in ${repo} is already in use`);
  }
  if (next) {
    await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
      values (${key}, 'land_ref', ${repo.toLowerCase()}, ${next}, ${now}, ${before ?? ""})
      on conflict (team_id, change_id, kind) do update set head = excluded.head, state = excluded.state, since_ms = excluded.since_ms`;
  }
}

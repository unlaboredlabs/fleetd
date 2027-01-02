// Changes and trains as rows (the hub's hub/train/records.ts): `changes` and `trains`, a Change whole in
// `data`, its state and its repo (lowercased) as columns. Every function runs in the caller's transaction as the
// team, so it sees the team's Changes and no other's.
//
// What the hub leans on that an instance doesn't have: its one write transaction, which numbers a Change and puts
// it at the back of its repo's train before anything else is written. Here a Change takes the team's next number
// (`changes`, locked until commit) and the repo's next train order in the same transaction, behind the enqueue's
// lock (src/train/locks.ts).
//
// The hub's states and their rules are its own (`fleetd/hub/train/states`); the class that reads and writes them is
// SQLite, so the reads are these functions.
import type { Change, ChangeId, ChangeState, ProjectRef, TrainState } from "fleetd/contracts";
import { heldFor, waitsForPerson } from "fleetd/hub/train/notes";
import { errorText, HEAD_STATES, isDraft, type ListFilter, QUEUED_STATES, READY_TO_MERGE, TERMINAL_STATES, type TrainRow, WAIT_PERSON } from "fleetd/hub/train/states";
import { parsePrUrl } from "fleetd/shared/git_host";
import type { RevertOf } from "fleetd/hub/reviews/rules";
import { TRAIN_CONTEXT } from "fleetd/hub/train/text";
import { prKey } from "fleetd/hub/reviews/verdict_input";
import { next, type Tx } from "../area.ts";
import { together } from "../db.ts";
import { forEveryBot } from "../hidden.ts";

export { parsePrUrl };
export { DRAFT, errorText, HEAD_STATES, isDraft, type ListFilter, QUEUED_STATES, TERMINAL_STATES, type TrainRow } from "fleetd/hub/train/states";

/** The `train_waits` kind that keeps which head of a held PR its author heard is red. */
export const PERSON_RED_WAIT = "person_red";

const numberOf = (changeId: ChangeId) => Number.parseInt(changeId.slice(1), 10) || 0;
const terminal = (state: string) => (TERMINAL_STATES as string[]).includes(state);

/** The hub's ReadRequirements. A failed read leaves that source out, a successful empty one clears it. */
type Requirements = {
  classicChecks?: string[];
  ruleChecks?: string[];
  workflows?: string[];
  gates?: { ruled: boolean; runs: { path: string; repository_id?: number }[]; scans: string[]; quality?: "on" | "off" };
};

/** Merge in Postgres so two instances updating different sources cannot erase one another's answers. */
export async function keepRequirements(tx: Tx, repo: string, base: string, read: Requirements): Promise<Requirements> {
  const key = repo.toLowerCase();
  const [row] = Object.keys(read).length
    ? await tx<{ config: string }[]>`insert into train_base_configs (repo, base, config) values (${key}, ${base}, ${JSON.stringify(read)})
        on conflict (team_id, repo, base) do update set config = (coalesce(train_base_configs.config::jsonb, '{}') || excluded.config::jsonb)::text
        returning config`
    : await tx<{ config: string | null }[]>`select config from train_base_configs where repo = ${key} and base = ${base}`;
  return row?.config ? JSON.parse(row.config) : {};
}

/** Saved requirements can rule out a no-CI prompt, never authorize one. A workflow name alone says nothing about its triggers. */
export async function knownCi(tx: Tx, repo: string, base: string): Promise<boolean> {
  const [row] = await tx<{ config: Requirements | null; settings: { fastChecks?: string[] } | null }[]>`
    select config::jsonb, settings::jsonb from train_base_configs where repo = ${repo.toLowerCase()} and base = ${base}`;
  const config = row?.config;
  return !!row?.settings?.fastChecks?.length || !!config?.gates?.ruled ||
    [...(config?.classicChecks ?? []), ...(config?.ruleChecks ?? [])].some((name) => name !== TRAIN_CONTEXT);
}

export const openOrderTasks = (tx: Tx) => tx`
  with open_orders as materialized (select 'W' || n as id from workstreams where state = 'open')
  select task.n, task.machine_id, task.project_id, task.workstream_id, task.state, task.thread_id, task.asked_ms, task.data
  from open_orders orders cross join lateral (
    select n, machine_id, project_id, workstream_id, state, thread_id, asked_ms, data from tasks where workstream_id = orders.id offset 0
  ) task`;

/** Numbers it (`X<n>`) and stores it at the back of its repo's train. `change.changeId` is ignored. */
export async function create(tx: Tx, change: Change): Promise<Change> {
  const repo = change.repo.toLowerCase();
  const n = await next(tx, "changes");
  const made: Change = { ...change, repo, changeId: `X${n}` };
  await forEveryBot(tx, "a repo's train is one line of every bot's pull requests", () => tx`
    insert into changes (n, repo, pr_number, state, machine_id, project_id, train_order, data)
    values (${n}, ${repo}, ${made.prNumber}, ${made.state}, ${made.projectRef.machineId}, ${made.projectRef.projectId},
      (select coalesce(max(train_order), 0) + 1 from changes where repo = ${repo}), ${made}::jsonb)`);
  return made;
}

export async function put(tx: Tx, change: Change): Promise<void> {
  await tx`update changes set state = ${change.state}, data = ${change}::jsonb where n = ${numberOf(change.changeId)}`;
}

/** The Change, its row locked until the transaction ends when `forUpdate`. */
export async function get(tx: Tx, changeId: ChangeId, forUpdate = false): Promise<Change | undefined> {
  const n = numberOf(changeId);
  const [row] = forUpdate ? await tx<{ data: Change }[]>`select data from changes where n = ${n} for update` : await tx<{ data: Change }[]>`select data from changes where n = ${n}`;
  return row?.data;
}

/** The states a Change's time counts as its review in. */
export const IN_REVIEW: ChangeState[] = ["queued", "reviewing"];

/** Writes the Change's `lastError` and nothing else, and answers it as kept. The train's `note` (./note.ts) is what calls it: it tells the time projector too. */
export async function note(tx: Tx, changeId: ChangeId, text: string): Promise<string> {
  const kept = [...text].slice(0, 2000).join("");
  await tx`update changes set data = jsonb_set(data, '{lastError}', to_jsonb(${kept}::text)) where n = ${numberOf(changeId)}`;
  return kept;
}

/** Only what the asker sees: the merge train itself works for every bot; a call is answered from the Changes its caller sees. */
async function latest(tx: Tx, repo: string, prNumber: number, open: boolean): Promise<Change | undefined> {
  const rows = await tx<{ data: Change; state: string }[]>`
    select data, state from changes where repo = ${repo.toLowerCase()} and pr_number = ${prNumber} order by n desc`;
  return rows.find((row) => !open || !terminal(row.state))?.data;
}

/** The newest Change of the PR that is not merged, refused or abandoned. */
export const openFor = (tx: Tx, repo: string, prNumber: number) => latest(tx, repo, prNumber, true);
/** The newest Change of the PR in any state. */
export const latestFor = (tx: Tx, repo: string, prNumber: number) => latest(tx, repo, prNumber, false);

/** The agent that last pushed to a PR's branch, and when. */
type Pusher = { id: string; atMs: number };
type WriterScope = Pick<Change, "projectRef" | "workstreamId" | "prUrl" | "taskId"> & { branch?: string; writerAfter?: number };

/** The kind of the rows saying who last pushed to a branch (./pushes.ts): its writer in `head`, the branch in `state`. */
export const PUSHED = "pushed";

/**
 * Of each PR, the live agent of its order that last pushed to its branch, once another than the one that opened it may
 * write there too, in the PRs' order; in one statement. A lead that named the writer (`writerAfter`) is held to: of the
 * agents there were then, only the one it named goes on with the PR by a push.
 */
export async function pushers(tx: Tx, prs: WriterScope[]): Promise<(Pusher | undefined)[]> {
  const asked = prs.flatMap((pr, i) => {
    const repo = parsePrUrl(pr.prUrl)?.repo.toLowerCase();
    return repo && pr.branch ? [{ i, repo, branch: pr.branch, m: pr.projectRef.machineId, p: pr.projectRef.projectId, w: pr.workstreamId, after: pr.writerAfter ?? 0, named: numberOf(pr.taskId ?? "") }] : [];
  });
  const out: (Pusher | undefined)[] = prs.map(() => undefined);
  if (!asked.length) return out;
  const rows = await tx<{ i: number; id: string; at: string }[]>`
    select pr.i, t.data ->> 'taskId' as id, last.since_ms as at from jsonb_to_recordset(${asked}::jsonb) as pr(i int, repo text, branch text, m text, p text, w text, after bigint, named bigint)
      cross join lateral (select head, since_ms from train_waits where kind = ${PUSHED} and repo in ('', pr.repo) and state = pr.branch order by since_ms desc limit 1) last
      join tasks t on t.n = substr(last.head, 2)::bigint
    where t.machine_id = pr.m and t.project_id = pr.p and t.workstream_id = pr.w and (t.n > pr.after or t.n = pr.named) and t.state not in ('cancelled', 'failed') and t.data ->> 'kind' = 'write'`;
  for (const { i, id, at } of rows) out[i] = { id, atMs: Number(at) };
  return out;
}

const writerKey = (prUrl: string) => `writer:${prKey(prUrl)}:`;

export async function rememberWriter(tx: Tx, taskId: string, prUrl: string): Promise<void> {
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
    values (${writerKey(prUrl) + taskId}, 'pr_writer', ${parsePrUrl(prUrl)?.repo ?? prKey(prUrl)}, ${taskId}, extract(epoch from now()) * 1000, 'assigned')
    on conflict do nothing`;
}

export async function wasWriter(tx: Tx, taskId: string, prUrl: string): Promise<boolean> {
  return (await tx`select 1 from train_waits where change_id = ${writerKey(prUrl) + taskId} and kind = 'pr_writer'`).length > 0;
}

/** The agent that works on the PR now, which everything the train has to say about it goes to: the one that opened it until another is started for it (`pr`), named by the lead, or pushes to its branch. */
export async function currentWriter(tx: Tx, change: WriterScope): Promise<string | undefined> {
  if (!change.taskId) return;
  const { machineId, projectId } = change.projectRef;
  // Only one started for the PR after the last push (`pr`) takes it from the one that pushed, while that one lives.
  const [last] = await pushers(tx, [change]);
  const from = last?.id ?? change.taskId;
  const after = Math.max(change.writerAfter ?? 0, Number(from.slice(1)) || 0);
  const key = prKey(change.prUrl);
  const writers = await tx<{ id: string; pr: string | null; result: string | null; created: string; retained: boolean }[]>`
    select data ->> 'taskId' as id, data ->> 'pr' as pr, data #>> '{result,prUrl}' as result, data ->> 'createdAt' as created, saved.head is not null as retained
    from tasks t left join train_waits saved on saved.change_id = ${writerKey(change.prUrl)} || (t.data ->> 'taskId') and saved.kind = 'pr_writer'
    where machine_id = ${machineId} and project_id = ${projectId} and workstream_id = ${change.workstreamId}
      and n > ${after} and data ->> 'kind' = 'write'
      and (saved.head is not null or t.state not in ('cancelled', 'failed')) order by n desc`;
  const writer = writers.find(({ pr, result, created, retained }) => (!last || Date.parse(created) > last.atMs) && (retained || (pr && prKey(pr) === key) || (result && prKey(result) === key)));
  if (!writer) return from;
  if (!writer.retained && (!writer.pr || prKey(writer.pr) !== key)) await rememberWriter(tx, writer.id, change.prUrl);
  return writer.id;
}

export async function moveWriterWait(tx: Tx, from: string, to: string, prUrl: string): Promise<boolean> {
  const moved = await tx`with prior as (
      delete from ci_waits where task_id = ${from} and lower(url) = lower(${prUrl}) returning url, created_ms, errors, merged
    ) insert into ci_waits (task_id, url, created_ms, errors, merged)
      select ${to}, url, created_ms, errors, merged from prior
      on conflict (team_id, task_id, url) do update set merged = excluded.merged, created_ms = excluded.created_ms, errors = excluded.errors
      where ci_waits.merged is null and excluded.merged is not null returning 1`;
  return moved.length > 0;
}

/** Whether a Change of the workstream merged. */
export async function anyMerged(tx: Tx, r: ProjectRef, workstreamId: string): Promise<boolean> {
  const rows = await tx`
    select 1 from changes where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and data ->> 'workstreamId' = ${workstreamId} and state = 'merged' limit 1`;
  return rows.length > 0;
}

/** The workstream's Changes that are not merged, refused or abandoned, oldest first. */
export async function unlanded(tx: Tx, r: ProjectRef, workstreamId: string): Promise<Change[]> {
  const rows = await tx<{ data: Change }[]>`
    select data from changes where machine_id = ${r.machineId} and project_id = ${r.projectId}
      and data ->> 'workstreamId' = ${workstreamId} and state not in ('merged', 'refused', 'abandoned') order by n`;
  return rows.map((row) => row.data);
}

/**
 * The repo's Changes in these states, in train order.
 * Only what the asker sees: the merge train itself works for every bot; a call is answered from the Changes its
 * caller sees.
 */
export async function inTrain(tx: Tx, repo: string, states: ChangeState[]): Promise<Change[]> {
  const rows = await tx<{ data: Change }[]>`
    select data from changes where repo = ${repo.toLowerCase()} and state in (select jsonb_array_elements_text(${states}::jsonb))
      ${states.some(terminal) ? tx`` : tx`and state not in ('merged', 'refused', 'abandoned')`}
    order by train_order, n`;
  return rows.map((row) => row.data);
}

/** Newest first. Only what the asker sees: Changes are of the bots of whoever lists them. */
export async function list(tx: Tx, filter: ListFilter): Promise<Change[]> {
  const r = filter.projectRef;
  // Only the filters given, each a plain `=`: a `($1 is null or column = $1)` reads no index once Postgres plans the
  // statement for any value (its generic plan after a few runs), and would read every Change of the project.
  const rows = await tx<{ data: Change }[]>`
    select data from changes where true
      ${r === undefined ? tx`` : tx`and machine_id = ${r.machineId} and project_id = ${r.projectId}`}
      ${filter.repo === undefined ? tx`` : tx`and repo = ${filter.repo.toLowerCase()}`}
      ${filter.state === undefined ? tx`` : tx`and state = ${filter.state}`}
    order by n desc limit ${filter.limit}`;
  return rows.map((row) => row.data);
}

type TrainSql = { repo: string; machine_id: string; project_id: string; watch_since_ms: string };
const toTrain = (r: TrainSql): TrainRow => ({ repo: r.repo, projectRef: { machineId: r.machine_id, projectId: r.project_id }, watchSinceMs: Number(r.watch_since_ms) });

/** Creates the repo's train for `r` if it has none; returns the train either way. */
export async function ensureTrain(tx: Tx, repo: string, r: ProjectRef, nowMs: number): Promise<TrainRow> {
  const key = repo.toLowerCase();
  await tx`insert into trains (repo, machine_id, project_id, watch_since_ms) values (${key}, ${r.machineId}, ${r.projectId}, ${nowMs}) on conflict do nothing`;
  return (await train(tx, key))!;
}

/** Binds the repo's train to `r` (the hub's `rebindTrain`): its mode and settings are that bot's from now on. */
export async function rebindTrain(tx: Tx, repo: string, r: ProjectRef): Promise<void> {
  await tx`update trains set machine_id = ${r.machineId}, project_id = ${r.projectId} where repo = ${repo.toLowerCase()}`;
}

/** Only what the asker sees: the merge train itself works for every bot; a call is answered from the trains its caller sees. */
export async function train(tx: Tx, repo: string): Promise<TrainRow | undefined> {
  const [row] = await tx<TrainSql[]>`select repo, machine_id, project_id, watch_since_ms from trains where repo = ${repo.toLowerCase()}`;
  return row ? toTrain(row) : undefined;
}

/** Only what the asker sees: the merge train itself works for every bot; a call is answered from the trains its caller sees. */
export async function trains(tx: Tx): Promise<TrainRow[]> {
  return (await tx<TrainSql[]>`select repo, machine_id, project_id, watch_since_ms from trains order by repo`).map(toTrain);
}

/** Priority changes the displayed line and the step's input, never train_order: removing it restores the old place. */
export async function line(tx: Tx, repo: string): Promise<Change[]> {
  return prioritized(await inTrain(tx, repo, QUEUED_STATES));
}

export function prioritized(queued: Change[]): Change[] {
  const rank = (c: Change) => isDraft(c) ? 2 : c.urgent ? 0 : 1;
  return queued.toSorted((a, b) => rank(a) - rank(b));
}

/** The line as the apps show it: the queue without the Changes left for a person, which the train never takes. */
export async function inLine(tx: Tx, repo: string): Promise<Change[]> {
  return (await line(tx, repo)).filter((c) => !waitsForPerson(c));
}

/** Which of the Changes are a person's to merge right now (the hub's `mergeReady`): reviewed, their checks green, and they were told. */
export async function mergeReady(tx: Tx, changes: readonly Change[]): Promise<Set<string>> {
  const theirs = changes.filter((c) => heldFor(c) === "person" && c.patchId !== undefined);
  if (theirs.length === 0) return new Set();
  const rows = await tx<{ change_id: string; kind: string; head: string; state: string }[]>`
    select change_id, kind, head, state from train_waits
    where change_id = any(${tx.array(theirs.map((c) => c.changeId), "text")}) and kind in (${WAIT_PERSON}, ${PERSON_RED_WAIT})`;
  const has = (c: Change, kind: string, head: string, state?: string) => rows.some((r) => r.change_id === c.changeId && r.kind === kind && r.head === head && (state === undefined || r.state === state));
  return new Set(theirs.filter((c) => has(c, WAIT_PERSON, c.patchId!, READY_TO_MERGE) && !has(c, PERSON_RED_WAIT, c.headSha)).map((c) => c.changeId));
}

/**
 * How many Changes are a person's to merge right now (`mergeReady`), by their bot's "machine/project": one bot's, or every bot's.
 * Only what the asker sees, counts too: a chat says how many changes wait for a person among the bots of whoever looks.
 */
export async function toMerge(tx: Tx, of?: ProjectRef): Promise<Map<string, number>> {
  const told = await tx<{ data: Change; head: string; red: string | null }[]>`
    select c.data, w.head, red.head as red from train_waits w
    join changes c on c.n = substr(w.change_id, 2)::bigint
    left join train_waits red on red.change_id = w.change_id and red.kind = ${PERSON_RED_WAIT}
    where w.kind = ${WAIT_PERSON} and w.state = ${READY_TO_MERGE} and c.state = 'ready'
      ${of ? tx`and c.machine_id = ${of.machineId} and c.project_id = ${of.projectId}` : tx``}`;
  const counts = new Map<string, number>();
  for (const { data: c, head, red } of told) {
    if (heldFor(c) !== "person" || head !== c.patchId || red === c.headSha) continue;
    const bot = `${c.projectRef.machineId}/${c.projectRef.projectId}`;
    counts.set(bot, (counts.get(bot) ?? 0) + 1);
  }
  return counts;
}

/** Each Change with its `position` in its repo's line (`inLine`; absent when not in it). */
export async function positioned(tx: Tx, changes: Change[]): Promise<Change[]> {
  return inPlace(changes, await lines(tx, changes.map((c) => c.repo)));
}

/** The lines of `repos` (`inLine`), by the repo in lower case, read together. */
export async function lines(tx: Tx, repos: string[]): Promise<Map<string, ChangeId[]>> {
  const names = [...new Set(repos.map((repo) => repo.toLowerCase()))];
  const read = await together(...names.map((repo) => inLine(tx, repo)));
  return new Map(names.map((repo, i) => [repo, read[i]!.map((c) => c.changeId)]));
}

/** Each Change with its `position` in its repo's line of `lines`. */
export function inPlace(changes: Change[], lines: ReadonlyMap<string, ChangeId[]>): Change[] {
  return changes.map((c) => {
    const at = lines.get(c.repo.toLowerCase())?.indexOf(c.changeId) ?? -1;
    const { position: _, ...rest } = c;
    return at < 0 ? rest : { ...rest, position: at };
  });
}

/** A repo's train as the API shows it: the Change at its head, and the queue in train order. */
export async function trainState(tx: Tx, rawRepo: string): Promise<TrainState> {
  const repo = rawRepo.toLowerCase();
  const [head] = await inTrain(tx, repo, HEAD_STATES);
  return { repo, ...(head ? { head: head.changeId } : {}), queue: (await line(tx, repo)).map((c) => c.changeId) };
}

// ---- "Merge, then verify"'s reverts (the hub's records.ts `revertOf`, `isRevert`, `putRevert`, `toFront`): the revert
// PR the train opened for each culprit commit (`train_reverts`), so one culprit is reverted once, and its revert goes
// first in its repo's line (src/train/verify.ts, src/train/lanes.ts).

/** The revert PR the train opened for culprit commit `sha`, when it opened one. */
export async function revertOf(tx: Tx, repo: string, sha: string): Promise<number | undefined> {
  const [row] = await tx<{ revert_pr: string }[]>`select revert_pr from train_reverts where repo = ${repo.toLowerCase()} and culprit_sha = ${sha.toLowerCase()}`;
  return row ? Number(row.revert_pr) : undefined;
}

/** The repo's PRs that are reverts the train opened. */
export async function revertPrs(tx: Tx, repo: string): Promise<number[]> {
  return (await tx<{ revert_pr: string }[]>`select revert_pr from train_reverts where repo = ${repo.toLowerCase()}`).map((r) => Number(r.revert_pr));
}

/** The culprit, check and red head the train's revert PR `prNumber` of `repo` reverts for, when the PR is one: its
 * reviewers judge it by its own bar (the hub's `revertIn`). */
export async function revertIn(tx: Tx, repo: string, prNumber: number): Promise<RevertOf | undefined> {
  const [row] = await tx<{ culprit_sha: string; check_name: string; red_sha: string }[]>`
    select culprit_sha, check_name, red_sha from train_reverts where repo = ${repo.toLowerCase()} and revert_pr = ${prNumber}`;
  return row ? { culpritSha: row.culprit_sha, check: row.check_name, redSha: row.red_sha } : undefined;
}

/** Records that the train reverted culprit commit `sha` in PR `revertPr`, for `check` red at `redSha`. */
export async function putRevert(tx: Tx, repo: string, sha: string, check: string, redSha: string, revertPr: number, atMs: number): Promise<void> {
  await tx`insert into train_reverts (repo, culprit_sha, check_name, red_sha, revert_pr, at_ms)
    values (${repo.toLowerCase()}, ${sha.toLowerCase()}, ${check}, ${redSha.toLowerCase()}, ${revertPr}, ${atMs}) on conflict do nothing`;
}

/** Moves the Change to the front of its repo's line. */
export async function toFront(tx: Tx, changeId: ChangeId): Promise<void> {
  await tx`update changes set train_order = (select min(c.train_order) - 1 from changes c where c.repo = changes.repo) where n = ${numberOf(changeId)}`;
}

/**
 * The repo's reverts the train opened that still wait their turn (queued, in review or ready), in line order, each with
 * the culprit commit it reverts and the check it was opened for (the hub's `revertIn` over `inTrain(QUEUED_STATES)`).
 */
export async function revertsWaiting(tx: Tx, repo: string): Promise<{ change: Change; culpritSha: string; check: string }[]> {
  const rows = await tx<{ data: Change; culprit_sha: string; check_name: string }[]>`
    select c.data, r.culprit_sha, r.check_name from changes c
      join train_reverts r on r.team_id = c.team_id and r.repo = c.repo and r.revert_pr = c.pr_number
    where c.repo = ${repo.toLowerCase()} and c.state in (select jsonb_array_elements_text(${QUEUED_STATES}::jsonb))
    order by c.train_order, c.n`;
  return rows.map((row) => ({ change: row.data, culpritSha: row.culprit_sha, check: row.check_name }));
}

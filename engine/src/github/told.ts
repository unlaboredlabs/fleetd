// What GitHub's webhooks told of a repo, and what the service last read of it, in `github_reads`: shared by every
// instance and kept through a restart, so a look that
// repeats every few seconds asks GitHub again only for what changed. GitHub's hourly limit is shared by a
// workspace's train, waits and agents (./client.ts), and frequent polling of unchanged PRs would use it up.
//
// - `told`: the webhook (./webhook.ts) says what of the repo changed.
// - `pullAt`: a PR for a look that only asks whether anything happened to it: as last read while no webhook has said it
//   changed since, for UNTOLD_MS at most, as a delivery can be lost. Only an open PR, at the head the caller knows, is
//   answered so: anything else is read now.
// - `pullNow`: a PR for what decides a merge: always read, never as kept.
// - `takeList`: whether the repo's PRs are due to be listed again, for one instance at a time.
// - `kept`: an answer no webhook speaks of, for as long as its caller says.
// - `lastRead` and `keep`: a repo's PRs as the apps' list last read them (./prs.ts), for an instance that has read none.
//
// A change without a pull request is fleetd's own row, so no webhook speaks of it: it is read each time.
// A repo no webhook has ever spoken of (another git host's, or an App that sends none) is read each time.
import { isOwn } from "fleetd/shared/git_host";
import type { Service, Tx } from "../area.ts";

/** How long a silent webhook is taken for "nothing changed": a delivery GitHub lost is caught up with after it. */
export const UNTOLD_MS = 5 * 60_000;
/** GitHub's API may answer from before a change for some seconds after its webhook: a read that soon may be of before. */
export const LAG_MS = 10_000;
/** Rows neither read nor told of for this long go. */
export const KEPT_MS = 24 * 60 * 60_000;
/** The row a repo has once a webhook spoke of it, never pruned. */
const HEARD = "heard";
/** The merged PRs' row: told of each merge, so of each time a base moved by one. */
const MERGED = "list:merged";

/** The repo's PRs as the train lists them: the open ones, or the merged. */
export type List = "open" | "merged";
/** What a delivery says changed: a PR, and the lists it is on. One merged moved its base, which the others may now conflict with. */
export type Told = { pull?: number; lists?: readonly List[] };

type Row = { subject: string; told_ms: string | null; read_ms: string | null; again: boolean; data: unknown };
/** What a kept PR is judged by. */
type Seen = { state?: string; merged?: boolean; mergeable?: unknown; head?: { sha?: string; ref?: string; repo?: { full_name?: string } | null }; base?: { ref?: string; repo?: { default_branch?: string } | null }; labels?: { name: string }[] };

const ms = (value: string | null) => (value === null ? undefined : Number(value));
const rowsOf = (tx: Tx, repo: string, ...subjects: string[]) =>
  tx<Row[]>`select subject, told_ms, read_ms, again, data from github_reads where repo = ${repo} and subject = any(${tx.array(subjects, "text")})`;

/** GitHub says `what` of `repo` changed. */
export async function told(tx: Tx, rawRepo: string, nowMs: number, what: Told): Promise<void> {
  const repo = rawRepo.toLowerCase();
  await tx`insert into github_reads (repo, subject, told_ms) values (${repo}, ${HEARD}, ${nowMs}) on conflict do nothing`;
  // In one order whatever the delivery: two at once never wait on each other both ways.
  const subjects = [...(what.lists ?? []).map((l) => `list:${l}`), ...(what.pull === undefined ? [] : [`pull:${what.pull}`])].sort();
  for (const subject of subjects) {
    await tx`insert into github_reads (repo, subject, told_ms) values (${repo}, ${subject}, ${nowMs})
      on conflict (team_id, repo, subject) do update set told_ms = greatest(github_reads.told_ms, excluded.told_ms)`;
  }
}

/** The service itself changed PR `n` (its labels, its base): what was read of it before is no answer any more. */
export const changed = (tx: Tx, repo: string, n: number, nowMs: number) =>
  tx`update github_reads set told_ms = greatest(told_ms, ${nowMs}) where repo = ${repo.toLowerCase()} and subject = ${`pull:${n}`}`;

/** Whether what was read of `row` still stands at `nowMs`: younger than `maxMs`, and nothing told since of any of `by`. */
function stands(row: Row, nowMs: number, maxMs: number, by: (Row | undefined)[] = [row]): boolean {
  const read = ms(row.read_ms);
  return read !== undefined && nowMs >= read && nowMs - read < maxMs && by.every((r) => read >= (ms(r?.told_ms ?? null) ?? Number.NEGATIVE_INFINITY) + LAG_MS);
}

/** Keeps `data` as read at `readMs`, unless a later read is there, and drops the repo's old rows but any another call holds: two that keep at once would each wait for the other's. */
export async function keep(tx: Tx, repo: string, subject: string, readMs: number, data: object): Promise<void> {
  await tx`insert into github_reads (repo, subject, read_ms, data) values (${repo}, ${subject}, ${readMs}, ${JSON.stringify(data)}::text::jsonb)
    on conflict (team_id, repo, subject) do update set read_ms = excluded.read_ms, data = excluded.data
      where github_reads.read_ms is null or github_reads.read_ms <= excluded.read_ms`;
  await tx`delete from github_reads where repo = ${repo} and subject = any(array(
    select subject from github_reads where repo = ${repo} and subject <> ${HEARD} and greatest(read_ms, told_ms) < ${readMs - KEPT_MS} for update skip locked))`;
}

/** What was last kept of `subject` and when it was read, however long ago up to KEPT_MS: its caller judges its age. */
export async function lastRead<T extends object>(tx: Tx, repo: string, subject: string, nowMs: number): Promise<{ data: T; readMs: number } | undefined> {
  const [row] = await rowsOf(tx, repo, subject);
  const readMs = ms(row?.read_ms ?? null);
  return row?.data && readMs !== undefined && nowMs - readMs < KEPT_MS ? { data: row.data as T, readMs } : undefined;
}

/** What was kept of `subject` goes: the next look reads it. */
export const forget = (tx: Tx, repo: string, subject: string) => tx`delete from github_reads where repo = ${repo.toLowerCase()} and subject = ${subject}`;

/** Every field a caller reads of a PR (the train's `Pull`, the waits' `PullNow`): GitHub's whole answer is some 20 KB. */
const FIELDS = [
  "number", "state", "merged", "draft", "title", "additions", "deletions", "body", "mergeable", "mergeable_state", "rebaseable",
  "node_id", "merge_commit_sha", "created_at", "closed_at", "merged_at", "merged_by",
] as const;

function trimmed(pull: Seen): object {
  const all = pull as Record<string, unknown>;
  const out: Record<string, unknown> = Object.fromEntries(FIELDS.filter((f) => all[f] !== undefined).map((f) => [f, all[f]]));
  const { head, base, labels } = pull;
  if (head) out.head = { ref: head.ref, sha: head.sha, repo: head.repo ? { full_name: head.repo.full_name } : null };
  if (base) out.base = { ref: base.ref, ...(base.repo ? { repo: { default_branch: base.repo.default_branch } } : {}) };
  if (labels) out.labels = labels.map((l) => ({ name: l.name }));
  return out;
}

/**
 * PR `n` of `repo` for a look that repeats: as last read while no webhook says it changed, open and at `head` when the
 * caller names one, else (or with `fresh`) as `github` answers now. A PR that left, or whose `mergeable` GitHub is still
 * working out, isn't kept.
 */
export async function pullAt<P extends object | null>(github: { pull(service: Service, team: string, repo: string, n: number): Promise<P> }, service: Service, team: string, rawRepo: string, n: number, { head, fresh = false }: { head?: string; fresh?: boolean } = {}): Promise<P> {
  if (isOwn(n)) return github.pull(service, team, rawRepo, n);
  const repo = rawRepo.toLowerCase();
  const subject = `pull:${n}`;
  const now = service.clock.now();
  const rows = await service.db.transaction(team, (tx) => rowsOf(tx, repo, HEARD, subject, MERGED));
  if (!rows.some((r) => r.subject === HEARD)) return github.pull(service, team, rawRepo, n);
  const row = rows.find((r) => r.subject === subject);
  const merged = rows.find((r) => r.subject === MERGED);
  const known = row?.data as Seen | null | undefined;
  if (!fresh && row && known && stands(row, now, UNTOLD_MS, [row, merged]) && (head === undefined || known.head?.sha?.toLowerCase() === head)) return known as P;
  const pull = await github.pull(service, team, rawRepo, n);
  const seen = pull as Seen | null;
  const quiet = seen?.state === "open" && !seen.merged && seen.mergeable !== null;
  if (quiet || known) await service.db.transaction(team, (tx) => (quiet ? keep(tx, repo, subject, now, trimmed(seen)) : forget(tx, repo, subject)));
  return pull;
}

/** PR `n` as `github` answers now, for what decides a merge. It is what the looks that repeat go by next: none goes on contradicting it. */
export const pullNow = <P extends object | null>(github: { pull(service: Service, team: string, repo: string, n: number): Promise<P> }, service: Service, team: string, repo: string, n: number): Promise<P> =>
  pullAt(github, service, team, repo, n, { fresh: true });

/** `read`'s answer about `subject`, kept for `forMs` where `keeps` says it may be. */
export async function kept<T extends object>(service: Service, team: string, rawRepo: string, subject: string, forMs: number, read: () => Promise<T>, keeps: (answer: T) => boolean): Promise<T> {
  const repo = rawRepo.toLowerCase();
  const now = service.clock.now();
  const [row] = await service.db.transaction(team, (tx) => rowsOf(tx, repo, subject));
  if (row?.data && stands(row, now, forMs)) return row.data as T;
  const answer = await read();
  if (keeps(answer)) await service.db.transaction(team, (tx) => keep(tx, repo, subject, now, answer));
  return answer;
}

/**
 * Whether the caller lists the repo's PRs now, taken for every instance: `everyMs` after they were last listed, or
 * UNTOLD_MS after where a webhook has spoken of the repo and says none changed since. One `listAgain` asks for is due
 * after `everyMs`, and `force` lists them whenever they were last.
 */
export async function takeList(tx: Tx, rawRepo: string, list: List, nowMs: number, everyMs: number, force = false): Promise<boolean> {
  const repo = rawRepo.toLowerCase();
  const subject = `list:${list}`;
  await tx`insert into github_reads (repo, subject) values (${repo}, ${subject}) on conflict do nothing`;
  await tx`select 1 from github_reads where repo = ${repo} and subject = ${subject} for update`;
  const rows = await rowsOf(tx, repo, HEARD, subject);
  const row = rows.find((r) => r.subject === subject)!;
  const last = ms(row.read_ms);
  if (!force && last !== undefined && nowMs >= last) {
    if (nowMs - last < everyMs) return false;
    if (!row.again && rows.some((r) => r.subject === HEARD) && stands(row, nowMs, UNTOLD_MS)) return false;
  }
  await tx`update github_reads set read_ms = ${nowMs}, again = false where repo = ${repo} and subject = ${subject}`;
  return true;
}

/** What the last listing was for didn't end (GitHub didn't answer, say): the PRs are listed again at the next pass due, told of or not. */
export const listAgain = (tx: Tx, repo: string, list: List) => tx`update github_reads set again = true where repo = ${repo.toLowerCase()} and subject = ${`list:${list}`}`;

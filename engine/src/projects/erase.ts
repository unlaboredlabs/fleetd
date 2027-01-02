// Deleting a project erases it (the hub's hub/project_lead/erase.ts, one rule for every project):
// `project_remove` forgets it on its node, then `erase` deletes everything of it the hub keeps: its chat and the
// events that carried it, its approvals and purchases (`requests`), asks and decisions, its orders and what they
// hold, its memory and skills, its attachments and its screen recordings, the time inspector's record of its
// sessions, and its landed changes and touches in the metrics. Its project.removed stays in the log for the open
// apps, without its name.
//
// The delete is marked as asked for first (`project_erases`): when its node removes the project but the answer never
// comes, the next look (`finishPending`, from the `projects` loop's pass) finishes the erase once the cache no longer
// has the project.
//
// One erase per delete: whoever takes the delete's turn first erases it. Each instance's pass tries for it and goes
// on without it when another has it (`claimErase`, a lock that waits on no one); the removal's own end waits for the
// erase under way (`awaitErase`), and erases the bot itself if that one failed, so the delete never says the bot is
// gone before it is. The node's word that the bot is gone tells project.removed, which sets off the pass on every
// instance, while the removal's end is still erasing: without the turn, each pass would wait on the first erase's time
// writer lock and then do the whole erase again, one after another, holding a connection all the while. Its bulk, a big
// bot's time spans and events, goes before the erase in
// short batches (`thin`), so the erase holds that lock a moment. The batches share the turn, so a batch of one caller
// never makes another's stop (the delete's end and the pass its project.removed sets off thin the same bot at once),
// and take turns among themselves on a lock of their own (`thinTurn`); an erase has the turn alone.
//
// What differs from the hub: the rows go in one transaction of the team, as there. The files the hub deletes under
// its home live elsewhere here: memory and skills are rows (`memory_files`, `skills`), deleted with the rest; the
// attachments', recordings' and skill bundles' objects are in object storage: the erase hands those to `Erasing`. The hourly time
// digests (`resetHours`) are rebuilt by the time area.
//
// Lock order: the erase deletes rows that a node's events write too (its sessions' threads, its bot), and the executor
// writes those rows first, then the bot's removal (`projectForget`) and its events, which take the team's events
// counter (src/events.ts). So the erase runs before its transaction forgets the project or appends anything, and the
// project.removed that follows it is written already without the name (`erasedSummary`): taking the
// bot's row and the counter first, then waiting on a thread the executor held, would deadlock with it.
// Before any row it takes the team's time writer lock (src/status/time/store.ts), which every writer of the time
// tables takes first: the time projector holds it while it closes the bot's sessions' spans and ends its orders' rows,
// in its events' order, and an erase that deleted an order's row and then waited on a span the projector held, while
// the projector waited on that row, would deadlock with it.
import type { ProjectRef } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { addJob, append, type Tx } from "../area.ts";
import { nowOf } from "../db.ts";
import { movesErased } from "../plugs/leads.ts";
import { botErased } from "../plugs/machines.ts";
import { forgetProject as forgetMetrics } from "../status/metrics/store.ts";
import { changedHours, countSpans, lockWriter as lockTimeWriter } from "../status/time/store.ts";
import { outsideBotErased } from "../plugs.ts";
import { botGone as variablesGone } from "../vault/deliver.ts";
import type { Erasing } from "./seams.ts";
import { setupErased } from "./setups.ts";
import { settleTrains } from "./settings.ts";
import { aProject, LEAVE_JOB, projectGet, worktreeGoes } from "./store.ts";

/** Tables with the project's rows by `machine_id` and `project_id`. */
const BY_PROJECT = [
  "time_project_hours",
  "time_project_days",
  // Chat writers lock the chat before changing a message (../chat/messages.ts).
  "chat_inbox_answers", "chat_projects", "chat_reads", "chat_messages", "chat_activity", "memory_changes", "chat_message_pins", "chat_find_filled", "doc_find_words", "checklists", "leads", "lead_mcp", "approval_checks",
  "memory_imports", "memory_refreshes", "memory_refresh_lines", "project_auto_approved", "project_approvals", "project_sites", "skill_versions",
  "skill_uses", "browser_sessions", "browser_signins", "screen_waits", "session_prompts", "tasks", "slot_claims", "slot_moves", "workstreams", "research_owed",
  // What the hub keeps as files under its home, rows here: the project's memory and its skills.
  "memory_files", "memory_lines", "skills",
  // Rows of its lead and chat that name it, never read again once it is gone; its lead session's copy (its objects
  // go with the erase's leftovers).
  "lead_copies", "lead_moves", "lead_transcript_copies", "bot_folder_copies", "lead_triggers", "lead_wakes", "chat_said", "chat_status_lines", "chat_unanswered", "lead_unanswered", "lead_owed", "lead_follow_up", "lead_run_inputs",
  // Its tasks' deaths a machine breaker counted, and those it holds.
  "task_breaker_deaths", "task_breaker_holds",
  // Its MCP servers' sign-ins, with their sealed tokens, and what is kept of their tests and of their secrets to forget.
  "mcp_oauth", "mcp_failed_tests", "mcp_secret_forgets",
  // Its ports' share links: a visitor reads that there's no such preview.
  "share_links",
  // Its own prompts, model picks and profile, its share of its machine's slots, and its repos' scans.
  "prompt_overrides", "ai_picks", "project_profiles", "slot_shares", "work_projects",
  // Its orders' repo tokens and the orders its lead acted on.
  "github_order_tokens", "github_order_read_tokens", "host_order_tokens", "host_order_read_tokens", "chat_touches",
  // Its chat's search words and what its lead carried over, and the vault's proposals in its chat.
  "chat_find_words", "lead_carried", "vault_imports", "vault_shares",
] as const;

/** Tables with rows of the project's sessions, by `machine_id` and `thread_id`. */
const BY_THREAD = ["threads", "wakes", "queued_writes", "steers", "thread_accounts", "task_threads", "task_box_work", "task_steps", "time_lead_runs", "time_wakes"] as const;

/** Tables with the project's rows by `project_key` (`<machine>/<project>`). */
const BY_KEY = ["requests", "legacy_asks", "decisions"];

/** Tables with rows of the project's orders, by `workstream_id`. */
const BY_ORDER = ["project_ask_orders", "order_env", "time_orders", "time_paths", "time_order_ci"] as const;

/**
 * Every table the erase clears of the bot: the lists above and those a statement of its own takes. A table with a
 * `machine_id` and a `project_id` is here, among what `projectForget` clears (./store.ts) or in BOT_KEEPS:
 * a test holds each to one of them, and puts a row in each to see it go.
 */
export const ERASED = [
  ...BY_PROJECT, ...BY_THREAD, ...BY_ORDER,
  "automations", "agent_messages", "time_spans", "events", "project_erases", "vault_items",
  // With its metrics (src/status/metrics/store.ts `forgetProject`).
  "metric_merges", "metric_touches", "metric_project_repos", "metric_origin_asks",
] as const;

/** Tables with a `machine_id` and a `project_id` whose rows of a deleted bot stay, each with why. */
export const BOT_KEEPS = [
  // The workspace's audit log and the vault's, which name what was done and never a value: kept their own time.
  "audit_log", "vault_audit",
  // The Usage page's counts (src/status/usage/fold.ts): what the workspace used stays counted.
  "usage_facts", "usage_facts_daily", "usage_tokens",
  // A repo's pull requests, read by repo: its train and its board show them whichever bot opened them.
  "changes",
  // Hour digests an imported workspace brought: they go with their hours (src/status/time/store.ts).
  "time_digests",
  // A repo's merge train and the merges watched for it: the repo's, not one bot's. Where a delete ends they go on to a
  // live bot of the repo, or go when there is none (src/projects/settings.ts `settleTrain`).
  "trains", "train_watches",
  // Which GitHub issue opened which order: its labelling, delivered again, never opens a second one, for another bot
  // that holds the repo either (src/github/issues.ts). What recognises it stays, its ids and dates; who labelled it
  // and why one was left go with the bot (`erase`). The rows go with their team.
  "issue_orders",
  // Whether it is limited to chosen people, and who they are: what is kept of it above stays limited to them.
  "bot_limits", "bot_people",
] as const;

const projectKey = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

/** What an erased project's project.removed says: only which machine a bot went from. */
export const erasedSummary = (machineId: string) => `A bot on ${machineId} was removed`;

/**
 * What a delete asked for, kept with its mark (`ask`, as the hub's project_erases.ask) so the job that finishes it
 * (./remove.ts) does the same after a restart: its worktrees and folder, and who to tell, read before it went.
 */
export type EraseAsk = {
  readonly removeWorktrees: boolean;
  readonly removeFolder: boolean;
  readonly by?: { readonly name: string; readonly person?: { readonly personId: string; readonly name: string } };
  readonly title?: string;
  readonly people?: readonly string[];
  /** The checkouts of its added repos, by their ids, as they were before its node was asked: each goes from the list as the node lets go of it. */
  readonly added?: readonly string[];
  /** The other computers whose node can't tell whether another bot works in the bot's folder there: it stays. */
  readonly folderStays?: readonly string[];
};

/** Whoever clears the delete mark tells the bot's other people in the same transaction,
 * even when the node's reply has yet to reach the delete job. Its added repos the computer let go of are told as
 * erased too: the node's own word on one doesn't say that it went with a deleted bot, and no later try knows of it. */
export async function tellErased(tx: Tx, r: ProjectRef, ask: EraseAsk): Promise<void> {
  const title = ask.title ?? r.projectId;
  const name = ask.by?.name ?? "Someone";
  const clock = { now: () => nowOf(tx) };
  for (const projectId of ask.added ?? []) {
    // On any computer: a removed one's bots have moved by now.
    const held = await tx`select 1 from projects where project_id = ${projectId} union all select 1 from repos where checkout_project_id = ${projectId}`;
    if (held.length === 0) await append(tx, clock, { at: isoMs(clock.now()), type: "project.removed", machineId: r.machineId, projectId, summary: erasedSummary(r.machineId) });
  }
  await append(tx, clock, {
    at: isoMs(clock.now()),
    type: "project.erased",
    machineId: r.machineId,
    summary: `${name} deleted the bot ${title}`,
    attention: "loud",
    data: { projectId: r.projectId, title, people: [...(ask.people ?? [])], ...(ask.by?.person ? { by: ask.by.person } : {}) },
  });
}

/**
 * Marks the project's delete as asked for, before its node is asked: from then on no list shows it
 * (store.ts `projectsList` with `shown`), and `finishPending` finishes it if the answer never comes.
 */
export async function asked(tx: Tx, clock: Clock, r: ProjectRef, ask?: EraseAsk): Promise<void> {
  const kept = ask === undefined ? null : JSON.stringify(ask);
  await tx`insert into project_erases (machine_id, project_id, asked_ms, ask) values (${r.machineId}, ${r.projectId}, ${clock.now()}, ${kept})
    on conflict (team_id, machine_id, project_id) do update set asked_ms = excluded.asked_ms, ask = coalesce(excluded.ask, project_erases.ask)`;
}

/**
 * The delete of `r` still asked for, with what it asked (a mark from before asks kept its worktrees' removal and
 * not its folder, as the hub's), or undefined when none is.
 */
export async function askOf(tx: Tx, r: ProjectRef): Promise<EraseAsk | undefined> {
  const [row] = await tx<{ ask: string | null }[]>`select ask from project_erases where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  if (row === undefined) return undefined;
  const plain: EraseAsk = { removeWorktrees: true, removeFolder: false };
  if (row.ask === null) return plain;
  try {
    const kept = JSON.parse(row.ask) as Partial<EraseAsk> & { by?: { name?: string; personId?: string } };
    // A hub's mark, moved here, names its person by id alone.
    const by = kept.by?.name === undefined ? undefined : kept.by.personId !== undefined && kept.by.person === undefined ? { name: kept.by.name, person: { personId: kept.by.personId, name: kept.by.name } } : kept.by;
    return { ...plain, ...kept, ...(by ? { by } : {}) } as EraseAsk;
  } catch {
    return plain;
  }
}

/** The start of a delete's turn's key (its text, for hashtextextended): this, the team's id, then `<machine>/<project>`. */
const ERASE_TURN = "fleetd.erase ";

/** The delete of `r`'s turn, as the advisory lock's key. */
const turnKey = (tx: Tx, r: ProjectRef) => tx`hashtextextended(${ERASE_TURN} || current_setting('fleetd.team') || ' ' || ${projectKey(r)}, 0)`;

/** Whether a delete of `r` is still asked for: read with its turn held, after any erase that held it before committed. */
const stillAsked = async (tx: Tx, r: ProjectRef) =>
  (await tx`select 1 from project_erases where machine_id = ${r.machineId} and project_id = ${r.projectId}`).length > 0;

/**
 * The delete of `r`'s turn, for its transaction, or false at once: while another transaction erases it or a batch of
 * `thin` deletes some of it (that caller erases it after), or when no delete of it is asked for (an erase finished it). Never waits: an advisory lock, tried, taken before any row (see the
 * lock order above).
 */
export async function claimErase(tx: Tx, r: ProjectRef): Promise<boolean> {
  const [turn] = await tx<{ mine: boolean }[]>`select pg_try_advisory_xact_lock(${turnKey(tx, r)}) as mine`;
  if (!turn?.mine) return false;
  // Read after the turn is taken: an erase that held it before has committed, its mark gone with it.
  return await stillAsked(tx, r);
}

/**
 * Whether `r` is still a bot that nobody asked to delete, for a transaction that keeps something new of it: an erase
 * takes its turn only once that one ended, and so finds what it kept. Taken before any row (see the lock order above).
 */
export async function stillKept(tx: Tx, r: ProjectRef): Promise<boolean> {
  await tx`select pg_advisory_xact_lock_shared(${turnKey(tx, r)})`;
  // By its id alone: its computer may have left meanwhile, and the bot moved off it.
  return (await tx`select 1 from projects p where project_id = ${r.projectId}
    and not exists (select 1 from project_erases e where e.machine_id = p.machine_id and e.project_id = p.project_id) limit 1`).length > 0;
}

/** The start of the key of the turn `thin`'s batches take among themselves, as ERASE_TURN's. */
const THIN_TURN = "fleetd.thin ";

/**
 * A batch of `thin`'s turn, for its transaction: true when the delete of `r` is still asked for and no erase has its
 * turn. The delete's turn is tried in its shared mode, which only an erase's (whole) holding or waiting for it refuses:
 * a batch of another caller never makes this one stop, so neither leaves the bulk to its erase. Then the batches'
 * own turn, waited for: theirs are a moment, and one at a time deletes the same rows without two locking them in
 * different orders. Both taken before any row (see the lock order above); an erase never takes the second.
 */
export async function thinTurn(tx: Tx, r: ProjectRef): Promise<boolean> {
  const [turn] = await tx<{ ours: boolean }[]>`select pg_try_advisory_xact_lock_shared(${turnKey(tx, r)}) as ours`;
  if (!turn?.ours) return false;
  await tx`select pg_advisory_xact_lock(hashtextextended(${THIN_TURN} || current_setting('fleetd.team') || ' ' || ${projectKey(r)}, 0))`;
  return await stillAsked(tx, r);
}

/** How long the delete's own end waits for an erase of its bot that a pass has under way (`awaitErase`). */
export const ERASE_WAIT = { ms: 30_000 };

/**
 * The delete of `r`'s turn for the delete's own end: true when it is still to erase. An erase a pass has under way
 * is waited for, ERASE_WAIT at most, so the delete says the bot is gone only once it is: that erase may yet fail and
 * roll back, its mark still there, and then this one erases it. Past the wait it fails, and the delete is tried again.
 * It holds nothing else meanwhile (taken first, see the lock order above), so that erase never waits on it.
 */
export async function awaitErase(tx: Tx, r: ProjectRef): Promise<boolean> {
  const [was] = await tx<{ v: string }[]>`select current_setting('lock_timeout') as v`;
  await tx`select set_config('lock_timeout', ${`${ERASE_WAIT.ms}ms`}, true)`;
  await tx`select pg_advisory_xact_lock(${turnKey(tx, r)})`;
  await tx`select set_config('lock_timeout', ${was?.v ?? "0"}, true)`;
  return await stillAsked(tx, r);
}

/**
 * Erases each project whose delete was asked for and that the cache no longer has, each in a transaction of its own
 * (`inTx`), when it gets the delete's turn: one another transaction erases is left to it. How many it erased.
 */
export async function finishPending(inTx: <T>(work: (tx: Tx) => Promise<T>) => Promise<T>, erasing: Erasing): Promise<number> {
  const pending = await inTx((tx) =>
    tx<{ machine_id: string; project_id: string }[]>`select e.machine_id, e.project_id from project_erases e
      where not exists (select 1 from projects p where p.machine_id = e.machine_id and p.project_id = e.project_id)
      order by e.machine_id, e.project_id`,
  );
  let n = 0;
  for (const row of pending) {
    const r = { machineId: row.machine_id, projectId: row.project_id };
    await thin(inTx, r);
    const erased = await inTx(async (tx) => {
      if (!(await claimErase(tx, r)) || (await projectGet(tx, r)) !== undefined) return false;
      const ask = await askOf(tx, r);
      await erase(tx, erasing, r);
      await addedErased(tx, erasing, r, ask?.added);
      await settleTrains(tx, [r]);
      if (ask) await tellErased(tx, r, ask);
      return true;
    });
    if (erased) n++;
  }
  return n;
}

/**
 * What is stored of the folder and Git history (`hosted/b/<id>…`) of the repos `added` to the deleted bot `r`, dropped:
 * not of one that another bot holds, nor of one that is a bot of its own. Once `r` is erased and its checkouts are
 * forgotten, and as the whole workspace, never as one person sees it.
 */
export async function addedErased(tx: Tx, erasing: Erasing, r: ProjectRef, added: readonly string[] = []): Promise<void> {
  for (const projectId of added) {
    const at = `hosted/b/${projectId}`;
    const gone = await tx`delete from hosted_copies where (at = ${at} or starts_with(at, ${`${at}/`}))
      and not exists (select 1 from projects where project_id = ${projectId}) and not exists (select 1 from repos where checkout_project_id = ${projectId})`;
    if (gone.count > 0) await erasing.erased(tx, { machineId: r.machineId, projectId }, { recordings: [], blobs: [], skillBundles: [], folderCopies: [projectId] });
  }
}

const strings = async (rows: Promise<{ v: string }[]>) => (await rows).map((row) => row.v);

/** The project's sessions, by the rows that name them. */
async function threadsOf(tx: Tx, r: ProjectRef): Promise<string[]> {
  const [m, p] = [r.machineId, r.projectId];
  const threads = new Set<string>();
  for (const found of [
    await strings(tx<{ v: string }[]>`select thread_id as v from threads where machine_id = ${m} and project_id = ${p}`),
    await strings(tx<{ v: string }[]>`select thread_id as v from leads where machine_id = ${m} and project_id = ${p}`),
    await strings(tx<{ v: string }[]>`select thread_id as v from session_prompts where machine_id = ${m} and project_id = ${p}`),
    await strings(tx<{ v: string }[]>`select thread_id as v from memory_refreshes where machine_id = ${m} and project_id = ${p} and thread_id is not null`),
    await strings(tx<{ v: string }[]>`select thread_id as v from memory_tidies where host_machine = ${m} and host_project = ${p} and thread_id is not null`),
  ]) {
    for (const t of found) threads.add(t);
  }
  return [...threads].sort();
}

/**
 * What a `LEAVE_JOB` takes off a computer: a project of its node, the erased bot's folder there when that is one, and the
 * bot's sessions in it: its lead's, if it ran there last, and its agents' that have a worktree still. Without a
 * `projectId` only the sessions, `tries` counting those at worktrees the computer kept.
 */
export type Leave = { machineId: string; projectId?: string; folder?: string; threads: string[]; removeWorktrees?: boolean; removeFolder?: boolean; tries?: number };

/** The bot's projects on the team's other computers: its own folder's and its added repos', where its lead or an agent ran. */
export async function elsewhere(tx: Tx, r: ProjectRef): Promise<Leave[]> {
  const rows = await tx<{ m: string; p: string; folder: string | null; threads: string[] }[]>`
    select x.m, x.p, max(x.folder) as folder, coalesce(jsonb_agg(distinct x.thread) filter (where x.thread is not null), '[]') as threads from (
      select run_machine_id as m, node_project_id as p, case when repo_name = '' then workspace_root end as folder, null as thread
      from project_checkouts where bot_machine_id = ${r.machineId} and bot_project_id = ${r.projectId}
      union all
      select thread_machine, project_id, null, thread_id from leads where machine_id = ${r.machineId} and project_id = ${r.projectId} and thread_machine is not null
      union all
      -- One just launched, of which its computer said nothing yet, is in its task's repo.
      select k.data #>> '{threadRef,machineId}', coalesce(h.project_id, a.checkout_project_id, k.project_id), null, k.thread_id
      from tasks k left join threads h on h.team_id = k.team_id and h.thread_id = k.thread_id and h.machine_id = k.data #>> '{threadRef,machineId}'
        left join repos a on a.team_id = k.team_id and k.data ->> 'repoId' = 'R' || a.n
      where k.machine_id = ${r.machineId} and k.project_id = ${r.projectId} and k.thread_id is not null and k.worktree is distinct from 'removed'
    ) x where x.m not in (${r.machineId}, ${RUNNER_ID}) and x.m not like 'removed:%' group by 1, 2 order by 1, 2`;
  return rows.map((row) => ({ machineId: row.m, projectId: row.p, ...(row.folder === null ? {} : { folder: row.folder }), threads: row.threads }));
}

type GoneSpan = { label_id: string | null; start_ms: string };

/** Uncounts the spans `gone`, then deletes each of their labels no other span uses: one statement, not a round trip each. */
async function spansGone(tx: Tx, gone: GoneSpan[]): Promise<void> {
  if (gone.length === 0) return;
  await changedHours(tx, gone.map((row) => Number(row.start_ms)));
  await countSpans(tx, -gone.length);
  const labels = [...new Set(gone.flatMap((row) => (row.label_id === null ? [] : [String(row.label_id)])))];
  if (labels.length === 0) return;
  await tx`delete from time_labels l where l.id in (select jsonb_array_elements_text(${JSON.stringify(labels)}::text::jsonb)::bigint)
    and not exists (select 1 from time_spans s where s.label_id = l.id and s.label_id is not null)`;
}

/** Rows of the bot's time spans or events each of `thin`'s transactions deletes. Tests set a smaller one. */
export const THIN_BATCH = { rows: 2_000 };

/**
 * Deletes the bulk of `r`'s time spans and events ahead of its erase, a batch per transaction of its own (`inTx`),
 * each with a batch's turn (`thinTurn`): the erase holds the team's time writer lock until it commits, and deleting a big
 * bot's spans and events under it would hold that lock too long. A batch of spans takes
 * that lock for itself alone, a moment, as every writer of the time tables does; then the erase finds little left.
 * Another caller's batches take turns with these, neither stopping: one that stopped at the other's batch would leave
 * the bulk to its erase under the writer lock. It
 * stops when an erase has the delete's turn (that one finishes it) or the delete is done. Run once the node has
 * forgotten the bot, before its erase; what a pass meanwhile writes of it, the erase takes.
 */
export async function thin(inTx: <T>(work: (tx: Tx) => Promise<T>) => Promise<T>, r: ProjectRef): Promise<void> {
  const [m, p, key, n] = [r.machineId, r.projectId, projectKey(r), THIN_BATCH.rows];
  const threadsJson = JSON.stringify(await inTx((tx) => threadsOf(tx, r)));
  const batches: ((tx: Tx) => Promise<number>)[] = [
    async (tx) => {
      await lockTimeWriter(tx);
      const gone = await tx<GoneSpan[]>`delete from time_spans where id in
        (select id from time_spans where machine_id = ${m} and project_id = ${p} limit ${n}) returning label_id, start_ms`;
      await spansGone(tx, gone);
      return gone.length;
    },
    async (tx) => {
      await lockTimeWriter(tx);
      const gone = await tx<GoneSpan[]>`delete from time_spans where id in (select id from time_spans
        where machine_id = ${m} and thread_id = any(array(select jsonb_array_elements_text(${threadsJson}::text::jsonb))) limit ${n}) returning label_id, start_ms`;
      await spansGone(tx, gone);
      return gone.length;
    },
    async (tx) => (await tx`delete from events where seq in
      (select seq from events where machine_id = ${m} and project_id = ${p} and type != 'project.removed' limit ${n})`).count,
    async (tx) => (await tx`delete from events where seq in
      (select seq from events where project_ref = ${key} and type != 'project.removed' limit ${n})`).count,
  ];
  for (const batch of batches) {
    for (;;) {
      const gone = await inTx(async (tx) => ((await thinTurn(tx, r)) ? await batch(tx) : -1));
      if (gone < 0) return;
      if (gone < n) break;
    }
  }
}

/**
 * Erases what the hub keeps of the project `r`, and its mark. Run once its node has forgotten it, first in its
 * transaction: before the project is forgotten and before any event (see the lock order above).
 */
export async function erase(tx: Tx, erasing: Erasing, r: ProjectRef): Promise<void> {
  aProject(r);
  await setupErased(tx, r);
  const [m, p, key] = [r.machineId, r.projectId, projectKey(r)];
  const recordings = await strings(tx<{ v: string }[]>`select session_id as v from browser_sessions where machine_id = ${m} and project_id = ${p}`);
  // Its orders, as `W<n>`.
  const orders = await strings(tx<{ v: string }[]>`select 'W' || n as v from workstreams where machine_id = ${m} and project_id = ${p}`);
  const threads = await threadsOf(tx, r);
  // The computers it also worked on, told once this commits, or once they are back. A bot whose own computer was
  // removed has its folder there: what the delete asked of its folder and worktrees is asked there.
  const asks = await askOf(tx, r);
  const ask = r.machineId === RUNNER_ID ? asks : undefined;
  // Its lead session's copy (src/leads/copies.ts), read before its row goes.
  const leadCopies = await strings(tx<{ v: string }[]>`select thread_id as v from lead_copies where machine_id = ${m} and project_id = ${p}`);
  // What `hosted_copies` keeps of its folder off a computer of the team's, and of its Git history, dropped when no other bot shares `p`.
  const [folderAt, historyAt] = [`hosted/b/${p}/folder`, `hosted/b/${p}/history`];
  const [hasOwnFolder] = await tx`select 1 from hosted_copies where at in (${folderAt}, ${historyAt}) limit 1`;
  const folderCopies = hasOwnFolder ? [p] : [];
  // Its skills' bundles, read before their rows go.
  const bundles = await strings(tx<{ v: string }[]>`select distinct bundle_sha as v from skills where machine_id = ${m} and project_id = ${p} and bundle_sha is not null`);
  const ordersJson = JSON.stringify(orders);
  const blobs = await strings(
    tx<{ v: string }[]>`select distinct sha256 as v from attachments where project = ${key} or workstream_id in (select jsonb_array_elements_text(${ordersJson}::text::jsonb))`,
  );
  // The time writers' turn, before the first row it deletes (see the lock order above).
  await lockTimeWriter(tx);
  // An agent being started either has its session in its task's row by now, or finds the row gone (../tasks/tasks.ts).
  await tx`select 1 from tasks where machine_id = ${m} and project_id = ${p} order by n for update`;
  for (const at of await elsewhere(tx, r)) {
    await addJob(tx, LEAVE_JOB, { ...at, ...(ask?.removeWorktrees ? { removeWorktrees: true } : {}), ...(ask?.removeFolder && at.folder !== undefined && !ask.folderStays?.includes(at.machineId) ? { removeFolder: true } : {}) } satisfies Leave);
  }
  // What one being started leaves is told as its start ends, when the ask is gone: its worktree goes only if asked.
  if (asks?.removeWorktrees) {
    await tx`insert into leases (name, holder, expires_at) select ${worktreeGoes("T")}::text || k.n, 'erase', now() + interval '1 day'
      from tasks k join leases l on l.name = 'start:T' || k.n and l.expires_at > now() where k.machine_id = ${m} and k.project_id = ${p} on conflict do nothing`;
  }
  await tx`delete from queued_writes q using leads l where l.machine_id = ${m} and l.project_id = ${p}
    and l.thread_machine like 'removed:%' and q.machine_id = l.thread_machine and q.thread_id = l.thread_id`;
  await tx`delete from steers where machine_id like 'removed:%' and workstream_id in (select jsonb_array_elements_text(${ordersJson}::text::jsonb))`;
  await tx`delete from attachments where project = ${key} or workstream_id in (select jsonb_array_elements_text(${ordersJson}::text::jsonb))`;
  for (const table of BY_ORDER) await tx.unsafe(`delete from ${table} where workstream_id in (select jsonb_array_elements_text($1::text::jsonb))`, [ordersJson]);
  await tx`delete from automation_runs where automation_id in (select automation_id from automations where machine_id = ${m} and project_id = ${p})`;
  await tx`delete from automations where machine_id = ${m} and project_id = ${p}`;
  // What its agents wrote to each other: each message's recipients, then the messages.
  await tx`delete from agent_message_to where message_n in (select n from agent_messages where machine_id = ${m} and project_id = ${p})`;
  await tx`delete from agent_messages where machine_id = ${m} and project_id = ${p}`;
  // The time inspector's spans of its sessions, whose labels hold its commands, searches, URLs and paths: the spans,
  // then each label no other span uses. Each delete reads the bot's spans alone, by an index (by its bot, by its
  // sessions' threads), never the team's: scanning all of a large team's spans under the writer lock would hold it far
  // too long even for a bot with nothing left. Its threads as an array: `in (select …)` of them would be planned as
  // a read of every span of the machine. Their bulk went before, in batches (`thin`).
  const threadsJson = JSON.stringify(threads);
  await spansGone(tx, [
    ...(await tx<GoneSpan[]>`delete from time_spans where machine_id = ${m} and project_id = ${p} returning label_id, start_ms`),
    ...(await tx<GoneSpan[]>`delete from time_spans where machine_id = ${m}
      and thread_id = any(array(select jsonb_array_elements_text(${threadsJson}::text::jsonb))) returning label_id, start_ms`),
  ]);
  for (const table of BY_THREAD) await tx.unsafe(`delete from ${table} where machine_id = $1 and thread_id in (select jsonb_array_elements_text($2::text::jsonb))`, [m, threadsJson]);
  for (const table of BY_PROJECT) await tx.unsafe(`delete from ${table} where machine_id = $1 and project_id = $2`, [m, p]);
  for (const table of BY_KEY) await tx.unsafe(`delete from ${table} where project_key = $1`, [key]);
  // Its issues stay taken (BOT_KEEPS) by their ids and dates alone.
  await tx`update issue_orders set data = (data - 'why') || '{"labelledBy": ""}'::jsonb where machine_id = ${m} and project_id = ${p}`;
  // Its variables and its orders', with what machines hold of them (src/vault/deliver.ts).
  await variablesGone(tx, r);
  // What the host service keeps of it in rows that stay.
  await botErased(tx, r);
  await tx`delete from project_checkouts where bot_machine_id = ${m} and bot_project_id = ${p}`;
  await tx`delete from lead_orphans where bot_machine_id = ${m} and bot_project_id = ${p}`;
  await movesErased(tx, r);
  await tx`delete from lead_unsent_messages where bot_machine_id = ${m} and bot_project_id = ${p}`;
  if (folderCopies.length > 0) {
    await tx`delete from hosted_copies where (at in (${folderAt}, ${historyAt}) or starts_with(at, ${`hosted/b/${p}/old/`}) or starts_with(at, ${`hosted/b/${p}/new/`}))
      and not exists (select 1 from projects where project_id = ${p} and not (machine_id = ${m} and project_id = ${p}))`;
  }
  // Its landed changes, the person's touches on it, its checkout's origin, and each repo nothing else has (metrics).
  await forgetMetrics(tx, r);
  await tx`delete from project_asks where (from_machine_id = ${m} and from_project_id = ${p}) or (to_machine_id = ${m} and to_project_id = ${p})`;
  // The outside agents' connections that picked it.
  await outsideBotErased(tx, r);
  // The event log: its chat's messages and its tasks' events ride under `data.projectRef` (`project_ref`, which a
  // task's on fleetd's computers names alone); the rest name it at the top. Each by its index: `data #>> …` is no
  // index's under row security, so it would read every event of the team. Its project.removed stays: open apps read the log
  // after it to drop the project.
  await tx`delete from events where machine_id = ${m} and project_id = ${p} and type != 'project.removed'`;
  await tx`delete from events where project_ref = ${key} and type != 'project.removed'`;
  // Without its name, as nothing else of it stays: the removal says only which id went from which machine.
  await tx`update events set data = (data - 'data') || jsonb_build_object('summary', ${erasedSummary(m)}::text)
    where type = 'project.removed' and machine_id = ${m} and project_id = ${p}`;
  await tx`delete from project_erases where machine_id = ${m} and project_id = ${p}`;
  // A file another chat or order holds too stays.
  const kept = new Set(await strings(tx<{ v: string }[]>`select distinct sha256 as v from attachments where sha256 in (select jsonb_array_elements_text(${JSON.stringify(blobs)}::text::jsonb))`));
  // A bundle another project's skill holds too stays.
  const held = new Set(await strings(tx<{ v: string }[]>`select distinct bundle_sha as v from skills where bundle_sha in (select jsonb_array_elements_text(${JSON.stringify(bundles)}::text::jsonb))`));
  await erasing.erased(tx, r, {
    recordings,
    blobs: blobs.filter((b) => !kept.has(b)),
    skillBundles: bundles.filter((b) => !held.has(b)),
    leadCopies,
    ...(folderCopies.length ? { folderCopies } : {}),
  });
}

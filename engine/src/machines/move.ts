// A removed machine's bots move to fleetd's computers (the team's `hosted` machine) rather than go with it: removing a
// computer never deletes a bot. In machine_remove's transaction (./remove.ts), before the machine's own rows go
// (./forget.ts), each bot on it is re-keyed from the machine to `hosted`: its chat and its search, memory, skills,
// settings, picture, profiles, approvals, MCP servers, automations, orders and their tasks, trains and artifacts.
//
// Its variables and its orders' in the vault move too, each still bound to the scope it was sealed under
// (`sealed_scope`, until its next write seals it again): its envelope names it, and wouldn't open under the new one.
// The bot's list of its variables (`project_env`) moves for those the vault holds. Its decisions move with their scope.
//
// What stays behind, and goes with the machine's rows: its lead's session and every session's row (they ran on the
// computer: its next message starts a lead on fleetd's computers, with its chat and memory), its slots and breaker
// marks, a clone running onto it, and a variable an older app sealed to that computer's own key, whose value only it held.
// The record of work done stays under the machine's id (./forget.ts KEEPS). Its agents still running there end as
// failed, saying why, for its lead to start again. Its folder and any repo checked out only on the computer stay on that
// computer's disk; a repo on GitHub is cloned again for the bot there, as for any bot on fleetd's computers, and one on
// none was copied with its whole Git history before (./bring.ts).
import type { Task } from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { ToolError } from "fleetd/shared/errors";
import type { Tx } from "../area.ts";
import { recordActivity } from "../chat/activity.ts";
import { hasFolderCopy } from "../leads/folders.ts";
import { historyGet } from "../leads/kept_history.ts";
import { outsideBotsMoved } from "../plugs.ts";
import { botFolder, machineTables } from "../plugs/machines.ts";
import { setupMoved } from "../projects/setups.ts";
import { hostRepo } from "../projects/store.ts";
import { follower } from "../tasks/follow.ts";
import { oneStatement } from "./forget.ts";

/** Tables with a bot's rows by machine and project that move with it. */
export const MOVES = [
  "projects", "project_settings", "project_avatars", "project_icons", "project_profiles", "ai_picks", "project_approvals", "project_auto_approved",
  "project_sites", "project_setup_changes", "prompt_overrides", "repos", "work_projects", "chat_projects", "chat_reads", "chat_inbox_answers", "chat_messages", "chat_activity", "memory_changes",
  "chat_message_pins", "chat_find_words", "chat_find_filled", "doc_find_words", "chat_said", "chat_status_lines", "chat_unanswered", "chat_touches", "checklists", "memory_files", "memory_lines",
  "memory_refresh_lines", "skills", "skill_versions", "skill_uses", "artifact_versions", "artifact_seen", "browser_sessions", "browser_signins", "mcp_servers",
  "mcp_oauth", "mcp_secret_forgets", "mcp_failed_tests", "automations", "workstreams", "research_owed", "tasks", "agent_messages", "issue_orders", "order_env",
  "github_order_tokens", "github_order_read_tokens", "host_order_tokens", "host_order_read_tokens", "trains", "train_watches", "vault_items", "vault_shares", "lead_triggers", "lead_wakes", "lead_unanswered", "lead_owed", "lead_follow_up", "lead_run_inputs", "lead_copies",
  // These commands follow their bot by its foreign key. The computer running them stays the same.
  "machine_runs", "personal_computer_runs",
] as const;

/** Tables with `machine_id` and `project_id` whose rows stay: the machine's, its sessions', or the record of work done. */
export const STAYS = [
  // Whether it is limited to chosen people, and who they are: what stays is theirs still. `moveBots` copies both to where it goes.
  "bot_limits", "bot_people",
  // Its lead's and sessions' rows (`leads` rows running elsewhere or carrying a copy are preserved in `moveBots`).
  "leads", "lead_mcp", "lead_carried", "lead_moves", "lead_transcript_copies", "bot_folder_copies", "threads", "session_prompts", "screen_waits", "approval_checks", "memory_imports",
  "memory_refreshes", "vault_imports", "project_env", "project_setup_clones",
  // The machine's slots and breaker, and its own marks.
  "slot_claims", "slot_moves", "slot_shares", "task_breaker_deaths", "task_breaker_holds", "project_erases",
  // Its ports' share links: they open that machine's ports, so they never move (./forget.ts clears them).
  "share_links",
  // The record of work done (./forget.ts KEEPS).
  "changes", "metric_merges", "metric_touches", "metric_origin_asks", "metric_project_repos", "time_digests",
  "time_orders", "time_spans", "time_project_hours", "time_project_days", "vault_audit", "audit_log", "usage_facts", "usage_facts_daily", "usage_tokens",
  // The event log: what happened where it happened (its thread_id and project_id, as its data says).
  "events",
] as const;

/** Tables with a bot's rows by `project_key` (`<machine>/<project>`) that move with it. */
const BY_KEY = [["requests", "project_key"], ["legacy_asks", "project_key"], ["decisions", "project_key"], ["attachments", "project"]] as const;

/** What a moved bot's Activity entry says when its original machine is removed. `folder`: a bot with no GitHub repo
 * works in a folder of its own, of which fleetd has a saved copy, one with the repo's Git history, or none; what it lacks
 * is on that computer's disk. */
export const movedLine = (machine: string, folder?: "history" | "saved" | "none") => {
  const removed = `${machine} was removed from this workspace. This bot carries on elsewhere with its chat`;
  if (folder === "history") return `${removed}, memory, files and Git history as last saved. Where the next computer has commits of its own, they stay there on branches named before-…. Whatever wasn't saved, such as installed packages, stays on ${machine}.`;
  if (folder === "saved") return `${removed}, memory and files as last saved. Whatever wasn't saved, such as the Git history on ${machine}, stays on that computer.`;
  return `${removed} and memory.${folder === "none" ? ` fleetd has no saved copy of its files: they stay on ${machine}.` : ""}`;
};

/**
 * What of a moving table stays behind, and goes with the machine's rows. An order whose agents also run on fleetd's
 * computers (src/machines/guests.ts) has its variables on record there under the same key: that record stands, since it
 * says what those computers hold, and a token is taken back there by its fingerprint. No value is lost with the other:
 * it is no more than the name and fingerprint of what the removed computer held. The newest value is the vault's, whose
 * next pass brings it there (src/vault/deliver.ts).
 */
const EXCEPT: Partial<Record<string, string>> = {
  order_env: `not exists (select 1 from order_env h where h.machine_id = $2 and h.project_id = order_env.project_id
    and h.workstream_id = order_env.workstream_id and h.name = order_env.name)`,
  // A token the removed computer itself was handed: nothing is left there to renew it on (src/hosts/order_tokens.ts).
  host_order_tokens: "checkout_machine_id <> $1",
  host_order_read_tokens: "checkout_machine_id <> $1",
};

/** `data` with the machine it names, at its top and in its `projectRef`, turned from `$1` to `$2`. */
const DATA = `case when data #>> '{projectRef,machineId}' = $1 then jsonb_set(data, '{projectRef,machineId}', to_jsonb($2::text)) else data end`;
const fixData = `case when data ->> 'machineId' = $1 then jsonb_set(${DATA}, '{machineId}', to_jsonb($2::text)) else ${DATA} end`;

/** A message's words with their chat's token (src/chat/find.ts, `chatToken`) turned from `$1`'s to `$2`'s: its search ANDs it in. */
const chatOn = (machine: string) => `'~c' || team_id || '/' || ${machine}::text || '/' || project_id`;
const movedWords = `ts_delete(fts, ${chatOn("$1")}) || array_to_tsvector(array[${chatOn("$2")}])`;

/** Which of `tables` have a `data` column. */
async function withData(tx: Tx, tables: readonly string[]): Promise<Set<string>> {
  const rows = await tx<{ table_name: string }[]>`select table_name from information_schema.columns
    where table_schema = current_schema() and column_name = 'data' and table_name in (select jsonb_array_elements_text(${JSON.stringify(tables)}::text::jsonb))`;
  return new Set(rows.map((r) => r.table_name));
}

/**
 * Moves every bot on `m` to fleetd's computers, before `m`'s rows go; their ids and titles, oldest first. A bot whose
 * id fleetd's computers already have, or keep a deleted limited bot's record under, is refused, and nothing moves. Its
 * chat is told with `sayMoved`, once the move committed.
 */
export async function moveBots(tx: Tx, clock: Clock, m: string): Promise<{ projectId: string; title: string }[]> {
  await setupMoved(tx, m, RUNNER_ID);
  // Any agent still running on the removed computer (whether its bot was keyed under `m` or elsewhere) ends as failed.
  const live = await tx<{ data: Task }[]>`select data from tasks where state not in ('done', 'failed', 'cancelled')
    and data #>> '{threadRef,machineId}' = ${m} order by n for update`;
  const follow = follower(clock);
  for (const { data: task } of live) await follow.fail(tx, task, `${m} was removed from this workspace while this agent ran on it`, undefined);
  // Wait for command inserts holding a foreign key lock before the move takes its snapshot.
  const bots = await tx<{ project_id: string; title: string | null; root: string | null; taken: boolean; kept: boolean }[]>`
    select project_id, data ->> 'title' as title, data ->> 'workspaceRoot' as root,
      exists (select 1 from projects h where h.machine_id = ${RUNNER_ID} and h.project_id = p.project_id) as taken,
      exists (select 1 from bot_limits h where h.machine_id = ${RUNNER_ID} and h.project_id = p.project_id) as kept
    from projects p where machine_id = ${m} order by project_id for update`;
  if (bots.length === 0) return [];
  const ids = bots.map((b) => b.project_id);
  const idsJson = JSON.stringify(ids);
  const taken = bots.find((b) => b.taken);
  if (taken) {
    throw new ToolError("invalid", `${m}'s bot ${taken.project_id} can't move: a bot already has its id.`, "Delete one of the two bots, then remove the machine again.");
  }
  // A deleted bot that was limited has its record there under that id, for its own people alone: this one takes neither.
  const kept = bots.find((b) => b.kept);
  if (kept) {
    throw new ToolError("invalid", `${m}'s bot ${kept.project_id} can't move: the record of a deleted bot has its id.`, `Delete ${m}'s bot ${kept.project_id}, then remove the machine again.`);
  }
  // Completions lock their run before writing Activity. Wait for those writes too, so the
  // move sees them, and later completions see the bot's new machine.
  await tx`select 1 from machine_runs where bot_machine = ${m} for update`;
  await tx`select 1 from personal_computer_runs where bot_machine = ${m} for update`;
  // A vault item's envelope is bound to its scope as it was sealed (fleetd hub/vault/item.ts `bindingOf`): kept as it
  // is, as the vault's own move to one team kept it.
  await tx`update vault_items set sealed_scope = case scope
      when 'project' then 'project:' || machine_id || '/' || project_id
      else 'order:' || machine_id || '/' || project_id || '/' || coalesce(workstream_id, '') end
    where machine_id = ${m} and scope in ('project', 'order') and sealed_scope is null
      and project_id in (select jsonb_array_elements_text(${idsJson}::text::jsonb))`;
  // Every table's rows in one statement, not one a table and bot.
  const moves = [...MOVES, ...machineTables().botMoved];
  const data = await withData(tx, [...moves, ...BY_KEY.map(([t]) => t)]);
  const movedBots = "(select jsonb_array_elements_text($3::text::jsonb) as id)";
  await tx.unsafe(
    oneStatement([
      ...moves.map((table) => {
        // The run tables reference projects, so their bot_machine must change in this same statement.
        const column = table === "machine_runs" || table === "personal_computer_runs" ? "bot_machine" : "machine_id";
        return `update ${table} set ${column} = $2${data.has(table) ? `, data = ${fixData}` : ""}${table === "chat_find_words" ? `, fts = ${movedWords}` : ""} where ${column} = $1 and project_id in ${movedBots}${EXCEPT[table] ? ` and ${EXCEPT[table]}` : ""}`;
      }),
      // `<machine>/<project>` to `<hosted>/<project>`.
      ...BY_KEY.map(
        ([table, column]) =>
          `update ${table} set ${column} = $2 || substr(${column}, length($1) + 1)${data.has(table) ? `, data = ${fixData}` : ""} where ${column} in (select $1 || '/' || p.id from ${movedBots} p)`,
      ),
    ]),
    [m, RUNNER_ID, idsJson],
  );
  // Then, in one statement, where it reaches past those tables. Its variables the vault holds, now there, are listed
  // there; one sealed to the computer's own key stays with it. A decision scoped to the bot is found by its scope
  // (`scope_id`, as the ledger's `scopeColumns` writes it). A checkout it holds, its asks, its memory tidies.
  // The wake for its lead's news (`lead_triggers`, moved above): left behind, it finds none, and a lead that already
  // ran elsewhere hears that its agent ended with the computer only at somebody's next message. One already claimed still
  // holds the old key: its claim goes, so what that run did is undone and the job runs again as it is now.
  const of = (column: string) => `${column} in ${movedBots}`;
  await tx.unsafe(
    oneStatement([
      `insert into bot_limits (machine_id, project_id, limited_by, limited_ms) select $2, project_id, limited_by, limited_ms from bot_limits where machine_id = $1 and ${of("project_id")}`,
      `insert into bot_people (machine_id, project_id, person_id, added_by, added_ms) select $2, project_id, person_id, added_by, added_ms from bot_people where machine_id = $1 and ${of("project_id")}`,
      `update events e set machine_id = $2, data = jsonb_set(jsonb_set(e.data, '{machineId}', to_jsonb($2::text)),
          '{data,projectRef,machineId}', to_jsonb($2::text)) from workstreams w
        where w.machine_id = $2 and ${of("w.project_id")} and e.seq = w.draft_event and e.machine_id = $1
          and e.project_id = w.project_id and e.type = 'chat.activity'`,
      `update project_env e set machine_id = $2 where e.machine_id = $1 and ${of("e.project_id")}
        and exists (select 1 from vault_items v where v.machine_id = $2 and v.project_id = e.project_id and v.scope = 'project' and v.env_name = e.name and v.deleted_ms is null)`,
      `update decisions set scope_id = $2 || substr(scope_id, length($1) + 1), data = jsonb_set(data, '{scope,projectRef,machineId}', to_jsonb($2::text))
        where scope_kind = 'project' and scope_id in (select $1 || '/' || p.id from ${movedBots} p)`,
      `update repos set checkout_machine_id = $2 where checkout_machine_id = $1 and ${of("checkout_project_id")}`,
      // The other bots' variables shared with it name it where it is now (`meta.usedBy`, src/vault/share.ts).
      `update vault_items v set meta = jsonb_set(v.meta::jsonb, '{usedBy}', (
          select jsonb_agg(case when u ->> 'machineId' = $1 and ${of("u ->> 'projectId'")} then jsonb_set(u, '{machineId}', to_jsonb($2::text)) else u end order by n)
          from jsonb_array_elements(v.meta::jsonb -> 'usedBy') with ordinality as named(u, n)))::text
        where v.meta::jsonb -> 'usedBy' @> jsonb_build_array(jsonb_build_object('machineId', $1::text))`,
      `update project_asks set from_machine_id = case when from_machine_id = $1 and ${of("from_project_id")} then $2 else from_machine_id end,
          to_machine_id = case when to_machine_id = $1 and ${of("to_project_id")} then $2 else to_machine_id end
        where (from_machine_id = $1 and ${of("from_project_id")}) or (to_machine_id = $1 and ${of("to_project_id")})`,
      `update memory_tidies set host_machine = $2 where host_machine = $1 and ${of("host_project")}`,
      `update project_checkouts set bot_machine_id = $2 where bot_machine_id = $1 and ${of("bot_project_id")}`,
      `update lead_orphans set bot_machine_id = $2 where bot_machine_id = $1 and ${of("bot_project_id")}`,
      `update lead_unsent_messages set bot_machine_id = $2 where bot_machine_id = $1 and ${of("bot_project_id")}`,
      `update jobs set data = ${DATA}, ${["claim", "leased_until", "started_at"].map((c) => `${c} = case when kind = 'leads.wake_flush' then null else ${c} end`).join(", ")}
        where (kind = 'leads.stop' or (kind = 'leads.chat_message' and leased_until is null)
          or (kind = 'leads.fresh' and exists (select 1 from workstreams w where w.machine_id = $2
            and w.project_id = jobs.data #>> '{projectRef,projectId}' and w.draft_event is not null
            and jobs.data -> 'triggers' @> jsonb_build_array(jsonb_build_object('kind', 'intent', 'workstreamId', 'W' || w.n))))
          or kind in ('leads.wake_flush', 'chat.inbox_answer'))
        and data #>> '{projectRef,machineId}' = $1 and ${of("data #>> '{projectRef,projectId}'")}`,
      // Preserve leads already running on another machine (re-keyed without interrupting them), and leads that were
      // running on `m` with a session copy in `lead_copies` (kept with `thread_machine = m` for immediate `leads.move`).
      `update leads set machine_id = $2, thread_machine = case when thread_machine = $2 then null else thread_machine end
        where machine_id = $1 and ${of("project_id")} and thread_machine is not null and thread_machine <> $1`,
      `update leads l set machine_id = $2, thread_machine = $1
        where l.machine_id = $1 and ${of("l.project_id")} and coalesce(l.thread_machine, l.machine_id) = $1
          and exists (select 1 from lead_copies c where c.machine_id = $2 and c.project_id = l.project_id and c.thread_id = l.thread_id)`,
    ]),
    [m, RUNNER_ID, idsJson],
  );
  // The outside agents' connections that picked it.
  await outsideBotsMoved(tx, m, RUNNER_ID, ids);
  // Its folder, where fleetd's computers keep a bot's: what the computer held of it stays there.
  for (const b of bots) {
    const to = await botFolder(tx, b.project_id, b.root ?? b.project_id);
    await tx`update projects set data = jsonb_set(data, '{workspaceRoot}', to_jsonb(${to}::text)), search = ${`${b.title ?? ""}\n${to}`}
      where machine_id = ${RUNNER_ID} and project_id = ${b.project_id}`;
  }
  return bots.map((b) => ({ projectId: b.project_id, title: b.title ?? b.project_id }));
}

/**
 * Bot `projectId`, moved off `m`, says so in its chat: in a transaction of its own after the move's, since a chat line
 * takes some twenty statements and a computer may hold many bots.
 */
export const sayMoved = async (tx: Tx, clock: Clock, m: string, projectId: string) => {
  const ownFolder = (await hostRepo(tx, { machineId: RUNNER_ID, projectId })) === undefined;
  const saved = async () => (!(await hasFolderCopy(tx, projectId)) ? "none" : (await historyGet(tx, projectId)) ? "history" : "saved");
  const text = movedLine(m, ownFolder ? await saved() : undefined);
  return recordActivity(tx, clock, { machineId: RUNNER_ID, projectId }, { kind: "lead", label: `${m} removed from workspace`, detail: text, text, source: `machines:moved:${m}:${clock.now()}` }).then((r) => r.message);
};

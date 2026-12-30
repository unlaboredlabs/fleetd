// What a removed machine leaves behind, cleared by machine id (the hub store's `forgetMachine`): machine_remove
// runs it in its transaction (./remove.ts), and the link runs it again when a removed machine's link ends
// (src/link/rows.ts `forgetRevoked`), as the hub's `forgetIfRevoked` does, so nothing its link wrote in between
// stays. Its own file, importing no area, so the link can call it without a cycle.
import type { Tx } from "../area.ts";
import { machineTables } from "../plugs/machines.ts";

/**
 * The tables the store's `machineRemove` clears by `machine_id`: the machine itself, what its node reported and what
 * the hub holds for it. `machines`, `node_keys` and open join codes go first, with the link's lock
 * (src/link `removeMachine`). test/machines/remove.test.ts holds every table with a `machine_id` to this list or
 * KEEPS, and private code's tables to `machineTables` (src/plugs/machines.ts), which `forget` clears with these.
 */
export const MACHINE_TABLES = [
  // The spent join codes: the link's `removeMachine` takes the open ones.
  "enroll_tokens", "machine_roles", "slot_machine_caps", "slot_shares", "slot_claims", "slot_moves", "shell_cursors", "projects", "project_settings",
  "project_env", "project_avatars", "project_icons", "project_setup_changes", "project_setup_clones", "project_profiles", "ai_picks",
  "work_projects", "metric_project_repos", "metric_origin_asks", "threads", "thread_accounts", "task_threads", "session_prompts",
  "queued_writes", "wakes", "steers", "chat_projects", "chat_reads", "chat_inbox_answers", "chat_messages", "chat_activity", "memory_changes", "checklists", "leads", "lead_mcp", "approval_checks", "automations",
  "trains", "train_watches", "order_env", "research_owed", "github_order_tokens", "github_order_read_tokens", "host_order_tokens", "host_order_read_tokens", "mcp_servers", "mcp_oauth",
  "mcp_secret_forgets", "mcp_failed_tests", "memory_imports", "memory_refreshes", "memory_refresh_lines", "project_approvals",
  "project_auto_approved", "project_sites", "skill_versions", "skill_uses", "artifact_versions", "artifact_seen", "browser_sessions", "browser_signins",
  "screen_waits", "mac_removals", "vault_shares", "vault_deliveries", "vault_imports",
  // The stall watchdog's marks of a run told stalled (src/tasks/watchdog/watchdog.ts).
  "task_stalls",
  // The sweep's marks of a session nobody owns and of a task told its machine is unreachable (src/tasks/sweep/sweep.ts).
  "task_unowned", "task_unreachable",
  // The box_work events told to a task's lead (src/tasks/box_work.ts).
  "task_box_work",
  // Its ended tasks' kept steps (src/tasks/kept.ts).
  "task_steps",
  // The orders each project's lead acted on, which say whom its chat messages are for (src/chat/whom.ts).
  "chat_touches",
  // Its chats' pinned messages, and their search's words and how far those are filled (src/chat/pins.ts, src/chat/find.ts).
  "chat_message_pins", "chat_find_words", "chat_find_filled", "doc_find_words",
  // What the hub keeps of the machine in memory or in files under its home, here the other areas' rows: a live
  // screen's last step and its watchers, an approved command waiting for its node, what a chat last said, its
  // projects' prompt overrides, memory files and skills, and their leads' pending wakes and cut-off turns.
  "browser_steps", "browser_watches", "chat_gated", "chat_said", "chat_status_lines", "chat_unanswered", "prompt_overrides", "memory_files", "memory_lines", "skills",
  "lead_triggers", "lead_wakes", "lead_carried", "lead_unanswered", "lead_owed", "lead_follow_up", "lead_run_inputs",
  // A clone running onto it, which can't finish now.
  "project_clones",
  // Its machine breaker: whether it is open, the deaths it counted and the agents it holds.
  "task_breakers", "task_breaker_deaths", "task_breaker_holds",
  // A regeneration of a PR's generated files waiting to run on it: the train ends it as failed (src/train/regen.ts).
  "train_regens",
  // Its lead calls' kept answers, for a call sent again (src/leads/once.ts).
  "lead_calls_once",
  // Its ports' share links, which open nothing once it is gone (src/share_links/): a visitor reads that there's no such preview.
  "share_links",
  // Its last node update (./node_update.ts).
  "node_updates",
  // Its bots' copies of their lead sessions (src/leads/copies.ts).
  "lead_copies",
  // Its bots' leads moved elsewhere while it is down (src/leads/failover.ts) and displaced threads to stop on reconnect.
  "lead_moves", "lead_orphans", "lead_transcript_copies", "bot_folder_copies",
  // A person's sign-in waiting for its code on it (src/vault/model_tools.ts), which can't end there now.
  "model_signin_on",
  // The Google sends allowed to its sessions and not used yet (src/google/call.ts).
  "google_grants",
] as const;

/** Tables with a `machine_id` the removal keeps (the store's MACHINE_KEEPS): the record of work done. */
export const KEEPS = [
  "events", "time_spans", "time_digests", "time_project_hours", "time_project_days", "time_orders", "time_lead_runs", "time_wakes", "metric_merges", "metric_touches",
  "workstreams", "tasks", "agent_messages", "changes", "project_erases", "pair_codes", "vault_audit", "audit_log",
  // Which GitHub issue opened which order, kept with the orders: its labelling never opens a second one.
  "issue_orders",
  // The link's: its row goes with its last heartbeat when it is linked, and with `removeMachine` when it isn't.
  "machine_links",
  // The node keys of machines removed (src/link/enrol.ts `removedKey`): a removal adds its row, never clears it.
  "removed_node_keys",
  // The Usage page's counts (src/status/usage/fold.ts): what was done on it, as the orders and tasks they count.
  "usage_facts", "usage_facts_daily", "usage_tokens",
  // Its bots limited to chosen people, and who is on them: what is kept above of a limited bot stays theirs.
  "bot_limits", "bot_people",
  // Where its bots worked: whose what is kept above was.
  "bot_places",
] as const;

/**
 * The store's `forgetMachine`, past what the link's `removeMachine` took. How many rows went. One statement instead of a
 * round trip per table, keeping forced removal's transaction short.
 */
export async function forget(tx: Tx, m: string): Promise<number> {
  const deletes = [
    "delete from automation_runs where automation_id in (select automation_id from automations where machine_id = $1)",
    ...[...MACHINE_TABLES, ...machineTables().machineGone].map((table) => `delete from ${table} where machine_id = $1`),
    // As `projectRemove` does for each project: a repo whose checkout was on it goes too.
    "delete from repos where machine_id = $1 or checkout_machine_id = $1",
    "delete from project_asks where from_machine_id = $1",
    "delete from session_places where origin_machine = $1",
    "delete from project_checkouts where run_machine_id = $1",
    // The folders beside them (src/leads/folders.ts `besideAt`).
    "delete from hosted_copies where split_part(at, '/', 4) in ('old', 'new') and split_part(at, '/', 5) = $1",
    "delete from vault_items where machine_id = $1",
  ];
  return Number((await tx.unsafe<{ n: string }[]>(oneStatement(deletes), [m]))[0]?.n ?? 0);
}

/**
 * `writes` (deletes or updates, each on its own table) as one statement of data-modifying CTEs, the rows they took
 * summed as `n`. They all see the rows as they were before it, as the statements one after another would on tables
 * apart; a cascade between two of them runs once, at its end.
 */
export const oneStatement = (writes: readonly string[]): string =>
  `with ${writes.map((w, i) => `w${i} as (${w} returning 1)`).join(", ")} select ${writes.map((_, i) => `(select count(*) from w${i})`).join(" + ")} as n`;

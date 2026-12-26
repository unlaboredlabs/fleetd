// What erasing a project deletes, by table, and the guard that keeps a hub-wide key from being erased as a project's
// (erase.ts deletes).
import type { ProjectRef } from "../../shared/contracts.ts";

/** Tables with the project's rows by `machine_id` and `project_id`. */
export const BY_PROJECT = [
  "chat_messages", "chat_message_pins", "chat_projects", "chat_status_lines", "checklists", "leads", "lead_mcp", "lead_run_inputs", "research_owed", "chat_unanswered",
  "lead_transcript_copies", "bot_folder_copies", "approval_checks", "memory_changes", "memory_imports",
  "memory_refreshes", "memory_refresh_lines", "memory_lines", "project_auto_approved", "project_approvals", "project_sites", "skill_versions",
  "skill_uses", "browser_sessions", "screen_waits", "session_prompts", "tasks", "slot_claims", "workstreams",
  // Its saved browser sign-ins, and its MCP servers' sign-ins with what is kept of their tests and of their secrets to forget.
  "browser_signins", "mcp_oauth", "mcp_failed_tests", "mcp_secret_forgets",
  // Its ports' share links: a visitor reads that there's no such preview.
  "share_links",
  // Its model picks, its share of its machine's slots, its repos' scans and what its lead still owes.
  "ai_picks", "slot_shares", "work_projects", "metric_project_repos", "lead_follow_up", "hosted_removed",
  // Its orders' repo tokens and the vault's proposals in its chat.
  "github_order_tokens", "github_order_read_tokens", "host_order_tokens", "host_order_read_tokens", "vault_imports",
] as const;

/** Tables with rows of the project's sessions, by `machine_id` and `thread_id`. */
export const BY_THREAD = ["threads", "wakes", "queued_writes", "steers", "thread_accounts", "task_threads", "time_lead_runs", "time_wakes"];

/** Tables with the project's rows by `project_key` (`<machine>/<project>`). */
export const BY_KEY = ["requests", "legacy_asks", "decisions"];

/** Tables with rows of the project's orders, by `workstream_id`. */
export const BY_ORDER = ["project_ask_orders", "order_env", "time_orders", "time_paths", "time_order_ci"] as const;

/**
 * Every table the erase clears of the bot: the lists above and those a statement of its own takes. A table with a
 * `machine_id` and a `project_id` is here, among what the store drops with the bot (store/hub_store.ts `FORGOTTEN`) or in
 * BOT_KEEPS: a test holds each to one of them, and puts a row in each to see it go.
 */
export const ERASED = [...BY_PROJECT, ...BY_THREAD, ...BY_ORDER, "automations", "agent_messages", "time_spans", "events", "project_erases", "vault_items"] as const;

/** Tables with a `machine_id` and a `project_id` whose rows of a deleted bot stay, each with why. */
export const BOT_KEEPS = [
  // The workspace's audit log and the vault's, which name what was done and never a value: kept their own time.
  "audit_log", "vault_audit",
  // The Usage page's counts: what the workspace used stays counted.
  "usage_facts", "usage_tokens",
  // A repo's pull requests, read by repo: its train and its board show them whichever bot opened them.
  "changes",
  // A repo's merges and the work counted for them, read by repo and kept their own time (metrics/store.ts).
  "metric_merges", "metric_touches",
  // The hour digests are built again from the spans that stay, at each erase (time/store.ts `resetHours`).
  "time_digests",
  // A repo's merge train and the merges watched for it: the train's own service hands it on or ends it (train/service.ts).
  "trains", "train_watches",
  // A job on fleetd's computers, with its computer's release and its cost: the workspace's that launched it.
  "model_free_jobs",
  // Which GitHub issue opened which order: its labelling never opens a second one, for another bot that holds the repo
  // either (hub/issues).
  "issue_orders",
] as const;

/**
 * A hub-wide row's key, which no project has: a hub-wide MCP server's and skill's are an empty machine and project.
 * Erasing it as a project's would delete every hub-wide server and skill.
 */
export const hubWide = (machineId: string, projectId: string) => machineId === "" || projectId === "";

/** Refuses a hub-wide key where a project's is meant. */
export function aProject(r: ProjectRef): void {
  if (hubWide(r.machineId, r.projectId)) {
    throw new Error("an empty machine or bot id is the workspace's own, not a bot's: nothing was erased");
  }
}

import { HOSTS } from "../../shared/git_host.ts";
// What a hub's export (`fleetd export`, format.ts) does with each table of the hub's database: carried as it is,
// rebuilt on import, or left out with the reason. Every table is in exactly one list; test/transfer-tables.test.ts
// holds the three to the migrated schema, so a migration's new table fails there until it is given a place.
//
// The rule: what a hub keeps across its own restart is carried, so the hub the file loads into goes on as the old one
// would have. What signs someone or something in (keys, codes, push tokens) and what only describes processes of the
// old hub's machines at that moment is left out: people sign in again and machines join again under their ids.

/** The tables whose rows travel as they are, in the hub's own shape. */
export const CARRIED = [
  "agent_message_to",
  "agent_messages",
  "ai_connection_models",
  "ai_connections",
  "ai_models",
  "ai_picks",
  "ai_presets",
  "approval_checks",
  "artifact_versions",
  "attachments",
  "audit_log",
  "automation_runs",
  "automations",
  "browser_sessions",
  "browser_settings",
  "changes",
  "chat_message_pins",
  "chat_messages",
  "chat_pins",
  "chat_projects",
  "chat_reads",
  "chat_sections",
  "chat_status_lines",
  "checklists",
  "ci_waits",
  "claude_accounts",
  "claude_choices",
  "claude_settings",
  "decisions",
  "events",
  "github_accounts",
  "github_app",
  "github_order_read_tokens",
  "github_order_tokens",
  "host_order_read_tokens",
  "host_order_tokens",
  "issue_orders",
  "issue_watch",
  "landing_watch",
  "landings",
  "lead_follow_up",
  "lead_mcp",
  "leads",
  "legacy_asks",
  "machine_roles",
  "machine_roles_settings",
  // Each machine as machineRow leaves it: its id and name, offline, without its box key.
  "machines",
  "mcp_failed_tests",
  "mcp_oauth",
  "mcp_secret_forgets",
  "mcp_servers",
  "mcp_settings",
  "memory_changes",
  "memory_imports",
  "memory_lines",
  "memory_refresh_lines",
  "memory_refreshes",
  "memory_settings",
  "memory_tidies",
  "metric_changes",
  "metric_escapes",
  "metric_findings",
  "metric_identities",
  "metric_merges",
  "metric_pipeline",
  "metric_pr_texts",
  "metric_project_repos",
  "metric_repos",
  "metric_review_changes",
  "metric_reviews",
  "metric_touches",
  "model_accounts",
  "model_choices",
  "model_setup",
  "onepassword_tokens",
  "order_env",
  "people",
  "person_avatars",
  "profile_guide",
  "profiles",
  "project_approvals",
  "project_ask_orders",
  "project_asks",
  "project_auto_approved",
  "project_avatars",
  "project_env",
  "project_erases",
  "project_icons",
  "project_settings",
  "project_setup_changes",
  "project_setup_clones",
  "project_sites",
  "projects",
  "prompt_versions",
  "push_relay",
  "queued_writes",
  "repos",
  "requests",
  "review_bindings",
  "review_blocked",
  "review_checks",
  "review_councils",
  "review_escalations",
  "review_followups",
  "review_panels",
  "review_patch_ids",
  "review_people",
  "review_people_sent",
  "review_posts",
  "review_rebases",
  "review_rounds",
  "review_stalls",
  "review_tasks",
  "review_verdicts",
  "session_prompts",
  "share_link_settings",
  "shell_cursors",
  "sidebar_orders",
  "skill_uses",
  "skill_versions",
  "slot_machine_caps",
  "slot_settings",
  "slot_shares",
  "steers",
  "task_questions",
  "task_steps",
  "task_threads",
  "tasks",
  "thread_accounts",
  "threads",
  "time_cursors",
  "time_digests",
  "time_hours",
  "time_labels",
  "time_lead_runs",
  "time_order_ci",
  "time_orders",
  "time_paths",
  "time_rollups",
  "time_settings",
  "time_spans",
  "time_wakes",
  "tool_options",
  "train_base_configs",
  "train_fix_orders",
  "train_main_passed",
  "train_main_red",
  "train_reverts",
  "train_waits",
  "train_watch_checks",
  "train_watches",
  "trains",
  // The runs the sums still lack go with them, so the hub loaded into adds each up once and no other again.
  "usage_runs_new",
  "usage_tokens",
  "vault_audit",
  "vault_deliveries",
  "vault_imports",
  "vault_items",
  "vault_settings",
  "wakes",
  "work_claims",
  "work_projects",
  "workstreams",
] as const;

/**
 * Tables a later migration folds into others and drops. An older hub's database may still hold one: its export carries
 * it as it is, so the import runs that migration on its rows as the hub's own update would have.
 */
export const RETIRED: Record<string, string> = {
  vault_shares: "the bots a person's vault item was shared with: the one-team-vault migration makes those items the team's",
  project_profiles: "the profiles each bot allowed: the ai_picks migration pins a bot that allowed exactly one",
};

/**
 * Tables a later migration drops with all they held. An older hub's export may carry one, its secrets sealed: import
 * leaves it behind unopened, and says how many rows it left.
 */
export const DROPPED: Record<string, string> = {
  hub_links: "workspace links are gone (W789): the links a bot kept to other workspaces, their keys sealed",
};

/** The tables import fills by itself, each with how. */
export const REBUILT: Record<string, string> = {
  chat_find: "the chats' search index, filled again from the messages while the workspace runs",
  chat_find_built: "how far the chats' search index is filled: set to fill it all again",
  chat_find_config: "part of the chats' search index",
  chat_find_content: "part of the chats' search index",
  chat_find_data: "part of the chats' search index",
  chat_find_docsize: "part of the chats' search index",
  chat_find_idx: "part of the chats' search index",
  decisions_fts: "the decisions' search index, filled again from the decisions",
  decisions_fts_config: "part of the decisions' search index",
  decisions_fts_content: "part of the decisions' search index",
  decisions_fts_data: "part of the decisions' search index",
  decisions_fts_docsize: "part of the decisions' search index",
  decisions_fts_idx: "part of the decisions' search index",
  doc_find: "the reports' and files' search index, filled again from them while the workspace runs",
  doc_find_config: "part of the reports' and files' search index",
  doc_find_content: "part of the reports' and files' search index",
  doc_find_data: "part of the reports' and files' search index",
  doc_find_docsize: "part of the reports' and files' search index",
  doc_find_idx: "part of the reports' and files' search index",
  doc_find_rows: "which report or file each row of that index is: filled again with it",
  migrations_applied: "the manifest names the migrations the rows are at (`schema`); import runs the ones after them",
  prompt_renames: "made by its migration, the same on every workspace",
  usage_cursors: "how far the Usage page's counts are folded: from the start again",
  usage_facts: "the Usage page's counts, folded again from the messages, orders, agents and requests while the workspace runs",
};

/** The tables that stay behind, each with why. */
export const LEFT_OUT: Record<string, string> = {
  host_apps: "the workspace's own app on GitCafe and on Origin, and its key: the cloud has its own app on each, so an admin connects the host again there",
  google_connection: "the workspace's Google sign-ins and its own Composio key: the cloud has its own, so a person signs in to each Google account again there",
  mail_watches: "New mail's looks and its watches at the old workspace's service: the new one watches its own Google accounts",
  mail_leaving: "New mail's watches the old workspace still has to end: it ends them itself",
  mail_handled: "which mails the old workspace's bots read: New mail starts from the moment it is switched on in the new one",
  agent_keys: "keys and device sign-ins: people sign in again, agents get new keys",
  app_builds: "the phone app each device key last reported: it says so again when it links to the new workspace",
  artifact_seen: "the version of each report an agent last read: it reads the newest again before it publishes",
  attachment_uploads: "uploads that hadn't finished; their pieces stay behind too",
  bot_folder_copies: "no-repo bot folder archives live on disk beside the workspace database",
  browser_signins: "the bots' saved browser sign-ins, sealed under the old workspace's vault key: each bot's browser signs in again",
  enroll_tokens: "open join codes for machines",
  hosted_removed: "which bots were told, once, that fleetd removed hosted sandboxes and local VMs",
  lead_orphans: "displaced lead threads waiting to stop on an offline machine of the old workspace",
  lead_run_inputs: "request bindings belong only to the lead sessions on the old workspace",
  chat_unanswered: "the unanswered check's facts on the old workspace's lead sessions: the new one checks its own",
  research_owed: "research answers owed to people of the old workspace: the new one owes from its own agents' results",
  lead_transcript_copies: "masked lead conversation copies live on disk beside the workspace database",
  mac_removals: "outstanding folder removals belong to the old workspace's Mac connections",
  model_free_jobs: "jobs, their billing records and pending computer releases belong to the workspace that launched them",
  node_keys: "the machines' keys: each machine joins again",
  pair_codes: "open pairing and invite codes",
  personal_computers: "personal computers and their keys belong only to this workspace: people turn the switch on again in the new workspace",
  project_checkouts: "local checkout paths on the old workspace's machines; rebuilt as machines link or leads move",
  push_devices: "the phones' push tokens, which belong to their sign-ins",
  removed_node_keys: "the keys of machines the old workspace removed: none of them links to the new one",
  screen_waits: "a wait for a screen on one of the old workspace's machines, minutes long",
  session_places: "which machine's process hosts each screen session",
  share_links: "previews of dev servers that ran on the old workspace's machines, hours long: agents share them again",
  slot_claims: "the agent slots held on the old workspace's machines; agents claim again",
  vault_keys: "the old workspace's root key ids; the new workspace records its own",
};

/** Rows of a carried table that stay behind: the SQL that picks them, and why. */
export const ROWS_LEFT_OUT: Record<string, { where: string; why: string }> = {
  vault_settings: {
    where: "key = 'recovery_saved_ms'",
    why: "that the vault's recovery code was saved: the new workspace's root key has a new code",
  },
};

/** `?`, the cut in ms, as the ISO text a column of dates holds. */
const ISO_CUT = "strftime('%Y-%m-%dT%H:%M:%fZ', ? / 1000.0, 'unixepoch')";
/** The orders not done; a stopped one may go on. */
const OPEN_ORDERS = "SELECT 'W' || o.n FROM workstreams o WHERE o.state <> 'done'";
/** The changes still on their way: in review, in the train or in CI. */
const OPEN_CHANGES = "SELECT 'X' || c.n FROM changes c WHERE c.state NOT IN ('merged', 'abandoned', 'refused')";
const OPEN_PRS = `SELECT '${HOSTS.github.key}/' || c.repo || '/pull/' || c.pr_number FROM changes c WHERE c.state NOT IN ('merged', 'abandoned', 'refused')`;
/** The agents of the changes on their way: each one's writer and its reviewers. */
const CHANGES_TASKS = `SELECT json_extract(c.data, '$.taskId') FROM changes c WHERE c.state NOT IN ('merged', 'abandoned', 'refused') UNION SELECT r.task_id FROM review_tasks r WHERE r.change_id IN (${OPEN_CHANGES})`;
/** Whether task `t` stays in the core: not ended, ended after the cut, an agent of an order not done or of a change on its way. */
const taskStays = (t: string) =>
  `${t}.state NOT IN ('done', 'cancelled', 'failed') OR ${t}.ended_at IS NULL OR ${t}.ended_at >= ${ISO_CUT} OR ${t}.workstream_id IN (${OPEN_ORDERS}) OR 'T' || ${t}.n IN (${CHANGES_TASKS})`;
const CORE_TASKS = `SELECT 'T' || x.n FROM tasks x WHERE ${taskStays("x")}`;
/** Whether thread `h` stays: busy since the cut, a lead's (no agent's), or an agent's that stays. */
const threadStays = (h: string) =>
  `${h}.last_progress_at >= ${ISO_CUT} OR NOT EXISTS (SELECT 1 FROM tasks t WHERE t.machine_id = ${h}.machine_id AND t.thread_id = ${h}.thread_id) OR EXISTS (SELECT 1 FROM tasks t WHERE t.machine_id = ${h}.machine_id AND t.thread_id = ${h}.thread_id AND (${taskStays("t")}))`;
/** How many of each chat's newest messages stay in the core, whatever their age: what the app shows on opening it. */
export const CHAT_KEPT = 200;
/** Rows of a change on its way, or of an agent that stays. */
const changeOrTask = (t: string) => `${t}.change_id IN (${OPEN_CHANGES}) OR ${t}.task_id IN (${CORE_TASKS})`;

/**
 * A move to the cloud in two files (move.ts): the first ("core") opens the workspace there, the second ("history")
 * follows it into the open workspace. The core is what the app needs to open and work: the bots, settings, vault,
 * machines, decisions and memory whole; each chat's newest messages; the orders not done with their agents, steers and
 * reviews; the changes on their way; the open time and what happened since the cut. These tables' other rows, from before the cut and
 * settled since, go in the history: rows nothing changes once written, which the cloud keeps by their keys (a row in
 * both stays as the cloud has it). `recent` is which rows stay in the core, `?` the cut in ms, each table's rows
 * named by its own name in a subquery. The events the cloud rebuilds a state from, whatever their age (machines'
 * outages and breakers, projects added, usage limits), stay in the core too. A table splits only when the cloud's
 * check names it (`historyTables`; a cloud that names none takes the move in one file); every other table goes whole
 * in the core, and the attachments' files from before the cut go in the history.
 */
export const MOVE_HISTORY: Record<string, { recent: string }> = {
  tasks: { recent: taskStays("tasks") },
  threads: { recent: threadStays("threads") },
  thread_accounts: { recent: `EXISTS (SELECT 1 FROM threads h WHERE h.machine_id = thread_accounts.machine_id AND h.thread_id = thread_accounts.thread_id AND (${threadStays("h")}))` },
  // Most of a workspace's bytes, and rarely read past the last screens: each chat's newest stay (the cloud numbers the
  // next message past its newest), and what the cloud acts on or points at whatever its age: the held messages, the
  // nudges still waiting, the cards not settled, the memory lines held for an admin, and the pinned messages (a pin
  // whose message is gone is dropped at the chat's next pin).
  chat_messages: {
    recent: `chat_messages.n IN (
      WITH b AS MATERIALIZED (
        SELECT p.machine_id, p.project_id,
               COALESCE((SELECT c2.seq FROM chat_messages c2 WHERE c2.machine_id = p.machine_id AND c2.project_id = p.project_id ORDER BY c2.seq DESC LIMIT 1 OFFSET ${CHAT_KEPT - 1}), -9223372036854775808) AS min_seq
        FROM (SELECT DISTINCT machine_id, project_id FROM chat_messages) p
      )
      SELECT c.n FROM b CROSS JOIN chat_messages c ON c.machine_id = b.machine_id AND c.project_id = b.project_id AND c.created_ms >= ?
      UNION ALL
      SELECT c.n FROM b CROSS JOIN chat_messages c ON c.machine_id = b.machine_id AND c.project_id = b.project_id AND c.seq >= b.min_seq
      UNION ALL
      SELECT n FROM chat_messages WHERE held = 1
      UNION ALL
      SELECT n FROM chat_messages WHERE json_extract(data, '$.nudge') IS NOT NULL AND json_extract(data, '$.nudge.cleared') IS NULL
      UNION ALL
      SELECT n FROM chat_messages WHERE json_extract(data, '$.item.state') IN ('open', 'approved')
      UNION ALL
      SELECT n FROM chat_messages WHERE json_extract(data, '$.remembered.hold') = 'waiting'
      UNION ALL
      SELECT message_n FROM chat_message_pins WHERE message_n IS NOT NULL
    )`,
  },
  steers: { recent: "steers.stage IN ('queued', 'unacknowledged') OR steers.queued_ms >= ?" },
  // Often a workspace's largest rows (whole pages): the last hour's stay, the rest open once the history is in. The
  // cloud numbers a version published meanwhile past the history's (fleetd-cloud src/transfer/import.ts `numberedPast`).
  artifact_versions: { recent: "artifact_versions.at_ms >= ?" },
  agent_messages: { recent: "agent_messages.sent_ms >= ?" },
  agent_message_to: { recent: "agent_message_to.message_n IN (SELECT m.n FROM agent_messages m WHERE m.sent_ms >= ?)" },
  review_verdicts: { recent: `review_verdicts.at_ms >= ? OR review_verdicts.task_id IN (${CORE_TASKS})` },
  review_bindings: { recent: `review_bindings.task_id IN (${CORE_TASKS})` },
  review_tasks: { recent: changeOrTask("review_tasks") },
  review_patch_ids: { recent: `review_patch_ids.change_id IN (${OPEN_CHANGES})` },
  review_councils: { recent: `review_councils.change_id IN (${OPEN_CHANGES})` },
  review_rounds: { recent: `review_rounds.change_id IN (${OPEN_CHANGES})` },
  review_followups: { recent: `review_followups.change_id IN (${OPEN_CHANGES})` },
  review_rebases: { recent: `review_rebases.change_id IN (${OPEN_CHANGES})` },
  review_posts: { recent: `review_posts.pr_key IN (${OPEN_PRS})` },
  review_people: { recent: `review_people.pr_key IN (${OPEN_PRS})` },
  landings: { recent: "landings.at_ms >= ?" },
  task_steps: { recent: "task_steps.ended_ms >= ?" },
  session_prompts: { recent: `session_prompts.started_at >= ${ISO_CUT}` },
  events: {
    recent: `events.created_ms >= ? OR events.type GLOB 'machine.*' OR events.type GLOB 'project.*' OR events.type GLOB 'usage.*'
      OR events.type = 'thread.usage_limited' OR (events.type = 'thread.interrupted' AND json_extract(events.data, '$.data.reason') = 'usage_stopped')`,
  },
  metric_merges: { recent: "metric_merges.merged_ms IS NULL OR metric_merges.merged_ms >= ?" },
  metric_pipeline: { recent: `metric_pipeline.merged_ms IS NULL OR metric_pipeline.merged_ms >= ? OR metric_pipeline.change_id IN (${OPEN_CHANGES})` },
  metric_pr_texts: { recent: "metric_pr_texts.merged_ms IS NULL OR metric_pr_texts.merged_ms >= ?" },
  metric_changes: { recent: `metric_changes.change_id IN (${OPEN_CHANGES})` },
  metric_review_changes: { recent: `metric_review_changes.change_id IN (${OPEN_CHANGES})` },
  metric_reviews: { recent: changeOrTask("metric_reviews") },
  metric_findings: { recent: changeOrTask("metric_findings") },
  metric_touches: { recent: "metric_touches.end_ms IS NULL OR metric_touches.at_ms >= ?" },
  vault_audit: { recent: "vault_audit.at_ms >= ?" },
  audit_log: { recent: "audit_log.at_ms >= ?" },
  project_auto_approved: { recent: "project_auto_approved.at_ms >= ?" },
  train_fix_orders: { recent: "train_fix_orders.at_ms >= ?" },
  time_orders: { recent: "time_orders.end_ms IS NULL OR time_orders.end_ms >= ?" },
  time_order_ci: { recent: "time_order_ci.done = 0 OR time_order_ci.computed_ms >= ?" },
  // The day before the cut's too: a span the cloud closes adds to its day's row, which must be there already.
  time_rollups: { recent: "time_rollups.day >= ? / 86400000 - 1" },
  time_digests: { recent: "time_digests.hour >= ? / 3600000" },
  time_hours: { recent: "time_hours.hour >= ? / 3600000" },
  time_lead_runs: { recent: "time_lead_runs.at_ms >= ?" },
  time_wakes: { recent: "time_wakes.at_ms >= ?" },
  time_paths: { recent: "time_paths.computed_ms >= ?" },
  // The open spans, which the cloud closes; the rest follow, their labels after them.
  time_spans: { recent: "time_spans.end_ms IS NULL" },
  time_labels: { recent: "time_labels.id IN (SELECT s.label_id FROM time_spans s WHERE s.end_ms IS NULL)" },
};

/**
 * The tables a move begun before the cloud named `historyTables` split (0.9.113 to 0.9.115), which kept no list: its
 * history, taken up by this build, holds their older rows. Each rule here puts no more of them in the core than that
 * build's did, so none is left in neither file.
 */
export const SPLIT_BEFORE_LIST: readonly string[] = ["events", "time_spans", "session_prompts", "task_steps", "time_paths"];

/**
 * The tables a row in which means a hub has been used, with what the person calls those rows. Import loads into a
 * fresh hub only: it refuses one with a row in any of these, or with more people than the owner a hub makes itself.
 */
export const MARKS_USE: Record<string, string> = {
  projects: "projects",
  chat_messages: "chat messages",
  workstreams: "orders",
  tasks: "tasks",
  threads: "agent sessions",
  decisions: "decisions",
  checklists: "checklists",
  artifact_versions: "artifacts",
  attachments: "attachments",
  automations: "automations",
  vault_items: "vault items",
  skill_versions: "skills",
};

export type Fate = { fate: "carried" } | { fate: "rebuilt"; how: string } | { fate: "left_out"; why: string };

const carried = new Set<string>(CARRIED);

/** What an export does with `table`; undefined for a table no list names. */
export function fateOf(table: string): Fate | undefined {
  if (carried.has(table) || RETIRED[table] !== undefined) return { fate: "carried" };
  const how = REBUILT[table];
  if (how !== undefined) return { fate: "rebuilt", how };
  const why = LEFT_OUT[table];
  return why === undefined ? undefined : { fate: "left_out", why };
}

/**
 * Where a carried table holds a value sealed to the hub's own box key (`<home>/node-box-key.pem`). The file never
 * holds such a value as it is, or in the clear: export opens it and seals it under the export's key (seal.ts), and
 * import seals it to the new hub's box key. `key` names the row for the seal's binding (its primary key);
 * `blob` columns are the box itself, `base64` columns its standard base64, and `json` names base64 boxes inside a
 * JSON column by their path.
 */
export type SealedColumns = {
  key: string[];
  blob?: string[];
  base64?: string[];
  json?: { column: string; paths: string[][] }[];
};

export const SEALED: Record<string, SealedColumns> = {
  github_accounts: { key: ["person_id"], blob: ["sealed_access", "sealed_refresh"] },
  github_app: { key: ["id"], blob: ["sealed_key", "sealed_client_secret", "sealed_webhook_secret"] },
  mcp_oauth: {
    key: ["machine_id", "project_id", "name"],
    blob: ["sealed_access", "sealed_refresh"],
    json: [
      {
        column: "data",
        paths: [
          ["client", "sealedSecret"],
          ["pending", "client", "sealedSecret"],
        ],
      },
    ],
  },
  push_relay: { key: ["id"], base64: ["key_sealed"] },
};

/** The vault's items: each one's data key is wrapped again under the export's key, its own ciphertext untouched. */
export const VAULT_ITEMS = "vault_items";

/**
 * The tables an export without secrets (`--no-secrets`) leaves out whole, and an import without the passphrase
 * skips: the ones with a sealed value, and the vault's rows about its items.
 */
export const SECRET_TABLES: readonly string[] = [...Object.keys(SEALED), VAULT_ITEMS, "vault_deliveries", "vault_imports"];

/**
 * A machine as the file carries it: its id and name as an offline machine, without its box key. The projects, orders
 * and chats keyed by its id keep their place, and it joins the new hub again under that id.
 */
export function machineRow(data: string): string {
  const m = JSON.parse(data) as Record<string, unknown>;
  delete m.boxPubKey;
  delete m.degradedReason;
  delete m.degradedCause;
  return JSON.stringify({ ...m, status: "offline" });
}

/** The folders of the hub's home whose files travel, by the name the manifest gives each. */
export const AREAS = {
  attachments: "attachments",
  recordings: "browser",
  memory: "memory",
  skills: "skills",
  prompts: "prompts",
} as const;

/** What stays behind in the hub's home, each with why (the docs' list). */
export const FILES_LEFT_OUT: Record<string, string> = {
  "attachments/uploads": "the pieces of uploads that hadn't finished",
  "browser/<session> of a session not recorded": "a recording still being made or uploaded, lost or expired",
  builds: "the builds of pull requests, made again when asked for",
  "cli.key": "the key of the fleetd CLI on the workspace's machine: the new workspace's CLI has its own",
  "hub.log": "the workspace's log",
  "node-box-key.pem": "the workspace's own box key: it never leaves, and the new workspace has its own",
  "setup.json": "this install's listen address, URL and SSH hosts",
  update: "the updater's downloads",
  "vault/root.key": "the vault's root key: it never leaves, and the new workspace has its own",
};

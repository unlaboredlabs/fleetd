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
  "github_order_tokens",
  "issue_orders",
  "issue_watch",
  "landing_watch",
  "landings",
  "lead_mcp",
  "leads",
  "legacy_asks",
  "machine_roles",
  "machine_roles_settings",
  // Each machine as machineRow leaves it: its id and name, offline, without its box key.
  "machines",
  "mcp_oauth",
  "mcp_secret_forgets",
  "mcp_servers",
  "mcp_settings",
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
  "onepassword_tokens",
  "order_env",
  "people",
  "person_avatars",
  "profiles",
  "project_approvals",
  "project_ask_orders",
  "project_asks",
  "project_auto_approved",
  "project_avatars",
  "project_env",
  "project_erases",
  "project_icons",
  "project_profiles",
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
  "review_escalations",
  "review_panels",
  "review_patch_ids",
  "review_people",
  "review_people_sent",
  "review_posts",
  "review_rebases",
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
  "train_fix_orders",
  "train_reverts",
  "train_waits",
  "train_watch_checks",
  "train_watches",
  "trains",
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
  migrations_applied: "the manifest names the migrations the rows are at (`schema`); import runs the ones after them",
  prompt_renames: "made by its migration, the same on every workspace",
  usage_cursors: "how far the Usage page's counts are folded: from the start again",
  usage_facts: "the Usage page's counts, folded again from the messages, orders, agents and requests while the workspace runs",
};

/** The tables that stay behind, each with why. */
export const LEFT_OUT: Record<string, string> = {
  agent_keys: "keys and device sign-ins: people sign in again, agents get new keys",
  app_builds: "the phone app each device key last reported: it says so again when it links to the new workspace",
  attachment_uploads: "uploads that hadn't finished; their pieces stay behind too",
  enroll_tokens: "open join codes for machines",
  hosted_removed: "which bots were told, once, that fleetd removed hosted sandboxes and local VMs",
  node_keys: "the machines' keys: each machine joins again",
  pair_codes: "open pairing and invite codes",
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

/**
 * A move to the cloud in two files (move.ts): the first ("core") opens the workspace there, the second ("history")
 * follows it into the open workspace. These tables' rows from before the cut go in the history: rows nothing changes
 * once written, which the cloud keeps by their keys (a row in both stays as the cloud has it). `recent` is which rows
 * stay in the core, `?` the cut (`cut` makes it the column's type). The events the cloud rebuilds a state from, whatever
 * their age (machines' outages and breakers, projects added, usage limits), stay in the core too. Every other table
 * goes whole in the core; the attachments' files from before the cut go in the history.
 */
export const MOVE_HISTORY: Record<string, { recent: string; cut?: (ms: number) => string }> = {
  events: { recent: "created_ms >= ? OR type GLOB 'machine.*' OR type GLOB 'project.*' OR type GLOB 'usage.*' OR type = 'thread.usage_limited'" },
  time_spans: { recent: "end_ms IS NULL OR end_ms >= ?" },
  session_prompts: { recent: "started_at >= ?", cut: (ms) => new Date(ms).toISOString() },
  task_steps: { recent: "ended_ms >= ?" },
  time_paths: { recent: "computed_ms >= ?" },
};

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

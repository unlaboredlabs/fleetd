// Which bot each row of a team's table is about, and the row rule that follows (docs in viewer.ts and
// migrations/202612281200_frame_bot_rows.sql): a transaction reads and writes no row of a bot its viewer doesn't see.
// Every table of a team is in one of three classes, held by src/schema_check.ts:
//
// - bot: its own columns name the bot, or the place, the repository or the sum a bot's work is found by.
// - through: it names an order, an agent, a change, a session or the like, and goes by that row's rule.
// - team: it is about no bot, each with why.
//
// A table in none of them fails the check, and so does one whose policy isn't the one its class says. The condition of
// a bot table reads its own row and `fleetd.hidden` alone, never another table: that is what keeps the pages as fast.
// `fleetd_hidden` puts in what the condition needs (HIDDEN below).
//
// A table of an area that isn't in this repo is here too when its table is the shared schema's, so nothing is asked of
// the area itself. A private part's tables are in its own list, joined to these.

/** A condition on a row: `sql` takes the table's name, and gives it as Postgres prints it back in a policy, but for the spaces. */
export type RowRule = { readonly class: "bot" | "through"; readonly sql: (table: string) => string } | { readonly class: "team"; readonly why: string };
type Seen = Extract<RowRule, { sql: unknown }>;

// The hidden bots, read once a statement (an init plan) and not once a row. A transaction that doesn't say them is an
// error, never one that sees all: that is `fleetd_none_hidden`'s, which comes first.
const NONE = "(SELECT fleetd_none_hidden() AS fleetd_none_hidden)";
const HIDDEN = "(SELECT (current_setting('fleetd.hidden'::text))::jsonb AS current_setting)";
const TEAM = "(team_id = (NULLIF(current_setting('fleetd.team'::text, true), ''::text))::uuid)";

const not = (key: string) => `((${HIDDEN} ? ${key}) IS NOT TRUE)`;
const seen = (kind: "bot" | "through", sql: (table: string) => string): Seen => ({ class: kind, sql });

/** The bot in two columns. A row without one is about no bot, and everyone's. */
export const bot = (machine = "machine_id", project = "project_id"): Seen => seen("bot", () => not(`((${machine} || '/'::text) || ${project})`));
/** The bot in one text, `<machine>/<project>`. */
export const botIn = (column: string): Seen => seen("bot", () => not(column));
const shared = (folder: string) => `(${HIDDEN} ? ('~'::text || ${folder}))`;
const computers = (folder: string) => `(${HIDDEN} -> ('~'::text || ${folder}))`;
/**
 * Where work of a bot ran, by the folder and the computer, which may be another than the bot's. An id that a hidden bot's
 * folder shares with one a seen bot works in is seen on that one's computers (`fleetd_hidden_places` says which). With
 * no computer it is a bot's own id, not a folder: hidden when any hidden bot has it.
 */
export const place = (project = "project_id", machine = "''::text"): Seen =>
  seen("bot", () => `CASE WHEN ${shared(project)} THEN ((${computers(project)} ? ${machine}) IS TRUE) ELSE ${not(project)} END`);
/** A sum of the work in a folder: hidden when a hidden bot works there too, and when it is of work without a folder. */
export const sumOf = (project = "project_id", machine = "machine_id"): Seen =>
  seen("bot", () => `CASE WHEN ${shared(project)} THEN (((${computers(project)} -> ${machine}) = 'true'::jsonb) IS TRUE) ELSE ((${project} <> ''::text) AND ${not(project)}) END`);
/** A repository, by its GitHub name or its key: hidden while the bots that work on it all are. */
export const repo = (name = "repo"): Seen => seen("bot", () => not(`('repo:'::text || lower(${name}))`));
/** A sum over every bot, which only a viewer who sees them all may read. */
export const everyBots: Seen = seen("bot", () => "false");

const same = (table: string, on: Record<string, string>) =>
  [`(p.team_id = ${table}.team_id)`, ...Object.entries(on).map(([theirs, ours]) => `(p.${theirs} = ${ours.replaceAll("$", `${table}.`)})`)].join(" AND ");
const exists = (table: string, parent: string, on: Record<string, string>) => `(EXISTS (SELECT 1 FROM ${parent} p WHERE (${same(table, on)})))`;
/** The row of `parent` it hangs on, whose own rule decides; none is found for a parent that is gone, or hidden. `$` is this table's. */
export const through = (parent: string, on: Record<string, string>): Seen => seen("through", (table) => exists(table, parent, on));
const numbered = (parent: string) => (column: string) => through(parent, { n: `fleetd_number($${column})` });
export const throughOrder = numbered("workstreams");
export const throughAgent = numbered("tasks");
export const throughChange = numbered("changes");
/** What a row says when it hangs on nothing at all: about no bot. */
export const orNone = (column: string, rule: Seen): Seen => ({ ...rule, sql: (table) => `((${column} IS NULL) OR ${rule.sql(table)})` });

/** Any of them. */
const either = (...rules: Seen[]): Seen => seen("through", (table) => `(${rules.map((r) => r.sql(table)).join(" OR ")})`);
/** Work in a folder, by the folder. One that two bots share, one of them hidden, says nothing by itself, nor does a row
 * without one: then its session, agent or order does, which `fleetd_work_seen` looks up. Were those lookups here, every
 * statement on the table would plan them. A row with none of all these is about no bot. */
const inFolder = (thread: string, agent = "NULL::text", order = "NULL::text", machine = "machine_id"): Seen => {
  const given = [thread, agent, order].filter((column) => column !== "NULL::text");
  const none = ["project_id", ...given].map((column) => `(${column} IS NULL)`).join(" AND ");
  return seen(
    "bot",
    () => `CASE WHEN (${none}) THEN true WHEN ((project_id IS NULL) OR ${shared("project_id")}) THEN fleetd_work_seen(${machine}, project_id, ${thread}, ${agent}, ${order}) ELSE ${not("project_id")} END`,
  );
};
/** A session, by the folder it ran in and its thread. */
export const session = (thread = "thread_id", machine = "machine_id"): Seen => inFolder(thread, undefined, undefined, machine);

/** Every one of them. */
export const all = (...rules: Seen[]): Seen => ({
  class: rules.some((r) => r.class === "through") ? "through" : "bot",
  sql: (table) => `(${rules.map((r) => r.sql(table)).join(" AND ")})`,
});
/** By what a column says: the rule of its value, and no bot's for every other. */
export const by = (column: string, rules: Record<string, Seen>, other?: Seen): Seen => ({
  class: "bot",
  sql: (table) =>
    `CASE ${column} ${Object.entries(rules)
      .map(([value, rule]) => `WHEN '${value}'::text THEN ${rule.sql(table)}`)
      .join(" ")} ELSE ${other?.sql(table) ?? "true"} END`,
});
/** About no bot, and why. */
export const team = (why: string): RowRule => ({ class: "team", why });

/** The condition of `table`'s one policy, as Postgres 18 prints it back but for the spaces (`samePolicy`). */
export const policyOf = (table: string, rule: RowRule): string => (rule.class === "team" ? TEAM : `(${TEAM} AND (${NONE} OR ${rule.sql(table)}))`);

/** Whether a live policy's text is this one: Postgres breaks and indents what it prints by how deep it stands. */
export const samePolicy = (live: string | null, text: string): boolean => live?.replace(/\s+/g, "") === text.replace(/\s+/g, "");

/** The same rule for each of the tables named. */
export const each = <R extends RowRule>(names: string, rule: R): Record<string, R> => Object.fromEntries(names.trim().split(/\s+/).map((name) => [name, rule]));

const own = bot();
const agentsOf = throughAgent("task_id");
const changesOf = throughChange("change_id");
const ordersOf = throughOrder("workstream_id");
/** A session's, by its row, or by its agent or lead while it has none yet. */
const threadsOf = either(through("threads", { machine_id: "$machine_id", thread_id: "$thread_id" }), seen("through", () => "fleetd_work_seen(machine_id, NULL::text, thread_id, NULL::text, NULL::text)"));
const browserOf = through("browser_sessions", { session_id: "$session_id" });
const requestOf = through("requests", { n: "$request_n" });

/** The bot in a sum's id, `<machine>/<bot>`. */
const SCOPED = "substr(scope_id, (strpos(scope_id, '/'::text) + 1))";

/** The shared tables' classes. */
export const RULES: Record<string, RowRule> = {
  // The bot it is about, by its own computer and id.
  ...each(
    `agent_messages ai_picks artifact_seen artifact_versions automations bot_folder_copies browser_sessions browser_signins changes chat_activity
     chat_find_filled chat_find_words chat_message_pins chat_messages chat_projects chat_reads chat_said chat_status_lines chat_touches chat_unanswered
     checklists doc_find_words github_order_read_tokens github_order_tokens host_order_read_tokens host_order_tokens issue_orders lead_carried lead_copies
     lead_follow_up lead_mcp lead_moves lead_owed lead_run_inputs lead_transcript_copies lead_triggers lead_unanswered lead_wakes leads mcp_failed_tests
     mcp_oauth mcp_secret_forgets mcp_servers memory_changes memory_files memory_lines memory_refresh_lines memory_refreshes metric_origin_asks
     metric_project_repos order_env project_approvals project_auto_approved project_avatars project_env project_erases project_icons project_profiles
     project_settings project_setup_changes project_setup_clones project_sites projects prompt_overrides repos research_owed screen_waits skill_uses
     skill_versions skills slot_claims slot_moves slot_shares tasks time_orders train_watches trains
     usage_facts usage_facts_daily usage_tokens vault_imports vault_items vault_shares work_projects workstreams`,
    own,
  ),
  ...each("lead_orphans lead_unsent_messages project_checkouts", bot("bot_machine_id", "bot_project_id")),
  // A place without a bot is of one nobody can tell, not of none.
  bot_places: all(bot("bot_machine_id", "bot_project_id"), seen("bot", () => "(bot_project_id <> ''::text)")),
  ...each("machine_runs personal_computer_runs", bot("bot_machine")),
  project_asks: all(bot("from_machine_id", "from_project_id"), bot("to_machine_id", "to_project_id")),
  // Its bot, and the one that read something of it.
  audit_log: all(own, botIn("(((data ->> 'fromMachineId'::text) || '/'::text) || (data ->> 'fromProjectId'::text))")),
  ...each("decisions legacy_asks requests", botIn("project_key")),
  attachments: all(botIn("project"), orNone("workstream_id", ordersOf)),

  // Where its work ran: a folder on a computer that may be another than the bot's.
  ...each("approval_checks memory_imports session_prompts share_links threads vault_audit", session()),
  session_places: session("origin_thread", "origin_machine"),
  ...each("task_breaker_deaths task_breaker_holds", inFolder("NULL::text", "task_id")),
  time_spans: inFolder("thread_id", "task_id", "workstream_id"),
  // The end of a deleted bot has its id in its own data alone.
  events: all(inFolder("thread_id", "(data #>> '{data,taskId}'::text[])", "(data #>> '{data,workstreamId}'::text[])"), botIn("project_ref"), by("type", { "project.erased": place("(data #>> '{data,projectId}'::text[])", "machine_id") })),
  // A bot that is being made, by the id made for it.
  project_proposals: place(),
  // A folder of a bot kept on fleetd's own machines: `hosted/b/<bot>` and what is in it.
  hosted_copies: place("split_part(at, '/'::text, 3)"),

  // What the bots that work on a repository share.
  ...each(
    `github_reads issue_watch metric_pr_texts metric_repos change_history change_threads own_changes project_clones repo_landing train_base_configs train_files train_main_ci train_main_red train_reverts
     train_scheduled_seen train_watch_checks`,
    repo(),
  ),
  ...each("landing_watch landings work_claims work_scopes", repo("repo_key")),
  // `<host>/<owner>/<name>/pull/<number>`, or as another host writes it (`/-/merge_requests/`, `/pull-requests/`).
  ...each("review_people review_people_sent review_posts", repo("regexp_replace(pr_key, '(/-)?/(pull|pulls|pullrequest|pull-requests|merge_requests)/[0-9]+(/.*)?$'::text, ''::text)")),
  ...each("metric_merges metric_touches", all(own, repo())),

  // A sum over all bots for one day, with their agents' and commands' ids in it. Who doesn't see them all reads the hours,
  // which each bot has of its own.
  time_days: everyBots,
  // By the folder and the computer it ran on, as the work itself has them.
  ...each("time_digests time_project_days time_project_hours", sumOf()),
  time_rollups: by(
    "scope",
    {
      // `<machine>/<bot>`, where the machine may be the one it ran on.
      project: sumOf(SCOPED, "split_part(scope_id, '/'::text, 1)"),
      lead: sumOf(SCOPED, "split_part(scope_id, '/'::text, 1)"),
      order: throughOrder("scope_id"),
      task: throughAgent("scope_id"),
    },
    // The workspace's and a computer's, of every bot: who doesn't see them all adds up what they do see.
    everyBots,
  ),
  // The whole workspace's reviews by day and model, with no bot in it.
  usage_review_daily: everyBots,

  ...each("project_ask_orders steers time_lead_runs time_order_ci time_paths train_fix_orders", ordersOf),
  ...each("ci_waits mac_removals review_bindings review_checks review_verdicts task_questions task_steps", agentsOf),
  task_threads: through("tasks", { n: "$n" }),
  task_unreachable: through("tasks", { n: "$task_n" }),
  ...each(
    `metric_changes metric_escapes metric_findings metric_pipeline metric_review_changes metric_reviews review_blocked review_councils review_escalations
     review_followups review_panels review_patch_ids review_rebases review_rounds review_stalls train_findings_unsent train_regens train_reruns`,
    changesOf,
  ),
  // Who sees an agent sees that it reviews.
  review_tasks: either(agentsOf, changesOf),
  // What a change waits for, or what its repository does, under a key of its own.
  train_waits: seen("through", (table) => `CASE WHEN (fleetd_number(change_id) IS NULL) THEN ${repo().sql(table)} ELSE ${changesOf.sql(table)} END`),
  train_change_bases: through("changes", { n: "$change_n" }),
  agent_message_to: through("agent_messages", { n: "$message_n" }),
  ...each("automation_runs mail_messages mail_watches", through("automations", { automation_id: "$automation_id" })),
  ...each("chat_gated chat_gated_asked", requestOf),
  ...each("browser_pieces browser_steps browser_told browser_watches", browserOf),
  browser_relays: through("session_places", { place_id: "$place_id" }),
  ...each("queued_writes task_box_work task_stalls task_unowned time_wakes wakes", threadsOf),
  ...each("share_link_codes share_link_keeps", through("share_links", { name: "$name" })),
  // What a computer holds of a variable, by whose file it is in: it may be on record after its item is gone, or be none.
  vault_deliveries: by(
    "split_part(target, ':'::text, 1)",
    { project: place("substr(target, 9)", "machine_id"), order: place("split_part(substr(target, 7), '/'::text, 1)", "machine_id"), carried: botIn("substr(target, 9)") },
    through("vault_items", { item_id: "$item_id" }),
  ),
  ...each("usage_review_runs usage_run_spans usage_runs_new", through("time_spans", { id: "$span_id" })),

  ...each("bot_limits bot_people", team("the limits themselves, which the condition of every other table is worked out from")),
  ...each("hidden_kept hidden_stamps", team("what the condition of every other table reads, kept between transactions: what `fleetd.hidden` holds, which names no row of a bot")),
  ...each("people person_avatars profile_guide profiles status_sources providers_removed", team("the workspace's people and settings, the same for every bot")),
  ...each("agent_keys app_builds app_presence node_keys pair_codes pair_failures pair_wrong_codes push_devices push_relay removed_node_keys", team("a person's or a computer's key, device or code, and when it was last there")),
  ...each("connections enroll_tokens machine_links machine_roles machine_roles_settings machines node_updates personal_computer_links personal_computers shell_cursors slot_machine_caps", team("a computer of the workspace and its links, which every bot may run on")),
  ...each("ai_connection_models ai_connections ai_models claude_account_copies claude_accounts claude_settings hosted_model_signins model_accounts model_setup model_signin_on", team("the workspace's model sign-ins and the models it offers")),
  ...each("ai_presets chat_pins chat_sections claude_choices memory_tidies model_choices sidebar_orders", team("one person's own list, choice or memory; the ids of bots in it are theirs to leave out")),
  ...each("github_accounts github_app github_handed_tokens github_install_rounds github_installations github_rounds github_web_rounds google_accounts host_apps host_handed_tokens host_install_rounds host_installations onepassword_tokens", team("a connected account, its sign-in rounds and its sealed tokens, which are the workspace's or a person's")),
  google_grants: team("a mark that one call may send once, by its hash: it names no bot"),
  ...each("automation_hook_failures timing_counts timings", team("counts of failed or slow calls, by the call's name or the address")),
  ...each("app_build_seen app_errors", team("the app's own versions and errors, by the device that sent them")),
  ...each("browser_settings mcp_settings memory_settings share_link_settings slot_settings time_settings tool_options vault_settings", team("a setting of the whole workspace")),
  ...each("prompt_releases prompt_renames prompt_versions", team("fleetd's own prompts, as they shipped")),
  ...each("chat_follow lead_follow push_follow task_follow time_cursors usage_cursors usage_state vault_follow work_follow", team("how far a job has read, one number for the workspace")),
  ...each("counters jobs leases task_loops train_locks", team("a number, a queue or a lock of the service's own work, never answered to anyone")),
  task_breakers: team("a computer's pause after agents died there, one for all bots on it; the agents it names are for its readers to leave out"),
  thread_accounts: team("the model account a session runs on, by the session's own id alone and written before the session has a row"),
  chat_pending_nudges: team("a nudge whose message isn't in the chat yet, taken by that message's own id alone and gone after ten minutes"),
  lead_calls_once: team("the answer of a call, kept for that call's own id alone while its caller asks again"),
  ...each("attachment_uploads object_moves stored_object_totals stored_objects object_room", team("files on their way in and the bytes kept, by random path")),
  ...each("metric_identities time_hours time_labels", team("what the sums of every bot are kept by: who an account is, an hour's version, a command's name found by the id a row of the bot holds")),
  share_link_dials: team("a hashed one-time token between two instances"),
  ...each("vault_import_seen vault_keys vault_team_keys", team("the vault's wrapped keys, and which of a person's own items were offered to them")),
  transfer_runs: team("a move of the whole workspace, which its owner alone starts"),
};

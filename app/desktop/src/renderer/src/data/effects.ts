// Which call results an event makes stale. Events say what changed, rarely enough to redraw it, so each one names
// the reads to refetch; the query layer batches them. Pure, so the mapping is tested on its own.
import { ordersNamed } from "../../../shared/bots";
import { dataField, type HubEvent, type ToolName } from "../../../shared/contracts";

/** The events that come with an audit row (fleetd/src/hub/audit/record.ts writes it as the change is made). */
const AUDITED: ReadonlySet<string> = new Set([
  "people.changed",
  "key.paired",
  "project.settings",
  "project.settings_refused",
  "project.removed",
  "automation.changed",
  "agents.cap",
  "pr.merged",
  "pr.merged_outside",
  "vault.used",
  "vault.changed",
  "request.updated",
  "hub.update",
]);

/** Refetch `tool`'s queries, or only those whose input has these top-level values. */
export interface Invalidation {
  readonly tool: ToolName;
  readonly where?: Readonly<Record<string, string>>;
  /** The orders board and status: only these bots' part changed (shared/bots.ts). */
  readonly bots?: readonly string[];
  /** Nothing the screens show of it is known to change: read with the next minute's, or now if the bot is blocked. */
  readonly quiet?: true;
}

export interface EventEffects {
  readonly invalidate: readonly Invalidation[];
  /** The fleet's shape changed (a project came or went, a machine the snapshot didn't have): take a fresh snapshot. */
  readonly resync: boolean;
}

const ORDER_PREFIXES = ["workstream.", "task.", "change.", "request.", "steer.", "plan."];
const ORDER_TYPES = new Set(["pr.merged", "review.verdict", "lead.started", "lead.woken"]);
// The screens show one thing of status: which bots are blocked, why, and what fixes it. These may change that for any
// bot: a machine coming or going, a usage pause, main's CI, and the models a bot can run on.
const STATUS_TYPES = new Set(["ci.main", "ai_connections.changed", "ai_picks.changed"]);
const STATUS_PREFIXES = ["machine.", "usage."];
/** And these for their own bot: its lead starting, an ask opened or answered (it needs you before it is blocked), and
 * an agent that had to queue, which says why. Any other event of a bot's orders is `quiet`. */
const STATUS_OWN = ["lead.", "request.", "task.queued"];
// What changes an order's time, as the GPUI inspector refetched it. thread.* is left out: it fires constantly, and
// the spans it moves arrive with the task and change events that close them.
const TIME_PREFIXES = ["task.", "change.", "request.", "workstream."];
const TIME_TYPES = new Set(["lead.woken", "pr.merged"]);
// What moves a PR as the PR screens show it (the hub's list in crates/fleetd-contracts/src/prs.rs): its merge-queue
// state, a review, a merge, its writer's task. Only a new head changes its files and diff, and only the queue sees one.
const PR_PREFIXES = ["change.", "pr.", "review.", "task."];
const PR_DIFF_PREFIXES = ["change.", "pr."];
/** Change events that never move `headSha`: refresh `pr_list` and `pr_get`, not `pr_files` / `pr_diff`. */
const PR_NO_DIFF_EVENTS = new Set(["change.edited", "change.thread", "change.host_pr"]);
// The panel's Train reads the project's changes: every move on the train is a change.* or pr.* event.
const TRAIN_PREFIXES = ["change.", "pr."];

// What moves the Factory's figures: a merge (the train's, one outside it, a default branch that moved on its host), a
// change's stage stamps, and the person's own acts. The hub folds them into its metrics as they land.
const METRICS_TYPES = new Set([
  "pr.merged",
  "pr.merged_outside",
  "repo.advanced",
  "change.state",
  "chat.message",
  "decision.recorded",
  "app.presence",
  "workstream.created",
  "workstream.done",
  "workstream.state",
]);

const AGENT_PREFIXES = ["task.", "lead.", "change."];
const AGENT_TYPES = new Set(["pr.merged", "workstream.done", "project.added", "project.removed"]);

// The Elsewhere group's read (work_list): claims and landings, and the writers and PRs of every project on the repo.
const WORK_PREFIXES = ["work.", "task.", "change."];

const startsWithAny = (type: string, prefixes: readonly string[]): boolean => prefixes.some((p) => type.startsWith(p));

/** Project scope when the event names a bot, so bot-scoped tabs never refetch for other bots' events. */
const projectWhere = (event: HubEvent): Readonly<Record<string, string>> | undefined =>
  event.machineId !== undefined && event.projectId !== undefined ? { machineId: event.machineId, projectId: event.projectId } : undefined;

/** True when a `chat.message` event may carry a file/artifact (or omitted its message body so we can't tell). */
const messageMayHaveFile = (event: HubEvent): boolean => {
  const d: unknown = event.data;
  if (typeof d !== "object" || d === null) return true;
  const rec = d as Record<string, unknown>;
  const msg = rec["message"];
  if (typeof msg !== "object" || msg === null) return true;
  const m = msg as Record<string, unknown>;
  if (m["artifact"] !== undefined) return true;
  const atts = m["attachments"];
  if (Array.isArray(atts) && atts.length > 0) return true;
  const parts = m["parts"];
  if (Array.isArray(parts) && parts.length > 0) return true;
  return false;
};

/** A card open in a bot that isn't among `projects`: past the list's limit, it joins the list with its card. */
const joinsList = (event: HubEvent, projects: Readonly<Record<string, unknown>> | undefined): boolean =>
  event.type === "chat.waiting" &&
  projects !== undefined &&
  !(`${event.machineId ?? ""}/${event.projectId ?? ""}` in projects) &&
  ((event.data as { readonly openItems?: readonly unknown[] } | undefined)?.openItems?.length ?? 0) > 0;

/**
 * `machines`: the ones the store knows; a known machine's status change is patched in place, no resync. `projects`: the
 * bots in the list. `bots`: the ones the event concerns (shared/bots.ts), undefined when that isn't known.
 */
export const effectsOf = (event: HubEvent, machines: Readonly<Record<string, unknown>> = {}, projects?: Readonly<Record<string, unknown>>, bots?: readonly string[]): EventEffects => {
  const type = event.type;
  const out: Invalidation[] = [];
  const orders = ordersNamed(event);
  const shapesOrders = startsWithAny(type, ORDER_PREFIXES) || ORDER_TYPES.has(type);
  const pWhere = projectWhere(event);
  const forProject = (tool: ToolName): Invalidation => (pWhere === undefined ? { tool } : { tool, where: pWhere });

  // The inline secret and approval items read their state from requests_list: H2 announces every change only as
  // request.opened / request.updated, never as a chat.message for the item.
  if (type.startsWith("request.")) out.push({ tool: "requests_list" });
  if (shapesOrders) {
    out.push({ tool: "orders_board", ...(bots && { bots }) });
    for (const id of orders) out.push({ tool: "order_get", where: { workstreamId: id } });
  }
  // Only the PR screen on view has these reads mounted; scope `pr_list` to the event's bot so other bots' bursts don't refetch it.
  if (startsWithAny(type, PR_PREFIXES)) {
    out.push(forProject("pr_list"));
    if (!type.startsWith("task.")) out.push({ tool: "pr_get" });
  }
  if (startsWithAny(type, PR_DIFF_PREFIXES) && !PR_NO_DIFF_EVENTS.has(type)) out.push({ tool: "pr_files" }, { tool: "pr_diff" });
  if (startsWithAny(type, TRAIN_PREFIXES)) out.push(forProject("changes_list"));
  if (STATUS_TYPES.has(type) || startsWithAny(type, STATUS_PREFIXES)) out.push({ tool: "status_get" });
  else if (shapesOrders) out.push({ tool: "status_get", ...(bots && { bots }), ...(bots && !startsWithAny(type, STATUS_OWN) && { quiet: true as const }) });
  // A usage pause where Settings shows it (AI's rows and their keys' last Test, People, a machine's page): gone once Resume lifts it.
  if (type.startsWith("usage.") || type === "thread.usage_limited") out.push({ tool: "usage_status" }, { tool: "claude_accounts_get" }, { tool: "model_accounts_get" }, { tool: "openai_status" }, { tool: "antigravity_status" }, { tool: "xai_status" });
  // Only the open order's time reads: they are scoped `{ kind: "order", workstreamId }`, matched inside `scope`.
  // time_spans is paged; its view fetches new pages itself, so it is not refetched whole here.
  if (startsWithAny(type, TIME_PREFIXES) || TIME_TYPES.has(type)) {
    for (const id of orders) {
      out.push({ tool: "time_breakdown", where: { workstreamId: id } }, { tool: "time_insights", where: { workstreamId: id } });
    }
  }
  if (METRICS_TYPES.has(type)) out.push({ tool: "metrics_get" });
  if (type.startsWith("thread.") && event.threadId !== undefined) out.push({ tool: "agent_work", where: { threadId: event.threadId } });
  // The agents view's list: who runs, and what for. Their live status and activity come with the live feed instead.
  const taskSteer = type.startsWith("steer.") && dataField(event, "taskId") !== undefined;
  if (taskSteer || startsWithAny(type, AGENT_PREFIXES) || AGENT_TYPES.has(type)) out.push({ tool: "agents_list" });
  if (startsWithAny(type, WORK_PREFIXES) || AGENT_TYPES.has(type)) out.push({ tool: "work_list" });
  // A chat's agent card that isn't in the live list reads its task by id: read again on that task's own events.
  const taskId = type.startsWith("task.") ? dataField(event, "taskId") : undefined;
  if (taskId !== undefined) out.push({ tool: "task_get", where: { taskId } });
  // A closed turn's popover reads the project's tasks_list: keep it fresh as tasks start and finish.
  if (type.startsWith("task.")) out.push(forProject("tasks_list"));
  const projectScoped = startsWithAny(type, ["workstream.", "lead.", "thread."]) || type === "project.settings";
  if (projectScoped && pWhere !== undefined) {
    out.push({ tool: "project_get", where: pWhere });
    // Its picture and settings (including repo landing), read again on project.settings.
    if (type === "project.settings") out.push({ tool: "project_avatar_get", where: pWhere }, { tool: "project_settings_get", where: pWhere });
  }
  if (type === "prompt.changed" || type === "prompt.default_changed") {
    out.push({ tool: "prompt_get" }, { tool: "session_prompt_get" });
  }
  if (type === "memory.changed") out.push(forProject("memory_get"));
  // Settings › AI's Recommended setup: what no longer matches it, and what turning one on would change.
  if (type === "ai_picks.changed" || type === "ai_models.changed" || type === "memory.changed") out.push({ tool: "ai_setups_get" }, { tool: "ai_setup_preview" });
  // An agent's DM to others, and its receipts as each recipient reads it or is woken: the DM log, its count, the cards.
  if (type === "agent.messaged" || type === "agent.message_updated" || type.startsWith("steer.")) out.push(forProject("agent_messages"));
  if (type.startsWith("automation.")) out.push(forProject("automation_list"), { tool: "automation_runs" });
  // The nightly memory refresh's row: a refresh starting, ending or skipped, its project's switch, the hub's hour, and
  // what a running refresh changed.
  if (type === "memory.refresh" || type === "project.settings" || type === "memory.changed" || type === "decision.recorded") {
    out.push(forProject("automation_list"));
  }
  // Only the open panel's project has its checklist mounted.
  if (type === "checklist.changed") out.push(forProject("checklist_get"));
  if (type === "skills.changed") out.push(forProject("skills_list"));
  // Leads' and Agents' picks, the workspace's or a bot's, show on every device; a bot's lead switching to its pick ends
  // once its lead started again (ai_picks_get's leadRestarting, leadRunning). Older apps' profile lists follow the same changes.
  if (type === "ai_picks.changed" || type === "lead.started") out.push({ tool: "ai_picks_get" });
  // Settings › AI's models, an endpoint's too, name whose picks still use each one (`usedBy`).
  if (type === "ai_picks.changed") out.push({ tool: "ai_models_get" }, { tool: "ai_connections_get" }, { tool: "ai_connection_models_get" });
  // An added endpoint's models are offered only while a machine that runs them is online.
  if (type === "machine.online" || type === "machine.offline") out.push({ tool: "ai_picks_get" }, { tool: "ai_chip_catalog" });
  // A bot's lead that fails after it started (its model refused mid-chat) has the hub say so (leadSwitchError) with no
  // ai_picks.changed, and nothing is switching to read again for; a turn that completes clears it. That bot's only.
  // After failover the thread names its new computer and checkout. The reply names the original bot, which
  // owns the cached picker. A compact event can omit the author; don't miss recovery in that case either.
  const reply = type === "chat.message" && (dataField(event, "author") ?? "lead") === "lead" && dataField(event, "state") !== "streaming";
  if ((type === "thread.failed" || type === "thread.completed" || reply) && pWhere !== undefined) out.push(forProject("ai_picks_get"));
  // A model switched on or off, or a model ID added, in Settings › AI: its lists, and the menus that offer them.
  if (type === "ai_models.changed") out.push({ tool: "ai_models_get" }, { tool: "ai_picks_get" }, { tool: "ai_chip_catalog" });
  // A model endpoint added, changed, tested, paused or removed, or one of its models switched: its pages, and every
  // list that offers or names its models.
  if (type === "ai_connections.changed")
    out.push({ tool: "ai_connections_get" }, { tool: "ai_connection_models_get" }, { tool: "ai_picks_get" }, { tool: "ai_models_get" }, { tool: "ai_chip_catalog" }, { tool: "setup_list" });
  // A coding tool's flags or variables changed, or a start left one out: its page.
  if (type === "tool_options.changed") out.push({ tool: "tool_options_get" });
  if (type === "lead.started" || type === "project.settings" || type === "ai_picks.changed") out.push({ tool: "profiles_list" });
  // A vault item made, changed, moved or deleted, or used (an audit row): the Vault's lists, the open item and its
  // activity; a card's label shows in Payments too.
  if (type === "vault.changed" || type === "vault.used") out.push({ tool: "vault_list" }, { tool: "vault_get" }, { tool: "vault_audit" });
  if (type === "vault.changed") out.push({ tool: "project_purchases" }, { tool: "vault_status" });
  // What the audit log records lands with these: an open Audit log reads its page again.
  if (AUDITED.has(type)) out.push({ tool: "audit_list" });
  // An MCP server's sign-in started, finished, failed or ended, or the server was removed: Integrations reads again.
  if (type === "mcp.oauth") out.push({ tool: "mcp_servers_get" });
  // A name published again is a new version: the list, and the open artifact's list of versions.
  if (type === "artifacts.changed") out.push(forProject("artifacts_list"), forProject("artifact_get"));
  // A message may carry a file, which the open Artifacts tab lists; plain text messages without attachments skip the refetch.
  if (type === "chat.message" && messageMayHaveFile(event)) out.push(forProject("artifacts_list"));
  // Someone invited, joined, renamed, given a role or removed: the Hub group's lists, and whether this person still
  // administers (the sidebar's entry).
  // Setup's People step reads it too.
  if (type === "people.changed") out.push({ tool: "people_list" }, { tool: "hub_info" }, { tool: "setup_list" }, { tool: "chat_mentions" });
  if (type.startsWith("project.")) out.push({ tool: "chat_mentions" });
  // Someone's subscription on any provider, 1Password token or GitHub connection removed: their own pages, and People's line
  // of each person's accounts.
  if (type === "people.changed") {
    out.push({ tool: "claude_accounts_get" }, { tool: "model_accounts_get" }, { tool: "onepassword_get" }, { tool: "github_app_get" });
  }
  // You pinned or unpinned a chat on another device: this sidebar follows (the hub sends it to your devices only).
  if (type === "chat.pins") out.push({ tool: "chat_pins_get" });
  // Someone pinned or unpinned a message of a bot's chat: its capsule and Pinned list follow, in every app.
  if (type === "chat.message_pins") out.push(forProject("chat_message_pins"));
  // You changed your sections of chats on another device: the same.
  if (type === "chat.sections") out.push({ tool: "chat_sections_get" });
  // You read a chat on another device: its row and the icon's number follow.
  if (type === "chat.reads") out.push({ tool: "chat_reads_get" });
  // Your inbox: its switch, on another device, or one bot's list. What waits there also follows the chat's own messages,
  // what the bot waits on, and a browser that asks to be taken over; asked only while a window reads it.
  if (type === "inbox.changed") out.push(pWhere === undefined ? { tool: "hub_info" } : forProject("inbox_list"));
  if ((type === "chat.message" && dataField(event, "state") !== "streaming") || type === "chat.waiting" || type === "browser.session") out.push(forProject("inbox_list"));
  // A device paired: Your devices shows it, and Open on your phone notices it.
  if (type === "key.paired") out.push({ tool: "people_list" });
  // A session started, changed hands, ended or its recording landed: the Sessions view's list reads it again. A
  // recording, once read, never changes.
  if (type === "browser.session" || type === "screen.wait") out.push(forProject("browser_sessions"));
  // The sidebar's Screens row: one hub-wide count.
  if (type === "browser.session") out.push({ tool: "screens_count" });
  // The hub's setup steps read their status from the doctor's checks.
  if (type === "doctor.changed") out.push({ tool: "doctor_list" }, { tool: "setup_list" });
  // Add machine: a run started, moved a step or ended.
  if (type === "machine_add.step") out.push({ tool: "machine_add_status" });
  // Hub › Machines' roles: a machine coming and going, and a session starting or ending, move its rows.
  if (type.startsWith("machine.") || type === "browser.session") out.push({ tool: "machine_roles" });
  // Get started's model step: an added endpoint's models are offered only while a machine that runs them is linked, and
  // Claude counts as connected by what the machines say of its login.
  if (type === "ai_connections.changed" || type === "machine.online" || type === "machine.degraded" || type === "machine.offline" || type === "machine.claude_login")
    out.push({ tool: "ai_chip_catalog" }, { tool: "ai_models_get" }, { tool: "setup_list" });
  // The hub's attention policy is a global decision. Only the open Decisions tab has its list mounted, so this
  // refetches one read.
  if (type === "decision.recorded" || type === "decision.retired") out.push({ tool: "fleetd_status" }, forProject("decisions_list"));

  const newMachine = type.startsWith("machine.") && (event.machineId === undefined || !(event.machineId in machines));
  // A repo removed from a project (project.settings) can bring its checkout back as a project of its own.
  // A removed machine goes with its projects (the hub erased them): the snapshot no longer has any of them.
  const resync = joinsList(event, projects) || newMachine || type === "machine.removed" || type === "project.added" || type === "project.removed" || type === "project.settings";
  // Add project's list marks which repos are already projects.
  if (type === "project.added" || type === "project.removed") out.push({ tool: "project_discover" });
  return { invalidate: out, resync };
};

/** Whether a query's input matches an invalidation's `where`, at its top level, inside `scope`, or inside `projectRef`. */
export const matches = (input: unknown, where: Invalidation["where"]): boolean => {
  if (where === undefined) return true;
  if (typeof input !== "object" || input === null) return false;
  const fields = input as Readonly<Record<string, unknown>>;
  const scope: unknown = fields["scope"];
  const scoped = typeof scope === "object" && scope !== null ? (scope as Readonly<Record<string, unknown>>) : {};
  const projectRef: unknown = fields["projectRef"];
  const ref = typeof projectRef === "object" && projectRef !== null ? (projectRef as Readonly<Record<string, unknown>>) : {};
  return Object.entries(where).every(([k, v]) => fields[k] === v || scoped[k] === v || ref[k] === v);
};

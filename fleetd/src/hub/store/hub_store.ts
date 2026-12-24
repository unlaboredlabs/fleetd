// Caches of what the hub has seen of each machine: machines, their projects and threads, and the machine stream's
// cursors. Reads return what was written; staleness is the reader's call.
import { githubRepoOfKey } from "../../shared/git_host.ts";
import type { Database, SQLQueryBindings } from "bun:sqlite";
import type {
  Machine,
  MachineId,
  MachineStatus,
  ProjectRef,
  ProjectSummary,
  ThreadRef,
  ThreadSummary,
  Timestamp,
} from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { sendRunId } from "../executor/ids.ts";
import type { Executors } from "../executor/index.ts";
import * as projectSettings from "../project_lead/store.ts";
import * as avatar from "../projects/avatar_read.ts";
import * as icon from "../projects/icon_read.ts";
import { prompts } from "../prompts/store.ts";
import * as repos from "../repos/store.ts";
import { type HubDb, runCountingRows } from "./db.ts";

/** A thread row: the summary, and what the node stream last said of its run. */
export type StoredThread = {
  thread: ThreadSummary;
  lastSequence?: number;
  /** The session's latest run id when this row was written. */
  lastRunId?: string;
  turnRunIds?: string[];
  /** That run's phase: a ThreadStatus, or "usage_limited". */
  lastRunStatus?: string;
};

/** The hub's one store, `hub.area("store")`. */
export const store = (hub: Hub) => hub.area("store", (h) => new HubStore(h.db, (thread) => h.peek<Executors>("executors")?.tracked(thread)?.turnRunIds));

/**
 * The machine-owned tables `machineRemove` clears by `machine_id`: the machine itself, its keys/roles/caps,
 * cursors, active sessions/threads and deliveries on that machine. Bots live in the workspace, not on a machine,
 * so bot tables (`BOT_TABLES`) stay intact when a machine is removed.
 */
export const MACHINE_TABLES = [
  "machines",
  "node_keys",
  "enroll_tokens",
  "machine_roles",
  "share_links",
  "slot_machine_caps",
  "slot_claims",
  "shell_cursors",
  "threads",
  "thread_accounts",
  "task_threads",
  "session_prompts",
  "queued_writes",
  "wakes",
  "screen_waits",
  "vault_deliveries",
  "lead_orphans",
] as const;

/**
 * Bot-owned tables keyed by `(machine_id, project_id)` as stable opaque bot identity: kept across `machineRemove`
 * (bots are not tied to a machine and carry on elsewhere) and cleared when a bot itself is erased or forgotten.
 */
export const BOT_TABLES = [
  "projects",
  "project_settings",
  "hosted_removed",
  "project_env",
  "project_avatars",
  "project_icons",
  "project_setup_changes",
  "project_setup_clones",
  "ai_picks",
  "work_projects",
  "metric_project_repos",
  "slot_shares",
  "task_steps",
  "steers",
  "chat_projects",
  "chat_messages",
  "chat_message_pins",
  // How far each person has read its chat (hub/chat_reads).
  "chat_reads",
  "chat_status_lines",
  "checklists",
  "leads",
  "lead_mcp",
  "lead_run_inputs",
  "lead_follow_up",
  // Research orders whose answer the person is owed (leads/owed.ts).
  "research_owed",
  // What the unanswered check knows of each of the person's messages (chat/unanswered.ts).
  "chat_unanswered",
  "lead_transcript_copies",
  "bot_folder_copies",
  "approval_checks",
  "automations",
  "trains",
  "train_watches",
  "order_env",
  "github_order_tokens",
  "github_order_read_tokens",
  "host_order_tokens",
  "host_order_read_tokens",
  "mcp_servers",
  "mcp_oauth",
  "mcp_secret_forgets",
  "mcp_failed_tests",
  "memory_changes",
  "memory_imports",
  "memory_refreshes",
  "memory_refresh_lines",
  "memory_lines",
  "project_approvals",
  "project_auto_approved",
  "project_sites",
  "skill_versions",
  "skill_uses",
  "artifact_versions",
  "artifact_seen",
  "browser_sessions",
  // Its saved browser sign-ins (hub/browser/signins.ts).
  "browser_signins",
  "vault_imports",
] as const;

/**
 * Tables with a `machine_id` that `machineRemove` keeps: bot data (bots outlive any machine they ran on), the record
 * of work done, and revoked node keys. A test holds every table to one list or the other.
 */
export const MACHINE_KEEPS = [
  ...BOT_TABLES,
  "events",
  // The workspace's audit log: what was done on a machine's bots outlives them, for a year (hub/audit).
  "audit_log",
  "time_spans",
  // The spans' hourly digests, kept as long as the spans.
  "time_digests",
  "time_orders",
  "time_lead_runs",
  "time_wakes",
  "metric_merges",
  "metric_touches",
  // The Usage page's counts, kept with the orders and tasks they count.
  "usage_facts",
  "usage_tokens",
  "model_free_jobs",
  "workstreams",
  "tasks",
  "mac_removals",
  // What its agents wrote to each other: the person's audit, kept with the tasks it names.
  "agent_messages",
  "changes",
  // Which GitHub issue opened which order, kept with the orders: its labelling never opens a second one (hub/issues).
  "issue_orders",
  "project_erases",
  "pair_codes",
  // Every use of the vault: the person's audit, pruned after a year (vault.rs AUDIT_DAYS).
  "vault_audit",
  // The key the machine was removed with: its node, back with it, is told so and stops (revokeNodeKey).
  "removed_node_keys",
  "repos",
  "project_asks",
  "vault_items",
] as const;

/** `machineRemove`'s deletes, in the caller's transaction. Only machine-owned rows go; bots stay. How many rows went. */
function forgetMachine(db: HubDb, m: string): number {
  const { conn } = db;
  let n = 0;
  conn.query("UPDATE leads SET switch_due = 4 WHERE coalesce(thread_machine, machine_id) = ?").run(m);
  conn.query(`UPDATE requests SET data = json_set(data, '$.gatedMachine', NULL)
    WHERE kind = 'approval' AND state IN ('open', 'approved') AND json_type(data, '$.gated') = 'object'
    AND json_extract(data, '$.projectRef.machineId') = ?`).run(m);
  const pending = conn.query<{ write_id: number; thread_id: string; client_request_id: string; steer_id: string | null; sent_ms: number | null; machine_id: string; project_id: string }, [string]>(
    `SELECT q.write_id, q.thread_id, q.client_request_id, q.steer_id, q.sent_ms, l.machine_id, l.project_id FROM queued_writes q
     JOIN leads l ON coalesce(l.thread_machine, l.machine_id) = q.machine_id AND l.thread_id = q.thread_id
     JOIN projects p ON p.machine_id = l.machine_id AND p.project_id = l.project_id
     WHERE q.machine_id = ? AND q.wake_id IS NULL`).all(m);
  const keep = pending.filter(row => {
    const run = sendRunId({ machineId: m, threadId: row.thread_id }, row.client_request_id);
    if (row.steer_id) return conn.query(`SELECT 1 FROM steers s JOIN workstreams w ON w.n = CAST(substr(s.workstream_id, 2) AS INTEGER)
      WHERE s.n = CAST(substr(?, 2) AS INTEGER) AND s.run_id = ? AND s.task_id IS NULL AND w.machine_id = ? AND w.project_id = ?`)
      .get(row.steer_id, run, row.machine_id, row.project_id);
    const binding = [row.machine_id, row.project_id, m, row.thread_id, run] as const;
    const match = `machine_id = ? AND project_id = ? AND thread_machine = ? AND thread_id = ? AND run_id = ?`;
    const input = conn.query(`SELECT json_type(input, '$.intents') IS NOT NULL AND json_type(input, '$.wakeEvents') IS NULL
      AND json_type(input, '$.wakeTemplate') IS NULL AS legacy FROM lead_run_inputs WHERE ${match}`).get(...binding) as { legacy: number } | null;
    if (input?.legacy && row.sent_ms === null && row.client_request_id.startsWith("fleetd-wake:")) {
      const template = prompts(db).forThread(m, row.thread_id).get("lead.wake").text;
      conn.query(`UPDATE lead_run_inputs SET input = json_insert(input, '$.wakeTemplate', ?) WHERE ${match}`).run(template, ...binding);
    }
    return input;
  });
  n += conn.query("DELETE FROM queued_writes WHERE machine_id = ? AND write_id NOT IN (SELECT value FROM json_each(?))")
    .run(m, JSON.stringify(keep.map(row => row.write_id))).changes;
  for (const table of MACHINE_TABLES) if (table !== "queued_writes") n += conn.query(`DELETE FROM ${table} WHERE machine_id = ?`).run(m).changes;
  for (const sql of [
    "DELETE FROM project_checkouts WHERE run_machine_id = ?1",
    "DELETE FROM session_places WHERE origin_machine = ?1 OR runner_id = ?1",
  ]) {
    n += conn.query(sql).run(m).changes;
  }
  return n;
}

export function forgetRemovedLeadWrites(conn: Database, r: ProjectRef): number {
  return conn.query(`DELETE FROM queued_writes WHERE (machine_id, thread_id) IN (
    SELECT coalesce(thread_machine, machine_id), thread_id FROM leads WHERE machine_id = ? AND project_id = ? AND switch_due = 4)`)
    .run(r.machineId, r.projectId).changes;
}

/** A person's saved list of project refs without `r` (hub/sidebar_order and hub/chat_pins `forget`). */
function forgetRef(conn: Database, table: "sidebar_orders" | "chat_pins", r: ProjectRef): void {
  const rows = conn.query<{ person_id: string; refs: string }, []>(`SELECT person_id, refs FROM ${table}`).all();
  for (const { person_id, refs } of rows) {
    let list: ProjectRef[];
    try {
      list = JSON.parse(refs) as ProjectRef[];
    } catch {
      if (table === "sidebar_orders") continue;
      list = [];
    }
    if (!Array.isArray(list)) continue;
    const same = (o: ProjectRef) => o.machineId === r.machineId && o.projectId === r.projectId;
    if (!list.some(same)) continue;
    const kept = list.filter((o) => !same(o)).map((o) => ({ machineId: o.machineId, projectId: o.projectId }));
    conn.query(`UPDATE ${table} SET refs = ? WHERE person_id = ?`).run(JSON.stringify(kept), person_id);
  }
}

/** An empty machine or project id is the hub's own, not a project's (hub/project_lead/erase.rs `a_project`). */
function aProject(r: ProjectRef): void {
  if (r.machineId === "" || r.projectId === "") {
    throw new Error("an empty machine or bot id is the workspace's own, not a bot's: nothing was erased");
  }
}

/**
 * The project with what the hub keeps of it, whatever its stored row says: its repos from `repos`, and from
 * `project_settings` who made it, its archive, its bot's color and shape, who merges its PRs and how.
 */
function hydrateProject(
  stored: ProjectSummary,
  held: ReturnType<typeof repos.of>,
  kept: ReturnType<typeof projectSettings.kept>,
  picture: string | undefined,
  pickedIcon: ReturnType<typeof icon.of>,
): ProjectSummary {
  const {
    repos: _repos,
    createdBy: _createdBy,
    archivedAt: _archivedAt,
    archivedBy: _archivedBy,
    avatar: _avatar,
    avatarColor: _avatarColor,
    avatarShape: _avatarShape,
    issueOrders: _issueOrders,
    proofByUse: _proofByUse,
    simpleMode: _simpleMode,
    merges: _merges,
    mergeMode: _mergeMode,
    review: _review,
    icon: _icon,
    ...project
  } = stored;
  const out: ProjectSummary = project;
  if (held.length > 0) out.repos = held;
  const k = kept ?? {};
  if (k.createdBy) out.createdBy = k.createdBy;
  if (k.archivedAt !== undefined) out.archivedAt = k.archivedAt;
  if (k.archivedBy !== undefined) out.archivedBy = k.archivedBy;
  if (k.avatarColor !== undefined) out.avatarColor = k.avatarColor;
  if (k.avatarShape !== undefined) out.avatarShape = k.avatarShape;
  // Its issues-as-orders switch, shown once it has a repo on GitHub to watch.
  if (held.some((x) => githubRepoOfKey(x.repoKey) !== undefined)) out.issueOrders = k.issueOrdersOff !== true;
  out.proofByUse = k.proofByUse === true;
  out.simpleMode = projectSettings.simpleOn(k, stored, held);
  // A project with no row of its own is new: people merge its PRs.
  out.merges = k.merges ?? "people";
  if (k.mergeMode !== undefined) out.mergeMode = k.mergeMode;
  if (picture !== undefined) out.avatar = picture;
  out.icon = pickedIcon;
  return out;
}

function withRepos(conn: Database, stored: ProjectSummary): ProjectSummary {
  const r = { machineId: stored.machineId, projectId: stored.projectId };
  return hydrateProject(stored, repos.of(conn, r), projectSettings.kept(conn, r), avatar.of(conn, r), icon.of(conn, r));
}

function withReposMany(conn: Database, list: ProjectSummary[]): ProjectSummary[] {
  if (list.length === 0) return [];
  if (list.length === 1) return [withRepos(conn, list[0]!)];
  const allRepos = repos.allByProject(conn);
  const allKept = projectSettings.keptAll(conn);
  const allAvatars = avatar.all(conn);
  const allIcons = icon.all(conn);
  return list.map((stored) => {
    const r = { machineId: stored.machineId, projectId: stored.projectId };
    const key = `${r.machineId}\0${r.projectId}`;
    return hydrateProject(stored, allRepos.get(key) ?? [], allKept.get(key), allAvatars.get(key), allIcons.get(key) ?? icon.derived(r));
  });
}

/** What a node's report keeps in the `projects` row: the hub's own fields are served from its tables. */
function nodeRow(machineId: MachineId, project: ProjectSummary): ProjectSummary {
  const {
    repos: _repos,
    createdBy: _createdBy,
    archivedAt: _archivedAt,
    archivedBy: _archivedBy,
    avatar: _avatar,
    avatarColor: _avatarColor,
    avatarShape: _avatarShape,
    issueOrders: _issueOrders,
    proofByUse: _proofByUse,
    simpleMode: _simpleMode,
    merges: _merges,
    mergeMode: _mergeMode,
    review: _review,
    icon: _icon,
    ...row
  } = project;
  return { ...row, machineId };
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

const MACHINE_UPSERT =
  "INSERT INTO machines (machine_id, data) VALUES (?, ?) ON CONFLICT (machine_id) DO UPDATE SET data = excluded.data";

type ThreadRow = { data: string; last_sequence: number | null; last_run_id: string | null; last_run_status: string | null; turn_run_ids: string | null };

export class HubStore {
  constructor(readonly db: HubDb, private readonly turnRuns?: (thread: ThreadRef) => string[] | undefined) {}

  private get conn(): Database {
    return this.db.conn;
  }

  private decodeAll<T>(sql: string, params: SQLQueryBindings[] | Record<string, SQLQueryBindings> = []): T[] {
    return this.db.all<{ data: string }>(sql, params).map((r) => JSON.parse(r.data) as T);
  }

  private machine(machineId: MachineId): Machine | undefined {
    const row = this.conn.query<{ data: string }, [string]>("SELECT data FROM machines WHERE machine_id = ?").get(machineId);
    return row ? (JSON.parse(row.data) as Machine) : undefined;
  }

  /** `pubKey`, when given, replaces the machine's node key. */
  machineUpsert(machine: Machine, pubKey?: string): void {
    const data = JSON.stringify(machine);
    this.db.transaction((conn) => {
      conn.query(MACHINE_UPSERT).run(machine.machineId, data);
      if (pubKey !== undefined) {
        conn
          .query(
            "INSERT INTO node_keys (machine_id, pub_key) VALUES (?, ?) ON CONFLICT (machine_id) DO UPDATE SET pub_key = excluded.pub_key",
          )
          .run(machine.machineId, pubKey);
      }
    });
  }

  machineGet(machineId: MachineId): Machine | undefined {
    return this.machine(machineId);
  }

  machinesList(): Machine[] {
    return this.decodeAll<Machine>("SELECT data FROM machines ORDER BY machine_id");
  }

  /** The titles of the projects whose lead currently runs on `machineId`, by title. */
  machineLeadProjects(machineId: MachineId): string[] {
    return this.conn
      .query<{ title: string }, [string]>(
        `SELECT coalesce(json_extract(p.data, '$.title'), l.project_id) AS title FROM leads l
                     LEFT JOIN projects p ON p.machine_id = l.machine_id AND p.project_id = l.project_id
                     WHERE coalesce(l.thread_machine, l.machine_id) = ? ORDER BY title`,
      )
      .all(machineId)
      .map((r) => r.title);
  }

  /** Sets the status and `lastSeenAt = at`. A no-op for an unknown machine. */
  machineSetStatus(machineId: MachineId, status: MachineStatus, at: Timestamp): void {
    this.db.transaction((conn) => {
      const machine = this.machine(machineId);
      if (!machine) return;
      conn.query(MACHINE_UPSERT).run(machineId, JSON.stringify({ ...machine, status, lastSeenAt: at }));
    });
  }

  /**
   * Forgets the machine (`fleetd machine remove`): every row of its in MACHINE_TABLES, so another machine's rows
   * under the same project ids stay. Safe to run again. How many rows went.
   */
  machineRemove(machineId: MachineId): number {
    return this.db.transaction(() => forgetMachine(this.db, machineId));
  }

  /**
   * Forgets one project of a machine the hub no longer has, where no node is left to remove it: its rows in
   * MACHINE_TABLES that name it or one of its threads. How many rows went.
   */
  machineProjectForget(r: ProjectRef): number {
    aProject(r);
    const { machineId: m, projectId: p } = r;
    return this.db.transaction((conn) => {
      let n = conn
        .query(
          `DELETE FROM automation_runs WHERE automation_id IN
                       (SELECT automation_id FROM automations WHERE machine_id = ? AND project_id = ?)`,
        )
        .run(m, p).changes;
      n += forgetRemovedLeadWrites(conn, r);
      const byProject: string[] = [];
      for (const table of [...BOT_TABLES, ...MACHINE_TABLES]) {
        const columns = conn
          .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)")
          .all(table)
          .map((c) => c.name);
        if (columns.includes("project_id")) byProject.push(table);
        else if (columns.includes("thread_id")) {
          // Before `threads` goes: it says which threads are the project's.
          n += conn
            .query(
              `DELETE FROM ${table} WHERE machine_id = ?1 AND thread_id IN
                               (SELECT thread_id FROM threads WHERE machine_id = ?1 AND project_id = ?2)`,
            )
            .run(m, p).changes;
        }
      }
      for (const table of byProject) {
        n += runCountingRows(conn, `DELETE FROM ${table} WHERE machine_id = ? AND project_id = ?`, m, p);
      }
      for (const sql of [
        `DELETE FROM repos WHERE (machine_id = ?1 AND project_id = ?2)
                   OR (checkout_machine_id = ?1 AND checkout_project_id = ?2)`,
        "DELETE FROM project_asks WHERE from_machine_id = ?1 AND from_project_id = ?2",
        "DELETE FROM project_checkouts WHERE bot_machine_id = ?1 AND bot_project_id = ?2",
        "DELETE FROM lead_orphans WHERE bot_machine_id = ?1 AND bot_project_id = ?2",
        "DELETE FROM session_places WHERE origin_machine = ?1 AND project_id = ?2",
        "DELETE FROM vault_items WHERE machine_id = ?1 AND project_id = ?2",
      ]) {
        n += conn.query(sql).run(m, p).changes;
      }
      forgetRef(conn, "sidebar_orders", r);
      forgetRef(conn, "chat_pins", r);
      return n;
    });
  }

  /** Takes a moved bot's copy out of the bot list (project_lead/erase.ts `dropMovedCopies`): the hub's entry of it, and nothing else. */
  projectForgetCopy(r: ProjectRef): void {
    aProject(r);
    this.db.transaction((conn) => {
      for (const table of ["projects", "repos", "work_projects", "metric_project_repos", "chat_projects"]) {
        conn.query(`DELETE FROM ${table} WHERE machine_id = ? AND project_id = ?`).run(r.machineId, r.projectId);
      }
      conn.query("DELETE FROM project_checkouts WHERE bot_machine_id = ? AND bot_project_id = ?").run(r.machineId, r.projectId);
      forgetRef(conn, "sidebar_orders", r);
    });
  }

  checkoutUpsert(
    bot: ProjectRef,
    runMachineId: MachineId,
    nodeProjectId: string,
    workspaceRoot: string,
    repoName = "",
    updatedMs = Date.now(),
  ): void {
    this.conn
      .query(
        `INSERT INTO project_checkouts (bot_machine_id, bot_project_id, run_machine_id, repo_name, node_project_id, workspace_root, updated_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT (bot_machine_id, bot_project_id, run_machine_id, repo_name) DO UPDATE SET
           node_project_id = excluded.node_project_id,
           workspace_root = excluded.workspace_root,
           updated_ms = excluded.updated_ms`,
      )
      .run(bot.machineId, bot.projectId, runMachineId, repoName, nodeProjectId, workspaceRoot, updatedMs);
  }

  checkoutGet(bot: ProjectRef, runMachineId: MachineId, repoName = ""): { nodeProjectId: string; workspaceRoot: string } | undefined {
    const row = this.conn
      .query<{ node_project_id: string; workspace_root: string }, [string, string, string, string]>(
        `SELECT node_project_id, workspace_root FROM project_checkouts
         WHERE bot_machine_id = ? AND bot_project_id = ? AND run_machine_id = ? AND repo_name = ?`,
      )
      .get(bot.machineId, bot.projectId, runMachineId, repoName);
    return row ? { nodeProjectId: row.node_project_id, workspaceRoot: row.workspace_root } : undefined;
  }

  checkoutList(bot: ProjectRef): { runMachineId: MachineId; repoName: string; nodeProjectId: string; workspaceRoot: string }[] {
    return this.conn
      .query<{ run_machine_id: string; repo_name: string; node_project_id: string; workspace_root: string }, [string, string]>(
        `SELECT run_machine_id, repo_name, node_project_id, workspace_root FROM project_checkouts
         WHERE bot_machine_id = ? AND bot_project_id = ? ORDER BY run_machine_id, repo_name`,
      )
      .all(bot.machineId, bot.projectId)
      .map((r) => ({
        runMachineId: r.run_machine_id,
        repoName: r.repo_name,
        nodeProjectId: r.node_project_id,
        workspaceRoot: r.workspace_root,
      }));
  }

  checkoutDelete(runMachineId: MachineId, nodeProjectId: string): void {
    this.conn.query("DELETE FROM project_checkouts WHERE run_machine_id = ? AND node_project_id = ?").run(runMachineId, nodeProjectId);
  }

  /** Resolves a node's `(runMachineId, nodeProjectId)` back to its canonical bot `ProjectRef`: the bot that moved there
   * before its copy, which an older hub stored as a bot of its own (project_lead/erase.ts `dropMovedCopies`). */
  botForNodeProject(runMachineId: MachineId, nodeProjectId: string): ProjectRef | undefined {
    const viaCheckout = this.conn
      .query<{ bot_machine_id: string; bot_project_id: string }, [string, string]>(
        "SELECT bot_machine_id, bot_project_id FROM project_checkouts WHERE run_machine_id = ? AND node_project_id = ? ORDER BY bot_machine_id = run_machine_id LIMIT 1",
      )
      .get(runMachineId, nodeProjectId);
    if (viaCheckout) return { machineId: viaCheckout.bot_machine_id, projectId: viaCheckout.bot_project_id };
    const exact = this.conn
      .query<{ machine_id: string; project_id: string }, [string, string]>(
        "SELECT machine_id, project_id FROM projects WHERE machine_id = ? AND project_id = ? LIMIT 1",
      )
      .get(runMachineId, nodeProjectId);
    if (exact) return { machineId: exact.machine_id, projectId: exact.project_id };
    const byId = this.conn
      .query<{ machine_id: string; project_id: string }, [string]>(
        "SELECT machine_id, project_id FROM projects WHERE project_id = ? ORDER BY machine_id LIMIT 1",
      )
      .get(nodeProjectId);
    return byId ? { machineId: byId.machine_id, projectId: byId.project_id } : undefined;
  }

  /** The bot's workspace root on `runMachineId`, from its recorded checkout or its original row when on its initial machine. */
  workspaceRootOn(bot: ProjectRef, runMachineId: MachineId): string | undefined {
    const checkout = this.checkoutGet(bot, runMachineId, "");
    if (checkout) return checkout.workspaceRoot;
    if (runMachineId === bot.machineId) return this.projectGet(bot)?.workspaceRoot;
    return undefined;
  }

  onFirstProjects?: () => void;

  projectsUpsertMany(machineId: MachineId, projects: ProjectSummary[]): void {
    const now = Date.now();
    this.db.transaction((conn) => {
      const stmt = conn.query(
        `INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (machine_id, project_id) DO UPDATE SET
         search = excluded.search, last_activity_at = excluded.last_activity_at, data = excluded.data`,
      );
      const ck = conn.query(
        `INSERT INTO project_checkouts (bot_machine_id, bot_project_id, run_machine_id, repo_name, node_project_id, workspace_root, updated_ms)
         VALUES (?1, ?2, ?3, '', ?4, ?5, ?6)
         ON CONFLICT (bot_machine_id, bot_project_id, run_machine_id, repo_name) DO UPDATE SET
           node_project_id = excluded.node_project_id, workspace_root = excluded.workspace_root, updated_ms = excluded.updated_ms`,
      );
      for (const project of projects) {
        const mapped = conn
          .query<{ bot_machine_id: string; bot_project_id: string; repo_name: string }, [string, string]>(
            "SELECT bot_machine_id, bot_project_id, repo_name FROM project_checkouts WHERE run_machine_id = ? AND node_project_id = ? ORDER BY bot_machine_id = run_machine_id LIMIT 1",
          )
          .get(machineId, project.projectId);
        if (mapped) {
          conn
            .query(
              `UPDATE project_checkouts SET workspace_root = ?1, updated_ms = ?2
               WHERE bot_machine_id = ?3 AND bot_project_id = ?4 AND run_machine_id = ?5 AND repo_name = ?6`,
            )
            .run(project.workspaceRoot, now, mapped.bot_machine_id, mapped.bot_project_id, machineId, mapped.repo_name);
          if (mapped.bot_machine_id === machineId && mapped.bot_project_id === project.projectId) {
            const row = nodeRow(machineId, project);
            stmt.run(machineId, row.projectId, `${row.title}\n${row.workspaceRoot}`, row.lastActivityAt, JSON.stringify(row));
            repos.ensureOwn(conn, { machineId, projectId: row.projectId });
          } else if (mapped.repo_name === "") {
            conn
              .query(
                `UPDATE projects SET last_activity_at = CASE WHEN ?1 > last_activity_at THEN ?1 ELSE last_activity_at END
                 WHERE machine_id = ?2 AND project_id = ?3`,
              )
              .run(project.lastActivityAt, mapped.bot_machine_id, mapped.bot_project_id);
          }
          continue;
        }
        // Its repos are the hub's, served from `repos` (`withRepos`); a node never knows them.
        const row = nodeRow(machineId, project);
        stmt.run(machineId, row.projectId, `${row.title}\n${row.workspaceRoot}`, row.lastActivityAt, JSON.stringify(row));
        ck.run(machineId, row.projectId, machineId, row.projectId, row.workspaceRoot, now);
        repos.ensureOwn(conn, { machineId, projectId: row.projectId });
      }
    });
    if (projects.length && this.onFirstProjects) {
      const ready = this.onFirstProjects;
      delete this.onFirstProjects;
      ready();
    }
  }

  /**
   * Every project the nodes reported, attached checkouts too, newest activity first. `query` matches title or
   * workspace root, case-insensitively.
   */
  projectsList(machineId?: MachineId, query?: string): ProjectSummary[] {
    return this.projects(machineId, query, false);
  }

  /**
   * `projectsList` as people and leads see it: a checkout another project holds as one of its repos is that
   * project's, so it is left out (`projectGet` still reads it); and so is a project being deleted (`project_erases`),
   * which leaves every list the moment Delete is asked, while its machine still takes it out.
   */
  projectsShown(machineId?: MachineId, query?: string): ProjectSummary[] {
    return this.projects(machineId, query, true);
  }

  private projects(machineId: MachineId | undefined, query: string | undefined, shown: boolean): ProjectSummary[] {
    const like = query ? `%${escapeLike(query)}%` : null;
    return withReposMany(
      this.conn,
      this.decodeAll<ProjectSummary>(
        `SELECT data FROM projects
         WHERE ($machine IS NULL OR machine_id = $machine) AND ($query IS NULL OR search LIKE $query ESCAPE '\\')
           AND NOT ($shown AND EXISTS (SELECT 1 FROM repos r WHERE r.checkout_machine_id = projects.machine_id
             AND r.checkout_project_id = projects.project_id
             AND NOT (r.machine_id = projects.machine_id AND r.project_id = projects.project_id)))
           AND NOT ($shown AND EXISTS (SELECT 1 FROM project_erases e WHERE e.machine_id = projects.machine_id
             AND e.project_id = projects.project_id))
         ORDER BY last_activity_at DESC`,
        { machine: machineId ?? null, query: like, shown: shown ? 1 : 0 },
      ),
    );
  }

  projectGet(r: ProjectRef): ProjectSummary | undefined {
    const row = this.conn
      .query<{ data: string }, [string, string]>("SELECT data FROM projects WHERE machine_id = ? AND project_id = ?")
      .get(r.machineId, r.projectId);
    return row ? withRepos(this.conn, JSON.parse(row.data) as ProjectSummary) : undefined;
  }

  /** Whether a row exists in `projects` for `r`, without hydrating repos, settings, avatars or icons. */
  projectExists(r: ProjectRef): boolean {
    return this.conn.query("SELECT 1 FROM projects WHERE machine_id = ? AND project_id = ?").get(r.machineId, r.projectId) !== null;
  }

  /** Keys (`machineId\0projectId`) of every row in `projects`. */
  existingProjects(): Set<string> {
    const out = new Set<string>();
    for (const row of this.conn.query<{ machine_id: string; project_id: string }, []>("SELECT machine_id, project_id FROM projects").all()) {
      out.add(`${row.machine_id}\u0000${row.project_id}`);
    }
    return out;
  }

  /** Project refs and titles from `projects`, without hydrating repos, settings, avatars or icons. */
  projectTitles(only?: ProjectRef): Map<string, { r: ProjectRef; title: string }> {
    const out = new Map<string, { r: ProjectRef; title: string }>();
    const rows = only
      ? this.conn
          .query<{ machine_id: string; project_id: string; title: string | null }, [string, string]>(
            "SELECT machine_id, project_id, json_extract(data, '$.title') AS title FROM projects WHERE machine_id = ? AND project_id = ?",
          )
          .all(only.machineId, only.projectId)
      : this.conn
          .query<{ machine_id: string; project_id: string; title: string | null }, []>(
            "SELECT machine_id, project_id, json_extract(data, '$.title') AS title FROM projects",
          )
          .all();
    for (const row of rows) {
      const r = { machineId: row.machine_id, projectId: row.project_id };
      out.set(`${row.machine_id}\u0000${row.project_id}`, { r, title: row.title ?? row.project_id });
    }
    return out;
  }

  /** Whether the hub has the project (or a checkout on `r.machineId`); a hub-wide (empty) id counts as had. */
  projectKnown(r: ProjectRef): boolean {
    if (r.machineId === "" || r.projectId === "") return true;
    return (
      this.conn.query("SELECT 1 FROM projects WHERE machine_id = ? AND project_id = ?").get(r.machineId, r.projectId) !== null ||
      this.conn.query("SELECT 1 FROM project_checkouts WHERE run_machine_id = ? AND node_project_id = ?").get(r.machineId, r.projectId) !== null
    );
  }

  /** Drops the project, its cached threads, its settings and its repos, once its node no longer has it. */
  projectRemove(r: ProjectRef): void {
    this.db.transaction((conn) => {
      for (const table of [
        "projects",
        "threads",
        "project_settings",
        "project_env",
        "mcp_servers",
        "order_env",
        "memory_changes",
        "memory_refreshes",
        "memory_refresh_lines",
        "memory_lines",
        "project_sites",
        "project_approvals",
        "project_auto_approved",
        "project_avatars",
        "project_icons",
        "project_setup_changes",
        "project_setup_clones",
        "skill_versions",
        "skill_uses",
        "artifact_versions",
        "artifact_seen",
        "chat_reads",
      ]) {
        conn.query(`DELETE FROM ${table} WHERE machine_id = ? AND project_id = ?`).run(r.machineId, r.projectId);
      }
      repos.removeProject(conn, r);
      forgetRef(conn, "sidebar_orders", r);
      forgetRef(conn, "chat_pins", r);
    });
  }

  /** An absent `lastSequence`, `lastRunId` or `lastRunStatus` keeps the stored one. */
  threadUpsert(stored: StoredThread): void {
    const t = stored.thread;
    const runs = stored.turnRunIds ?? this.turnRuns?.(t);
    const joined = stored.lastRunId && runs && runs.length > 1 && runs.includes(stored.lastRunId);
    this.conn
      .query(
        `INSERT INTO threads (machine_id, thread_id, project_id, last_progress_at, last_sequence, last_run_id, last_run_status, data, turn_run_ids)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (machine_id, thread_id) DO UPDATE SET
         project_id = excluded.project_id, last_progress_at = excluded.last_progress_at,
         last_sequence = COALESCE(excluded.last_sequence, threads.last_sequence),
         last_run_id = COALESCE(excluded.last_run_id, threads.last_run_id),
         last_run_status = COALESCE(excluded.last_run_status, threads.last_run_status), data = excluded.data,
         turn_run_ids = excluded.turn_run_ids`,
      )
      .run(
        t.machineId,
        t.threadId,
        t.projectId,
        t.lastProgressAt,
        stored.lastSequence ?? null,
        stored.lastRunId ?? null,
        stored.lastRunStatus ?? null,
        JSON.stringify(t),
        joined ? JSON.stringify(runs) : null,
      );
  }

  threadGet(r: ThreadRef): StoredThread | undefined {
    const row = this.conn
      .query<ThreadRow, [string, string]>(
        "SELECT data, last_sequence, last_run_id, last_run_status, turn_run_ids FROM threads WHERE machine_id = ? AND thread_id = ?",
      )
      .get(r.machineId, r.threadId);
    if (!row) return undefined;
    const out: StoredThread = { thread: JSON.parse(row.data) as ThreadSummary };
    if (row.last_sequence !== null) out.lastSequence = row.last_sequence;
    if (row.last_run_id !== null) out.lastRunId = row.last_run_id;
    if (row.turn_run_ids !== null) out.turnRunIds = JSON.parse(row.turn_run_ids) as string[];
    if (row.last_run_status !== null) out.lastRunStatus = row.last_run_status;
    return out;
  }

  /** Batch `threadGet` for many thread refs in one query; keyed by `${machineId}\0${threadId}`. */
  threadsGetMany(refs: readonly ThreadRef[]): Map<string, StoredThread> {
    const out = new Map<string, StoredThread>();
    if (refs.length === 0) return out;
    const unique = new Map<string, [string, string]>();
    for (const r of refs) {
      const k = `${r.machineId}\u0000${r.threadId}`;
      if (!unique.has(k)) unique.set(k, [r.machineId, r.threadId]);
    }
    const rows = this.conn
      .query<ThreadRow & { machine_id: string; thread_id: string }, [string]>(
        `SELECT machine_id, thread_id, data, last_sequence, last_run_id, last_run_status, turn_run_ids FROM threads
         WHERE (machine_id, thread_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?1))`,
      )
      .all(JSON.stringify([...unique.values()]));
    for (const row of rows) {
      const stored: StoredThread = { thread: JSON.parse(row.data) as ThreadSummary };
      if (row.last_sequence !== null) stored.lastSequence = row.last_sequence;
      if (row.last_run_id !== null) stored.lastRunId = row.last_run_id;
      if (row.turn_run_ids !== null) stored.turnRunIds = JSON.parse(row.turn_run_ids) as string[];
      if (row.last_run_status !== null) stored.lastRunStatus = row.last_run_status;
      out.set(`${row.machine_id}\u0000${row.thread_id}`, stored);
    }
    return out;
  }

  /** Threads whose last known status is "running", on every machine; stale rows never run again. */
  threadsRunning(): ThreadSummary[] {
    return this.decodeAll<ThreadSummary>(
      "SELECT data FROM threads WHERE json_valid(data) AND json_extract(data, '$.status') = 'running' AND COALESCE(json_extract(data, '$.stale'), 0) = 0",
    );
  }

  /** Newest progress first. */
  threadsByProject(r: ProjectRef, limit: number): ThreadSummary[] {
    return this.decodeAll<ThreadSummary>(
      "SELECT data FROM threads WHERE machine_id = ? AND project_id = ? ORDER BY last_progress_at DESC LIMIT ?",
      [r.machineId, r.projectId, limit],
    );
  }

  /**
   * Marks the machine's rows outside `present` stale, as of `asOf`; returns how many it marked. A thread its node
   * has no session for never resumes.
   */
  threadsMarkStale(machineId: MachineId, present: Set<string>, asOf: string): number {
    const ids = this.conn
      .query<{ thread_id: string }, [string]>(
        "SELECT thread_id FROM threads WHERE machine_id = ? AND COALESCE(json_extract(data, '$.stale'), 0) = 0",
      )
      .all(machineId)
      .map((r) => r.thread_id);
    let marked = 0;
    const mark = this.conn.query(
      "UPDATE threads SET data = json_set(data, '$.stale', json('true'), '$.asOf', ?) WHERE machine_id = ? AND thread_id = ?",
    );
    for (const id of ids) if (!present.has(id)) marked += mark.run(asOf, machineId, id).changes;
    return marked;
  }

  /** The machine stream's cursor per machine. */
  cursorGet(machineId: MachineId): number | undefined {
    return (
      this.conn.query<{ seq: number }, [string]>("SELECT seq FROM shell_cursors WHERE machine_id = ?").get(machineId)?.seq ??
      undefined
    );
  }

  cursorSet(machineId: MachineId, seq: number): void {
    this.conn
      .query(
        "INSERT INTO shell_cursors (machine_id, seq) VALUES (?, ?) ON CONFLICT (machine_id) DO UPDATE SET seq = excluded.seq",
      )
      .run(machineId, seq);
  }
}

// Deleting a project erases it (D287): `project_remove` of a project forgets it on its node, which also deletes its sessions, their transcripts and the attachments in its folder,
// then `erase` deletes everything of it the hub keeps: its chat and the events that carried it, its approvals and
// purchases (`requests`), asks and decisions, its orders and what they hold, its memory and skills, its attachments
// and its screen recordings, its variables, sign-ins and links, and the time inspector's record of its sessions. Its
// agents' slots and its own max agents go from the slot board, and its project.removed stays in the log for the open
// apps. Every table that names a bot is one the delete clears or one it keeps, named with why (erase_tables.ts).
//
// The delete is marked as asked for first (`project_erases`, `asked`): when its node removes the project but its answer
// never reaches the hub, `run` finishes the erase once the hub's cache no longer has the project, at the node's
// `project_removed` or the first snapshot after, and at the hub's start.
import type { Database } from "bun:sqlite";
import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { HubEventType, ProjectRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { previewsOf } from "../intake/preview.ts";
import { projectDirName } from "../memory/index.ts";
import type { HubDb } from "../store/db.ts";
import { events } from "../store/events.ts";
import { dropGone } from "../find/docs.ts";
import { BOT_TABLES, forgetRemovedLeadWrites, MACHINE_TABLES, store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import { resetHours } from "../time/store.ts";
import { botGone } from "../vault/gone.ts";
import { aProject, BY_KEY, BY_ORDER, BY_PROJECT, BY_THREAD, hubWide } from "./erase_tables.ts";

export { aProject, BOT_KEEPS, BY_KEY, BY_ORDER, BY_PROJECT, BY_THREAD, ERASED, hubWide } from "./erase_tables.ts";

const projectKey = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

/** The slot board, as the slots area keeps it (`hub.area("slots")`); absent until that area is ported (D355). */
type Slots = { forgetProject(r: ProjectRef): void };

/** The vault's delivery passes (vault/deliver.ts `deliveries`); absent until a first pass, and its sweep passes every machine. */
type Passes = { reconcile(m: string): Promise<void> };

/** What a delete asked for, kept with its mark so a delete a restart cut off picks up the same (projects/remove.ts). */
export interface EraseAsk {
  readonly removeWorktrees: boolean;
  readonly removeFolder: boolean;
  /** Who deleted it, for the `project.erased` its other people are told once it is gone. */
  readonly by?: { readonly name: string; readonly personId?: string };
}

/**
 * Marks the project's delete as asked for, before its node is asked: from then on no list shows it
 * (`projectsShown`), and `run` finishes it if the answer never comes.
 */
export function asked(hub: Hub, r: ProjectRef, ask?: EraseAsk): void {
  hub.db.conn
    .query("INSERT OR REPLACE INTO project_erases (machine_id, project_id, asked_ms, ask) VALUES (?, ?, ?, ?)")
    .run(r.machineId, r.projectId, hub.clock.now(), ask === undefined ? null : JSON.stringify(ask));
}

/** Whether the bot's delete was asked for and hasn't finished: no list shows it, and it is not there to add again. */
export function beingDeleted(hub: Hub, r: ProjectRef): boolean {
  return hub.db.conn.query("SELECT 1 FROM project_erases WHERE machine_id = ? AND project_id = ?").get(r.machineId, r.projectId) !== null;
}

/** The deletes asked for whose bot the hub still has: its node hasn't taken it out yet. A mark from before keeps its
 * worktrees' removal and its folder. */
export function stillAsked(hub: Hub): Array<{ r: ProjectRef; ask: EraseAsk }> {
  const rows = hub.db.conn
    .query<{ machine_id: string; project_id: string; ask: string | null }, []>(
      `SELECT e.machine_id, e.project_id, e.ask FROM project_erases e
         JOIN projects p ON p.machine_id = e.machine_id AND p.project_id = e.project_id
       ORDER BY e.asked_ms`,
    )
    .all();
  return rows.map((row) => {
    let ask: EraseAsk = { removeWorktrees: true, removeFolder: false };
    try {
      if (row.ask !== null) ask = { ...ask, ...(JSON.parse(row.ask) as Partial<EraseAsk>) };
    } catch {
      // A mark that doesn't read keeps the safe ask: its folder stays.
    }
    return { r: { machineId: row.machine_id, projectId: row.project_id }, ask };
  });
}

/**
 * Erases each project whose delete was asked for and that the hub's cache no longer has: its node removed it, whether or
 * not its answer came. One its node still has waits. How many were erased.
 */
export function finishPending(hub: Hub): number {
  const pending = hub.db.conn
    .query<{ machine_id: string; project_id: string }, []>("SELECT machine_id, project_id FROM project_erases")
    .all();
  let n = 0;
  for (const row of pending) {
    const r = { machineId: row.machine_id, projectId: row.project_id };
    if (store(hub).projectGet(r) === undefined) {
      erase(hub, r);
      n++;
    }
  }
  return n;
}


/**
 * Projects the hub no longer has, whose rows an older hub left behind: `projects` names their id on no machine, yet a
 * table the forget or the erase clears still holds them, or a person's sidebar order or pins do. Each is erased and
 * forgotten as a project of a removed machine is. A project any machine has under that id is never touched, nor a
 * hub-wide row. Run at the hub's start; how many were pruned.
 */
export function pruneOrphans(hub: Hub): number {
  const found = orphans(hub.db.conn);
  for (const key of found) {
    const [machineId, projectId] = JSON.parse(key) as [string, string];
    const r = { machineId, projectId };
    erase(hub, r);
    store(hub).machineProjectForget(r);
  }
  return found.length;
}

/**
 * Tables fleetd fills by itself for any project a node reports: rows there don't make a moved copy a bot anyone uses.
 * Every bot gets a nightly `memory_refreshes` row, skipped ones too, and `audit_log` is the workspace's history, kept whole.
 */
const AUTOMATIC = new Set([
  "projects", "threads", "session_prompts", "time_spans", "time_digests", "work_projects", "metric_project_repos", "metric_merges",
  "metric_touches", "chat_projects", "repos", "memory_refreshes", "audit_log",
]);

/**
 * The copies of moved bots an older hub stored as bots of their own (leads/sync.ts `prepareBotOnMachine` recorded a copy
 * only after its machine had reported it): each that nobody used leaves the bot list, and its folder is known as the
 * moved bot's again. One with a message, an order, a file, a setting or anything else of its own stays. Only the hub's
 * entry goes: the folder, its machine's project and what the moved lead's sessions left are that bot's. How many went.
 */
export function dropMovedCopies(hub: Hub): number {
  const copies = hub.db.conn
    .query<{ machine_id: string; project_id: string; data: string }, []>(
      `SELECT d.machine_id, d.project_id, d.data FROM projects d WHERE EXISTS (
         SELECT 1 FROM project_checkouts k JOIN projects b ON b.machine_id = k.bot_machine_id AND b.project_id = k.bot_project_id
         WHERE k.run_machine_id = d.machine_id AND k.node_project_id = d.project_id AND k.repo_name = ''
           AND k.bot_machine_id != d.machine_id AND k.bot_project_id = d.project_id)`,
    )
    .all();
  let n = 0;
  for (const { machine_id, project_id, data } of copies) {
    const r = { machineId: machine_id, projectId: project_id };
    if (used(hub.db.conn, r)) continue;
    store(hub).projectForgetCopy(r);
    const { title } = JSON.parse(data) as { title: string };
    // Every open app reads its list again at this event.
    events(hub).append({
      at: isoMs(hub.clock.now()),
      type: "project.removed",
      ...r,
      summary: `The unused second entry of bot "${title}" on ${machine_id} was removed`,
      data: { title },
    });
    n++;
  }
  return n;
}

/** Whether anything but what fleetd fills in by itself names the bot `r`. */
function used(c: Database, r: ProjectRef): boolean {
  const [m, p, key] = [r.machineId, r.projectId, projectKey(r)];
  const has = (sql: string, ...args: string[]) => c.query(sql).get(...args) !== null;
  const tables = c
    .query<{ name: string }, []>(
      `SELECT name FROM sqlite_master t WHERE type = 'table'
         AND (SELECT count(*) FROM pragma_table_info(t.name) WHERE name IN ('machine_id', 'project_id')) = 2`,
    )
    .all();
  for (const { name } of tables) {
    // What the moved lead's sessions read of its skills is counted here too; a skill turned off is a choice of its own.
    const chosen = name === "skill_uses" ? " AND off != 0" : "";
    if (!AUTOMATIC.has(name) && has(`SELECT 1 FROM ${name} WHERE machine_id = ? AND project_id = ?${chosen} LIMIT 1`, m, p)) return true;
  }
  return (
    BY_KEY.some((table) => has(`SELECT 1 FROM ${table} WHERE project_key = ? LIMIT 1`, key)) ||
    has("SELECT 1 FROM attachments WHERE project = ? LIMIT 1", key) ||
    has("SELECT 1 FROM project_asks WHERE (from_machine_id = ?1 AND from_project_id = ?2) OR (to_machine_id = ?1 AND to_project_id = ?2) LIMIT 1", m, p) ||
    has("SELECT 1 FROM memory_tidies WHERE host_machine = ? AND host_project = ? LIMIT 1", m, p) ||
    has("SELECT 1 FROM project_checkouts WHERE bot_machine_id = ?1 AND bot_project_id = ?2 AND (run_machine_id != ?1 OR repo_name != '') LIMIT 1", m, p) ||
    // A repo added to it, or its folder added to another bot as a repo.
    has("SELECT 1 FROM repos WHERE (machine_id = ?1 AND project_id = ?2) != (checkout_machine_id = ?1 AND checkout_project_id = ?2) LIMIT 1", m, p) ||
    has("SELECT 1 FROM chat_pins, json_each(refs) j WHERE json_extract(j.value, '$.machineId') = ? AND json_extract(j.value, '$.projectId') = ? LIMIT 1", m, p)
  );
}

/** `pruneOrphans`' projects, as JSON `[machine, project]`, in order. */
function orphans(c: Database): string[] {
  const live = new Set(c.query<{ project_id: string }, []>("SELECT project_id FROM projects").all().map((r) => r.project_id));
  const out = new Set<string>();
  const tables = [...BOT_TABLES, ...MACHINE_TABLES, "workstreams", "tasks"].filter((t) => t !== "projects");
  for (const table of tables) {
    if (c.query("SELECT 1 FROM pragma_table_info(?) WHERE name = 'project_id'").get(table) === null) continue;
    for (const row of c.query<{ machine_id: string; project_id: string }, []>(`SELECT DISTINCT machine_id, project_id FROM ${table}`).all()) {
      if (!live.has(row.project_id) && !hubWide(row.machine_id, row.project_id)) out.add(JSON.stringify([row.machine_id, row.project_id]));
    }
  }
  for (const table of ["sidebar_orders", "chat_pins"]) {
    for (const { refs } of c.query<{ refs: string }, []>(`SELECT refs FROM ${table}`).all()) {
      let list: unknown;
      try {
        list = JSON.parse(refs);
      } catch {
        list = [];
      }
      if (!Array.isArray(list)) continue;
      for (const r of list as Partial<ProjectRef>[]) {
        if (typeof r?.machineId !== "string" || typeof r.projectId !== "string") continue;
        if (!live.has(r.projectId) && !hubWide(r.machineId, r.projectId)) out.add(JSON.stringify([r.machineId, r.projectId]));
      }
    }
  }
  // A BTreeSet of (machine, project): sorted by machine, then project.
  return [...out].sort((a, b) => {
    const [x, y] = [JSON.parse(a) as string[], JSON.parse(b) as string[]];
    return x[0]! < y[0]! ? -1 : x[0]! > y[0]! ? 1 : x[1]! < y[1]! ? -1 : x[1]! > y[1]! ? 1 : 0;
  });
}

const ERASES: HubEventType[] = ["project.removed"];

/**
 * Prunes what older hubs left of deleted projects, then finishes the erases asked for at the hub's start, then at
 * each `project.removed`, until the hub stops.
 */
export async function run(hub: Hub): Promise<void> {
  try {
    const n = pruneOrphans(hub);
    if (n > 0) console.info(`erased what was left of ${n} deleted projects`);
  } catch (error) {
    console.warn(`what was left of deleted projects wasn't erased: ${(error as Error).message}`);
  }
  try {
    const n = dropMovedCopies(hub);
    if (n > 0) console.info(`${n} copies of moved bots left the bot list`);
  } catch (error) {
    console.warn(`the copies of moved bots weren't looked at: ${(error as Error).message}`);
  }
  const signal = hub.shutdown.signal;
  const log = events(hub);
  let cursor = log.head();
  let due = true;
  while (!signal.aborted) {
    if (due) {
      try {
        finishPending(hub);
      } catch (error) {
        console.warn(`a deleted project's erase wasn't finished: ${(error as Error).message}`);
      }
    }
    try {
      let page = log.page(cursor, ERASES);
      if (page.events.length === 0 && !page.more) page = await log.wait({ cursor: page.cursor, types: ERASES, timeoutSec: 3600 }, signal);
      due = page.events.length > 0;
      cursor = page.cursor;
    } catch (error) {
      if (signal.aborted) return;
      console.warn(`project erases: event log read failed: ${(error as Error).message}`);
      due = true;
      await new Promise<void>((done) => {
        const t = setTimeout(done, 5_000);
        signal.addEventListener("abort", () => (clearTimeout(t), done()), { once: true });
      });
    }
  }
}

/** Erases what the hub keeps of the project `r`, its rows and its files, and its mark. Run once its node has forgotten it. */
export function erase(hub: Hub, r: ProjectRef, removed?: string): void {
  aProject(r);
  // Its tasks' rows go below, so their slots are given back here, while the board still knows whose they are.
  hub.peek<Slots>("slots")?.forgetProject(r);
  // Each machine where another bot holds one of its variables takes it back now, or at its next pass.
  for (const m of erased(hub.db, hub.config.home, r, removed)) {
    void hub
      .peek<Passes>("vault.deliveries")
      ?.reconcile(m)
      .catch((error) => console.warn(`a deleted bot's variables weren't taken back from ${m} yet: ${(error as Error).message}`));
  }
}

/** `erase` in the hub database `db` whose home is `home`: `fleetd machine remove` erases a machine's projects too. */
export function eraseIn(db: HubDb, home: string, r: ProjectRef, removed?: string): void {
  erased(db, home, r, removed);
}

/** `eraseIn`; the machines where another bot holds one of its variables, each owed a delivery pass that takes it back. */
function erased(db: HubDb, home: string, r: ProjectRef, removed?: string): string[] {
  aProject(r);
  const { recordings, blobs, holding } = db.transaction((c) => rows(c, r, removed));
  // A hub with no home (an in-memory one) keeps no files: never a path relative to where it runs.
  if (home !== "") {
    for (const id of recordings) gone(join(home, "browser", id));
    const attachments = join(home, "attachments");
    for (const sha of blobs) {
      // A file another chat or order holds too stays.
      if (db.conn.query("SELECT 1 FROM attachments WHERE sha256 = ? LIMIT 1").get(sha) === null) {
        gone(join(attachments, sha));
        gone(previewsOf(attachments, sha));
      }
    }
    gone(join(home, "memory", r.machineId, projectDirName(r)));
    gone(join(home, "skills", "projects", r.machineId, projectDirName(r)));
    gone(join(home, "lead-copies", r.machineId, projectDirName(r)));
    gone(join(home, "bot-folders", r.machineId, projectDirName(r)));
  }
  db.conn.query("DELETE FROM project_erases WHERE machine_id = ? AND project_id = ?").run(r.machineId, r.projectId);
  return holding;
}

/**
 * Deletes the project's rows; the ids of its screen recordings and the files of its attachments, for their files, and
 * the machines where another bot holds one of its variables (vault/gone.ts).
 */
function rows(c: Database, r: ProjectRef, removed?: string): { recordings: string[]; blobs: Set<string>; holding: string[] } {
  const [m, p, key] = [r.machineId, r.projectId, projectKey(r)];
  const strings = (sql: string, ...args: (string | number)[]) =>
    c
      .query<{ v: string }, (string | number)[]>(sql)
      .all(...args)
      .map((row) => row.v);
  const recordings = strings("SELECT session_id AS v FROM browser_sessions WHERE machine_id = ? AND project_id = ?", m, p);
  forgetRemovedLeadWrites(c, r);
  // Its orders, as `W<n>`.
  const orders = strings("SELECT 'W' || n AS v FROM workstreams WHERE machine_id = ? AND project_id = ?", m, p);
  const threads = new Set<string>();
  for (const sql of [
    "SELECT thread_id AS v FROM threads WHERE machine_id = ? AND project_id = ?",
    "SELECT thread_id AS v FROM leads WHERE machine_id = ? AND project_id = ?",
    "SELECT thread_id AS v FROM session_prompts WHERE machine_id = ? AND project_id = ?",
    "SELECT thread_id AS v FROM memory_refreshes WHERE machine_id = ? AND project_id = ? AND thread_id IS NOT NULL",
    "SELECT thread_id AS v FROM memory_tidies WHERE host_machine = ? AND host_project = ? AND thread_id IS NOT NULL",
  ]) {
    for (const t of strings(sql, m, p)) threads.add(t);
  }
  const ordersJson = JSON.stringify(orders);
  const blobs = new Set(
    strings("SELECT sha256 AS v FROM attachments WHERE project = ? OR workstream_id IN (SELECT value FROM json_each(?))", key, ordersJson),
  );
  c.query("DELETE FROM attachments WHERE project = ? OR workstream_id IN (SELECT value FROM json_each(?))").run(key, ordersJson);
  for (const table of BY_ORDER) {
    c.query(`DELETE FROM ${table} WHERE workstream_id IN (SELECT value FROM json_each(?))`).run(ordersJson);
  }
  c.query(
    `DELETE FROM automation_runs WHERE automation_id IN
       (SELECT automation_id FROM automations WHERE machine_id = ? AND project_id = ?)`,
  ).run(m, p);
  c.query("DELETE FROM automations WHERE machine_id = ? AND project_id = ?").run(m, p);
  c.query("DELETE FROM task_questions WHERE task_id IN (SELECT 'T' || n FROM tasks WHERE machine_id = ? AND project_id = ?)").run(m, p);
  // What its agents wrote to each other: each message's recipients, then the messages.
  c.query("DELETE FROM agent_message_to WHERE message_n IN (SELECT n FROM agent_messages WHERE machine_id = ? AND project_id = ?)").run(m, p);
  c.query("DELETE FROM agent_messages WHERE machine_id = ? AND project_id = ?").run(m, p);
  // The time inspector's spans of its sessions, whose labels hold its commands, searches, URLs and paths: the spans,
  // then each label no other span uses.
  const spans = `FROM time_spans WHERE machine_id = ?1
       AND (project_id = ?2 OR thread_id IN (SELECT value FROM json_each(?3)))`;
  const threadsJson = JSON.stringify([...threads].sort());
  const labels = c
    .query<{ label_id: number }, [string, string, string]>(`SELECT DISTINCT label_id ${spans} AND label_id IS NOT NULL`)
    .all(m, p, threadsJson)
    .map((row) => row.label_id);
  c.query(`DELETE ${spans}`).run(m, p, threadsJson);
  // The hourly digests hold its spans' sums, threads and tasks: every hour is built again without them.
  resetHours(c);
  for (const label of labels) {
    c.query("DELETE FROM time_labels WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM time_spans WHERE label_id = ?1)").run(label);
  }
  for (const table of BY_THREAD) {
    for (const t of [...threads].sort()) c.query(`DELETE FROM ${table} WHERE machine_id = ? AND thread_id = ?`).run(m, t);
  }
  for (const table of BY_PROJECT) c.query(`DELETE FROM ${table} WHERE machine_id = ? AND project_id = ?`).run(m, p);
  for (const table of BY_KEY) c.query(`DELETE FROM ${table} WHERE project_key = ?`).run(key);
  c.query(
    `DELETE FROM project_asks WHERE (from_machine_id = ?1 AND from_project_id = ?2)
       OR (to_machine_id = ?1 AND to_project_id = ?2)`,
  ).run(m, p);
  c.query("DELETE FROM project_checkouts WHERE bot_machine_id = ?1 AND bot_project_id = ?2").run(m, p);
  c.query("DELETE FROM lead_orphans WHERE bot_machine_id = ?1 AND bot_project_id = ?2").run(m, p);
  // Its variables and its orders', with every other vault item of its own.
  const holding = botGone(c, r);
  // The event log: its chat's messages ride in their events, under `data.projectRef`; the rest name it at the top.
  // Its project.removed stays: open apps read the log after it to drop the project (W465).
  c.query(
    `DELETE FROM events WHERE type != 'project.removed'
       AND ((machine_id = ?1 AND json_extract(data, '$.projectId') = ?2)
         OR (json_extract(data, '$.data.projectRef.machineId') = ?1
             AND json_extract(data, '$.data.projectRef.projectId') = ?2))`,
  ).run(m, p);
  // Its reports' and files' words in the search index.
  dropGone(c);
  // Nothing else of it stays: the removal says only which bot went from which machine, and who removed it
  // (`removed`), else just that a bot on the machine went.
  c.query(
    `UPDATE events SET data = json_set(json_remove(data, '$.data'), '$.summary', ?3)
     WHERE type = 'project.removed' AND machine_id = ?1 AND json_extract(data, '$.projectId') = ?2`,
  ).run(m, p, removed ?? "A bot was removed");
  return { recordings, blobs, holding };
}

/** Removes a file or a folder; nothing there is no error, and what can't go is logged. */
function gone(path: string): void {
  try {
    lstatSync(path);
  } catch {
    return;
  }
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    console.warn(`a deleted project's file was not removed (${path}): ${(error as Error).message}`);
  }
}

// Each project's checklist (table `checklists`): the lead's to-do list for the
// human, one row per project with its items as JSON in order. The lead changes it with `checklist` (calls.ts), the app
// reads it with `checklist_get`, a person takes items off with `checklist_remove` (tools.ts), and the lead's digest
// shows what is still open.
import type { Database } from "bun:sqlite";
import type { Change, PersonRef, ProjectRef, Task, TodoItem, TodoLink } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import type { HubDb } from "../store/db.ts";
import { openRequests } from "../leads/ports.ts";
import { isClosed, readWorkstream } from "../leads/records.ts";
import { busy } from "../leads/stalled.ts";
import { events } from "../store/events.ts";
import { isoMs } from "../store/time.ts";
import { ENDED_STATES, numberOf, TaskRecords } from "../tasks/records.ts";
import { changeRecords } from "../train/index.ts";
import { ChangeRecords } from "../train/records.ts";
import { onePrUrl, parsePrUrl } from "../../shared/git_host.ts";
import { TERMINAL_STATES } from "../train/states.ts";
import { type Checklist, type ChecklistCall, closeReminder, digestOf, doneCount, edited, item, type Liveness, presentChecklist } from "./list.ts";

export { type Checklist, CHECKLIST_MAX, CHECKLIST_OPEN_MAX, type ChecklistCall, doneCount, edited, type TodoEdit } from "./list.ts";

function readOn(c: Database, r: ProjectRef): Checklist {
  const row = c
    .query<{ next_id: number; items: string; updated_ms: number }, [string, string]>(
      "SELECT next_id, items, updated_ms FROM checklists WHERE machine_id = ? AND project_id = ?",
    )
    .get(r.machineId, r.projectId);
  if (!row) return { items: [], nextId: 1 };
  return { items: JSON.parse(row.items) as TodoItem[], nextId: row.next_id, updatedMs: row.updated_ms };
}

export const read = (db: HubDb, r: ProjectRef) => readOn(db.conn, r);

function writeOn(c: Database, r: ProjectRef, next: Checklist, nowMs: number): Checklist {
  c.query(
    `INSERT INTO checklists (machine_id, project_id, next_id, items, updated_ms) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (machine_id, project_id) DO UPDATE SET
       next_id = excluded.next_id, items = excluded.items, updated_ms = excluded.updated_ms`,
  ).run(r.machineId, r.projectId, next.nextId, JSON.stringify(next.items.map(item)), nowMs);
  return { ...next, updatedMs: nowMs };
}

/** Applies the call in one transaction: the list after it, and whether it changed (when it was already so, nothing is written). */
export function apply(db: HubDb, r: ProjectRef, call: ChecklistCall, nowMs: number): { list: Checklist; changed: boolean } {
  return db.transaction((c) => {
    const list = readOn(c, r);
    const next = edited(list, call, isoMs(nowMs), livenessOn({ db }, r, nowMs, new ChangeRecords(db)));
    if (JSON.stringify(next.items.map(item)) === JSON.stringify(list.items.map(item)) && list.updatedMs !== undefined) {
      return { list, changed: false };
    }
    const doing = new Set(list.items.filter(entry => entry.state === "doing").map(entry => entry.id));
    for (const entry of next.items) {
      if (entry.state === "doing" && !doing.has(entry.id) && entry.id < list.nextId) {
        c.query("DELETE FROM lead_follow_up WHERE machine_id = ? AND project_id = ? AND obligation = ?")
          .run(r.machineId, r.projectId, `checklist:${entry.id}`);
      }
    }
    return { list: writeOn(c, r, next, nowMs), changed: true };
  });
}

/**
 * A person's removal, in one transaction: the list after it, and the items it took off in the list's order (none when
 * every id was already gone, and then nothing is written). Ids stay used, so the lead can't hand one out again.
 */
export function remove(db: HubDb, r: ProjectRef, ids: number[], nowMs: number): { list: Checklist; removed: TodoItem[] } {
  return db.transaction((c) => {
    const list = readOn(c, r);
    const removed = list.items.filter((i) => ids.includes(i.id));
    if (removed.length === 0) return { list, removed };
    const kept = list.items.filter((i) => !ids.includes(i.id));
    return { list: writeOn(c, r, { ...list, items: kept }, nowMs), removed };
  });
}

/**
 * A person stopped task `taskId`: what was under Doing for it goes back to To do at once, in one transaction. Its items
 * are those that link the task, and those that link its order when nothing else of the order still runs. The items it
 * moved, in the list's order (none: nothing written).
 */
export function taskStopped(hub: Hub, r: ProjectRef, taskId: string, workstreamId: string | undefined, nowMs: number): TodoItem[] {
  const others = TaskRecords.live(hub.db.conn, r, 500).some((t) => t.taskId !== taskId && t.workstreamId === workstreamId);
  const ours = (i: TodoItem) => i.state === "doing" && (i.link?.taskId === taskId || (!others && workstreamId !== undefined && i.link?.workstreamId === workstreamId && i.link.taskId === undefined));
  const moved = read(hub.db, r).items.filter(ours);
  if (moved.length === 0) return [];
  const { list, changed: wrote } = apply(hub.db, r, { items: moved.map((i) => ({ id: i.id, state: "todo" as const })) }, nowMs);
  if (wrote) changed(hub, r, list, "human", undefined, nowMs);
  return moved;
}

/** `checklist.changed`, which tells the app to read the list again; `person` made the change (undefined: the lead). */
export function changed(hub: Hub, r: ProjectRef, list: Checklist, by: string, person: PersonRef | undefined, now: number): void {
  const [done, total] = [doneCount(list), list.items.length];
  events(hub).append({
    at: isoMs(now),
    type: "checklist.changed",
    machineId: r.machineId,
    projectId: r.projectId,
    summary: `checklist: ${done} of ${total} done`,
    data: { projectRef: r, done, total, by, ...(person === undefined ? {} : { person }) },
  });
}

type Outcome = { workstreamId: string; at: string };

export function liveness(hub: Hub, r: ProjectRef, nowMs = hub.clock.now()): Liveness & { outcome(link: TodoLink): Outcome | undefined } {
  return livenessOn(hub, r, nowMs, changeRecords(hub));
}

function livenessOn(hub: Pick<Hub, "db">, r: ProjectRef, nowMs: number, trains: ChangeRecords): Liveness & { outcome(link: TodoLink): Outcome | undefined } {
  const db = hub.db.conn;
  const now = isoMs(nowMs);
  const ours = (ref: ProjectRef) => ref.machineId === r.machineId && ref.projectId === r.projectId;
  const tasks = new Map<string, Task | undefined>();
  const changes = new Map<string, Change | undefined>();
  const orders = new Map<string, "closed" | "busy" | "idle" | undefined>();
  const task = (id?: string) => {
    if (!id) return;
    if (!tasks.has(id)) {
      const record = TaskRecords.get(db, id)?.task;
      tasks.set(id, record?.taskId === id && ours(record.projectRef) ? record : undefined);
    }
    return tasks.get(id);
  };
  const change = (url?: string) => {
    if (!url) return;
    if (!changes.has(url)) {
      const pr = parsePrUrl(url);
      const record = pr && trains.latestFor(pr.repo, pr.number);
      changes.set(url, record && ours(record.projectRef) ? record : undefined);
    }
    return changes.get(url);
  };
  const order = (id: string) => {
    if (!orders.has(id)) {
      const record = readWorkstream(db, id);
      if (record?.workstreamId !== id || !ours(record.projectRef)) orders.set(id, undefined);
      else if (isClosed(record.state)) orders.set(id, "closed");
      else orders.set(id, busy(hub.db, r, id, now) ? "busy" : "idle");
    }
    return orders.get(id);
  };
  const active = (record?: Task) => !!record && !ENDED_STATES.includes(record.state);
  const onTrain = (record?: Change) => !!record && !TERMINAL_STATES.includes(record.state);
  let decisions: Set<string | undefined> | undefined;
  const deciding = (id?: string) => {
    if (!id) return false;
    decisions ??= new Set(openRequests(hub, r, Number.MAX_SAFE_INTEGER).map((request) => request.workstreamId));
    return decisions.has(id);
  };
  let questions: Set<string> | undefined;
  const hasQuestion = (id?: string) => {
    if (!id) return false;
    questions ??= new Set(hub.db.all<{ task_id: string; workstream_id: string }>(
      `SELECT q.task_id, t.workstream_id FROM task_questions q
         JOIN tasks t ON t.n = CAST(substr(q.task_id, 2) AS INTEGER)
         JOIN workstreams w ON w.n = CAST(substr(t.workstream_id, 2) AS INTEGER)
       WHERE t.machine_id = ? AND t.project_id = ? AND t.state = 'done' AND w.state = 'open'`,
      [r.machineId, r.projectId],
    ).flatMap((row) => [row.task_id, row.workstream_id]));
    return questions.has(id);
  };
  let prWaits: Set<string> | undefined;
  const waitingForPr = (url?: string) => {
    if (!url) return false;
    prWaits ??= new Set(hub.db.all<{ url: string }>(
      `SELECT c.url FROM ci_waits c
         JOIN tasks t ON t.n = CAST(substr(c.task_id, 2) AS INTEGER)
         JOIN workstreams w ON w.n = CAST(substr(t.workstream_id, 2) AS INTEGER)
       WHERE t.machine_id = ? AND t.project_id = ? AND t.state NOT IN ('cancelled', 'failed') AND w.state = 'open'`,
      [r.machineId, r.projectId],
    ).map((row) => row.url.toLowerCase()));
    return prWaits.has(onePrUrl(url).toLowerCase());
  };
  const waiting = (record?: Task) => {
    if (!record) return false;
    if (active(record) || deciding(record.workstreamId) || onTrain(change(record.result?.prUrl ?? record.pr))) return true;
    return record.state === "done" && Boolean(
      db.query("SELECT 1 FROM ci_waits WHERE task_id = ? LIMIT 1").get(record.taskId) ||
      hasQuestion(record.taskId) ||
      TaskRecords.monitorWait(db, numberOf(record.taskId), now),
    );
  };
  return {
    order: (id) => order(id) === "busy",
    orderRecord: id => order(id) === "closed" && !busy(hub.db, r, id, now) ? readWorkstream(db, id) : undefined,
    task: (id) => active(task(id)),
    pr: (url) => onTrain(change(url)),
    closed: (id) => order(id) === "closed",
    ended: (link) => {
      const agent = task(link.taskId);
      const pr = change(link.pr);
      return (!!agent && ENDED_STATES.includes(agent.state)) || (!!pr && TERMINAL_STATES.includes(pr.state));
    },
    waiting: (link) => {
      const pr = change(link.pr);
      return deciding(link.workstreamId) || deciding(pr?.workstreamId) || hasQuestion(link.workstreamId) ||
        waitingForPr(link.pr) || waiting(task(link.taskId)) || waiting(task(pr?.taskId));
    },
    belongs: (link, id) => task(link.taskId)?.workstreamId === id || change(link.pr)?.workstreamId === id,
    outcome: link => {
      const agent = task(link.taskId);
      const pr = change(link.pr);
      const id = link.workstreamId ?? agent?.workstreamId ?? pr?.workstreamId;
      if (!id || !order(id) || order(id) === "busy") return;
      if (link.taskId && (agent?.workstreamId !== id || !["done", "failed"].includes(agent.state))) return;
      if (link.pr && (pr?.workstreamId !== id || pr.state !== "merged")) return;
      const parent = readWorkstream(db, id);
      if (!parent || parent.state === "stopped" || parent.recovery?.blocker || parent.brief?.incident || hasQuestion(id)) return;
      const at = link.workstreamId ? (parent.state === "done" ? parent.updatedAt : undefined) : pr?.updatedAt ?? agent?.endedAt;
      return at ? { workstreamId: id, at } : undefined;
    },
  };
}

export function onClose(hub: Hub, r: ProjectRef, workstreamId: string, by: string): string | undefined {
  try {
    const live = liveness(hub, r);
    const list = read(hub.db, r);
    const visible = presentChecklist(list, live);
    if (visible.items.some((entry, index) => entry.link?.workstreamId === workstreamId && entry.state !== list.items[index]?.state)) {
      changed(hub, r, visible, by, undefined, hub.clock.now());
    }
    return closeReminder(visible, workstreamId, live);
  } catch (error) {
    console.warn("checklist read after close:", error);
    return undefined;
  }
}

/** The digest's Checklist section at `nowMs`: how far along it is, stale items first, then the rest not done. Undefined while empty. */
export function digestLines(hub: Hub, r: ProjectRef, nowMs: number): string[] | undefined {
  try {
    const live = liveness(hub, r, nowMs);
    return digestOf(presentChecklist(read(hub.db, r), live), nowMs, live);
  } catch (error) {
    console.warn("checklist read for the digest:", error);
    return undefined;
  }
}

/** A project's list, for other areas (the project bridge). */
export const checklistRead = (hub: Hub, r: ProjectRef, list = read(hub.db, r)) => presentChecklist(list, liveness(hub, r));

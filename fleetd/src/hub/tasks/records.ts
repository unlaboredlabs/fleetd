// Task rows: the Task as JSON in `data`, plus the columns queries filter on.
import type { Database, SQLQueryBindings } from "bun:sqlite";
import type { ModelChip, ProjectRef, Task, TaskCounts, TaskId, TaskState, ThreadRef, WorkstreamId } from "../../shared/contracts.ts";
import type { WorktreeBase } from "../../shared/sessions.ts";
import * as repos from "../repos/store.ts";
import type { MonitorWait } from "./render.ts";

type PendingTurn = { text: string; monitorRunId?: string; launched?: true };

export type StoredTask = {
  task: Task;
  /** A `task message` that waits for a slot before it goes out. */
  pendingMessage?: string;
  launched?: true;
  monitorRunId?: string;
  following?: PendingTurn[];
};

export function pendingTurns(stored: StoredTask): PendingTurn[] {
  if (stored.pendingMessage === undefined) return [];
  return [{ text: stored.pendingMessage, monitorRunId: stored.monitorRunId, launched: stored.launched }, ...(stored.following ?? [])];
}

export function withTurns(task: Task, [first, ...following]: PendingTurn[]): StoredTask {
  if (!first) return { task };
  return { task, pendingMessage: first.text, monitorRunId: first.monitorRunId, launched: first.launched, following };
}

export function appendTurn(stored: StoredTask, text: string, monitorRunId?: string): StoredTask {
  const turns = pendingTurns(stored);
  const last = turns.at(-1);
  if (last && !last.launched && !last.monitorRunId && !monitorRunId) last.text += `\n\n${text}`;
  else turns.push({ text, monitorRunId });
  return withTurns(stored.task, turns);
}

export type TaskFilter = { projectRef?: ProjectRef; state?: TaskState; workstreamId?: WorkstreamId; endedSince?: string; limit: number };

export const ENDED_STATES: readonly TaskState[] = ["done", "failed", "cancelled"];

/** `T12` → 12; 0 for anything else, as the Rust hub reads it. */
export function numberOf(taskId: TaskId): number {
  const n = Number.parseInt(taskId.slice(1), 10);
  return Number.isNaN(n) ? 0 : n;
}

/**
 * `list`'s query, naming only the filters that are set so SQLite can use an index for them: the `?1 IS NULL OR
 * col = ?1` form scanned the whole table on every board tick.
 */
export function listSql(filter: TaskFilter): [string, SQLQueryBindings[]] {
  const index = filter.workstreamId !== undefined ? " INDEXED BY tasks_by_workstream" : "";
  let sql = `SELECT data FROM tasks${index} WHERE 1`;
  const args: SQLQueryBindings[] = [];
  if (filter.projectRef) {
    sql += " AND machine_id = ? AND project_id = ?";
    args.push(filter.projectRef.machineId, filter.projectRef.projectId);
  }
  if (filter.state !== undefined) {
    sql += " AND state = ?";
    args.push(filter.state);
  }
  if (filter.workstreamId !== undefined) {
    sql += " AND workstream_id = ?";
    args.push(filter.workstreamId);
  }
  if (filter.endedSince !== undefined) {
    sql += " AND ended_at >= ?";
    args.push(filter.endedSince);
    sql += " ORDER BY ended_at DESC, n DESC LIMIT ?";
  } else {
    sql += " ORDER BY n DESC LIMIT ?";
  }
  args.push(filter.limit);
  return [sql, args];
}

/**
 * A row with no `repoId` (every row an older hub stored, and a plain directory's) reads as the project's own repo, or
 * none for a plain directory (W79).
 */
function decode(db: Database, data: string): Task {
  const task = JSON.parse(data) as Task;
  if (task.repoId === undefined) {
    const own = repos.ownId(db, task.projectRef);
    if (own) task.repoId = own;
  }
  return task;
}

/** Decodes a batch of task rows, resolving missing `repoId` with at most one repos query instead of one per row. */
function decodeMany(db: Database, rows: readonly { data: string }[], singleProject?: ProjectRef): Task[] {
  const tasks = rows.map((r) => JSON.parse(r.data) as Task);
  const missing = tasks.filter((t) => t.repoId === undefined);
  if (missing.length === 0) return tasks;
  if (singleProject) {
    const own = repos.ownId(db, singleProject);
    if (own) for (const t of missing) t.repoId = own;
    return tasks;
  }
  const byProject = repos.ownIds(db);
  for (const t of missing) {
    const own = byProject.get(`${t.projectRef.machineId}\u0000${t.projectRef.projectId}`);
    if (own) t.repoId = own;
  }
  return tasks;
}

type Row = { data: string; pending_message: string | null };

function storedOf(db: Database, row: Row, task = decode(db, row.data)): StoredTask {
  const pending = row.pending_message;
  if (pending === null) return { task };
  if (pending.startsWith("\x1e")) {
    try {
      const turns = JSON.parse(pending.slice(1));
      if (Array.isArray(turns) && typeof turns[0]?.text === "string") return withTurns(task, turns);
    } catch {}
  }
  return { task, pendingMessage: pending };
}

function write(db: Database, stored: StoredTask): void {
  const t = stored.task;
  const { pendingMessage, monitorRunId, following } = stored;
  const pending = stored.launched || monitorRunId || following?.length || pendingMessage?.startsWith("\x1e") ? `\x1e${JSON.stringify(pendingTurns(stored))}` : pendingMessage;
  if (t.state === "cancelled") db.query("DELETE FROM task_questions WHERE task_id = ?").run(t.taskId);
  for (const r of [...(t.previousThreads ?? []), ...(t.threadRef ? [t.threadRef] : [])]) {
    db.query("INSERT OR IGNORE INTO task_threads (machine_id, thread_id, n) VALUES (?, ?, ?)").run(r.machineId, r.threadId, numberOf(t.taskId));
  }
  // A task that runs again may have its worktree back: the sweep looks at it afresh once it ends again.
  db.query(
    `UPDATE tasks SET state = ?1, thread_id = ?2, ended_at = ?3, pending_message = ?4, data = ?5,
               worktree = CASE WHEN ?1 IN ('done', 'failed', 'cancelled') OR (?1 = 'queued' AND worktree = 'removed') THEN worktree END,
               worktree_tries = CASE WHEN ?1 IN ('done', 'failed', 'cancelled') THEN worktree_tries ELSE 0 END
             WHERE n = ?6`,
  ).run(t.state, t.threadRef?.threadId ?? null, t.endedAt ?? null, pending ?? null, JSON.stringify(t), numberOf(t.taskId));
}

/** A thread's `watching`, as JSON: the strings in it; none for anything else. */
function watchingOf(json: string | null): string[] {
  try {
    const parsed: unknown = json === null ? [] : JSON.parse(json);
    if (Array.isArray(parsed)) return parsed.filter((w): w is string => typeof w === "string");
  } catch {}
  return [];
}

/** Over the hub's one SQLite connection. */
export const TaskRecords = {
  modelChip(db: Database, taskId: TaskId): ModelChip | undefined {
    const row = db.query<{ model_chip: string | null }, [number]>("SELECT model_chip FROM tasks WHERE n = ?").get(numberOf(taskId));
    return row?.model_chip ? JSON.parse(row.model_chip) : undefined;
  },

  get(db: Database, taskId: TaskId): StoredTask | undefined {
    const row = db.query<Row, [number]>("SELECT data, pending_message FROM tasks WHERE n = ?").get(numberOf(taskId));
    return row ? storedOf(db, row) : undefined;
  },

  /** Several tasks' titles and bots at once, by id; one that isn't there is left out. */
  names(db: Database, taskIds: readonly TaskId[]): Map<TaskId, { title: string; projectRef: ProjectRef }> {
    const rows = db
      .query<{ n: number; title: string; machine_id: string; project_id: string }, [string]>(
        "SELECT n, json_extract(data, '$.title') AS title, machine_id, project_id FROM tasks WHERE n IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(taskIds.map(numberOf)));
    return new Map(rows.map((r) => [`T${r.n}`, { title: r.title, projectRef: { machineId: r.machine_id, projectId: r.project_id } }]));
  },

  put(db: Database, stored: StoredTask): void {
    write(db, stored);
  },

  /**
   * An ended task, with its PR lookup marked pending (D67) or not, and its whole result when its tail cuts it
   * (undefined clears an earlier run's), in one write.
   */
  putEnded(db: Database, stored: StoredTask, prLookup: boolean, fullResult?: string): void {
    db.transaction(() => {
      write(db, stored);
      TaskRecords.setPrLookup(db, stored.task.taskId, prLookup);
      db.query("UPDATE tasks SET full_result = ? WHERE n = ?").run(fullResult ?? null, numberOf(stored.task.taskId));
    })();
  },

  /** An ended task's result made again, with its whole result, its PR lookup left as it is. */
  putResult(db: Database, stored: StoredTask, fullResult: string | undefined): void {
    db.transaction(() => {
      write(db, stored);
      db.query("UPDATE tasks SET full_result = ? WHERE n = ?").run(fullResult ?? null, numberOf(stored.task.taskId));
    })();
  },

  /** The task's whole final result, kept when its tail cuts it. */
  fullResult(db: Database, taskId: TaskId): string | undefined {
    return db.query<{ full_result: string | null }, [number]>("SELECT full_result FROM tasks WHERE n = ?").get(numberOf(taskId))?.full_result ?? undefined;
  },

  recentSpawn(db: Database, project: ProjectRef, order: WorkstreamId, key: string, since: string): Task | undefined {
    const row = db.query<{ data: string }, [string, string, string, string]>(
      `SELECT data FROM tasks WHERE workstream_id = ? AND machine_id = ? AND project_id = ? AND spawn_key = ?
       ORDER BY n DESC LIMIT 1`,
    ).get(order, project.machineId, project.projectId, key);
    const task = row && decode(db, row.data);
    return task && task.createdAt >= since ? task : undefined;
  },

  /** Numbers the task (`T<n>`) and stores it. `task.taskId` is ignored. */
  create(db: Database, task: Task, spawnKey?: string): Task {
    return db.transaction(() => {
      const row = db
        .query<{ n: number }, [string, string, string, string, string | null]>(
          "INSERT INTO tasks (machine_id, project_id, workstream_id, state, spawn_key, data) VALUES (?, ?, ?, ?, ?, '') RETURNING n",
        )
        .get(task.projectRef.machineId, task.projectRef.projectId, task.workstreamId, task.state, spawnKey ?? null);
      const numbered = { ...task, taskId: `T${row?.n}` };
      write(db, { task: numbered });
      return numbered;
    })();
  },

  /** Marks the task's PR lookup pending (D67), or settled. */
  setPrLookup(db: Database, taskId: TaskId, pending: boolean): void {
    db.query("UPDATE tasks SET pr_lookup = ? WHERE n = ?").run(pending ? 1 : 0, numberOf(taskId));
  },

  prLookupPending(db: Database, taskId: TaskId): boolean {
    return Boolean(db.query<{ pr_lookup: number }, [number]>("SELECT pr_lookup FROM tasks WHERE n = ?").get(numberOf(taskId))?.pr_lookup);
  },

  /** The tasks whose PR lookup is pending, oldest first. */
  prLookups(db: Database): Task[] {
    return decodeMany(db, db.query<{ data: string }, []>("SELECT data FROM tasks WHERE pr_lookup = 1 ORDER BY n").all());
  },

  /** The task that runs in the thread, or ran in it before a fresh restart (`previousThreads`). */
  byThread(db: Database, r: ThreadRef): StoredTask | undefined {
    const current = db
      .query<Row, [string, string]>("SELECT data, pending_message FROM tasks WHERE machine_id = ? AND thread_id = ? ORDER BY n DESC LIMIT 1")
      .get(r.machineId, r.threadId);
    if (current) return storedOf(db, current);
    const earlier = db
      .query<Row, [string, string]>(
        `SELECT t.data, t.pending_message FROM task_threads p JOIN tasks t ON t.n = p.n
             WHERE p.machine_id = ? AND p.thread_id = ?`,
      )
      .get(r.machineId, r.threadId);
    return earlier ? storedOf(db, earlier) : undefined;
  },

  /** The task whose session is `threadId` on any machine, now or before a fresh restart. */
  byThreadId(db: Database, threadId: string): StoredTask | undefined {
    const current = db
      .query<Row, [string]>("SELECT data, pending_message FROM tasks WHERE thread_id = ? ORDER BY n DESC LIMIT 1")
      .get(threadId);
    if (current) return storedOf(db, current);
    const earlier = db
      .query<Row, [string]>(
        `SELECT t.data, t.pending_message FROM task_threads p JOIN tasks t ON t.n = p.n
             WHERE p.thread_id = ? ORDER BY t.n DESC LIMIT 1`,
      )
      .get(threadId);
    return earlier ? storedOf(db, earlier) : undefined;
  },

  /**
   * Tasks that have an earlier thread on `machineId` different from their current `threadRef`.
   * Scans only `task_threads` rows for `machineId` instead of loading every historical task.
   */
  staleThreadTasksOn(db: Database, machineId: string): Task[] {
    const rows = db
      .query<{ data: string }, [string]>(
        `SELECT DISTINCT t.data
         FROM task_threads p
         JOIN tasks t ON t.n = p.n
         WHERE p.machine_id = ?1
           AND instr(t.data, '"previousThreads"') > 0
           AND (t.thread_id IS NULL
                OR t.thread_id != p.thread_id
                OR json_extract(t.data, '$.threadRef.machineId') != ?1)`,
      )
      .all(machineId);
    return decodeMany(db, rows);
  },

  /** Where the project's newest launched worktree started. */
  latestBase(db: Database, r: ProjectRef): WorktreeBase | undefined {
    const row = db
      .query<{ data: string }, [string, string]>(
        `SELECT data FROM tasks WHERE machine_id = ? AND project_id = ? AND json_valid(data) AND json_extract(data, '$.base') IS NOT NULL
             ORDER BY n DESC LIMIT 1`,
      )
      .get(r.machineId, r.projectId);
    return row ? (decode(db, row.data).base as WorktreeBase | undefined) : undefined;
  },

  /** `latestBase` for each of the machine's projects that launched a worktree. */
  latestBases(db: Database, machineId: string): [ProjectRef, WorktreeBase][] {
    return db
      .query<{ data: string }, [string]>(
        `SELECT data FROM tasks WHERE n IN (SELECT MAX(n) FROM tasks
               WHERE machine_id = ? AND json_valid(data) AND json_extract(data, '$.base') IS NOT NULL GROUP BY project_id)
             ORDER BY n`,
      )
      .all(machineId)
      .flatMap((row) => {
        const t = decode(db, row.data);
        return t.base ? [[t.projectRef, t.base as WorktreeBase] as [ProjectRef, WorktreeBase]] : [];
      });
  },

  /** Oldest first, every project. */
  queued(db: Database): StoredTask[] {
    const rows = db.query<Row, []>("SELECT data, pending_message FROM tasks WHERE state = 'queued' ORDER BY n").all();
    const tasks = decodeMany(db, rows);
    return rows.map((row, index) => storedOf(db, row, tasks[index]));
  },

  /**
   * Ended tasks with a thread that ended before `before` whose worktree the sweep hasn't seen removed or given up
   * on, oldest first; with whether the person was already told it is kept.
   */
  unswept(db: Database, before: string): [Task, boolean][] {
    const rows = db
      .query<{ data: string; worktree: string | null }, [string]>(
        `SELECT data, worktree FROM tasks WHERE state IN ('done', 'failed', 'cancelled') AND thread_id IS NOT NULL
               AND ended_at < ?1 AND (worktree IS NULL OR worktree = 'flagged') ORDER BY n`,
      )
      .all(before);
    const tasks = decodeMany(db, rows);
    return rows.map((row, i) => [tasks[i]!, row.worktree !== null]);
  },

  /**
   * Tasks that ended after `since` and can give up their Mac folders. A wait or an answer still to come can
   * continue a task. Match the current thread, which can run on a different machine from the bot.
   */
  endedSince(db: Database, since: string, now: string, only?: TaskId, ciElsewhere?: string): TaskId[] {
    return db
      .query<{ n: number }, SQLQueryBindings[]>(
        `SELECT n FROM tasks t WHERE state IN ('done', 'failed', 'cancelled') AND ended_at > ?1
           ${only === undefined ? "" : "AND n = ?3"}
           AND 'T' || n NOT IN (SELECT task_id FROM task_questions)
           AND 'T' || n NOT IN (SELECT coalesce(json_extract(data, '$.helperOf'), '') FROM tasks WHERE state IN ('queued', 'running', 'idle'))
           AND ${ciElsewhere === undefined ? "NOT" : ""} (state = 'done' AND 'T' || n IN (SELECT task_id FROM ci_waits))
           AND (state = 'cancelled' OR NOT EXISTS (SELECT 1 FROM threads th
             WHERE th.machine_id = json_extract(t.data, '$.threadRef.machineId') AND th.thread_id = t.thread_id
               AND json_extract(th.data, '$.watchingUntil') > ?2))
           ${ciElsewhere === undefined ? "" : "AND json_extract(t.data, '$.threadRef.machineId') <> ?"}
         ORDER BY n`,
      )
      .all(since, now, ...(only === undefined ? [] : [numberOf(only)]), ...(ciElsewhere === undefined ? [] : [ciElsewhere]))
      .map((r) => `T${r.n}` as TaskId);
  },

  worktreeRemoved(db: Database, taskId: TaskId): boolean {
    return Boolean(db.query("SELECT 1 FROM tasks WHERE n = ? AND worktree = 'removed'").get(numberOf(taskId)));
  },

  /** What the sweep found of an ended task's worktree: `removed`, `flagged` or `given_up`. */
  setWorktree(db: Database, taskId: TaskId, seen: string): void {
    db.query("UPDATE tasks SET worktree = ?1 WHERE n = ?2 AND (state IN ('done', 'failed', 'cancelled') OR (state = 'queued' AND ?1 = 'removed'))").run(seen, numberOf(taskId));
  },

  /** Counts a failed try at removing an ended task's worktree; returns the tries so far. */
  worktreeFailed(db: Database, taskId: TaskId): number {
    return (
      db
        .query<{ worktree_tries: number }, [number]>("UPDATE tasks SET worktree_tries = worktree_tries + 1 WHERE n = ? RETURNING worktree_tries")
        .get(numberOf(taskId))?.worktree_tries ?? 0
    );
  },

  /** The running tasks on a machine, oldest first. */
  runningOn(db: Database, machineId: string): Task[] {
    return decodeMany(
      db,
      db.query<{ data: string }, [string]>("SELECT data FROM tasks WHERE machine_id = ?1 AND state = 'running' ORDER BY n").all(machineId),
    );
  },

  /** Newest first. */
  list(db: Database, filter: TaskFilter): Task[] {
    const [sql, args] = listSql(filter);
    return decodeMany(db, db.query<{ data: string }, SQLQueryBindings[]>(sql).all(...args), filter.projectRef);
  },

  /** Tasks for several workstreams in one query, grouped by workstream id, newest first, at most `limitPerOrder` each. */
  byWorkstreams(db: Database, ids: readonly WorkstreamId[], limitPerOrder: number): Map<WorkstreamId, Task[]> {
    const out = new Map<WorkstreamId, Task[]>();
    if (ids.length === 0) return out;
    const placeholders = ids.map(() => "?").join(", ");
    const rows = db
      .query<{ workstream_id: string; data: string }, string[]>(
        `SELECT workstream_id, data FROM tasks WHERE workstream_id IN (${placeholders}) ORDER BY n DESC`,
      )
      .all(...ids);
    const kept: { workstream_id: string; data: string }[] = [];
    const counts = new Map<string, number>();
    for (const row of rows) {
      const c = counts.get(row.workstream_id) ?? 0;
      if (c >= limitPerOrder) continue;
      counts.set(row.workstream_id, c + 1);
      kept.push(row);
    }
    const tasks = decodeMany(db, kept);
    for (let i = 0; i < kept.length; i++) {
      const wid = kept[i]!.workstream_id as WorkstreamId;
      let list = out.get(wid);
      if (!list) out.set(wid, (list = []));
      list.push(tasks[i]!);
    }
    return out;
  },

  /** Specific tasks by id, in one query. */
  byIds(db: Database, taskIds: readonly TaskId[]): Task[] {
    const ns = [...new Set(taskIds.map(numberOf).filter((n) => n > 0))];
    if (ns.length === 0) return [];
    const placeholders = ns.map(() => "?").join(", ");
    return decodeMany(db, db.query<{ data: string }, number[]>(`SELECT data FROM tasks WHERE n IN (${placeholders})`).all(...ns));
  },

  /** The digest's tasks: every queued, running or idle one, and those that ended after `since`. Newest first. */
  forDigest(db: Database, r: ProjectRef, since: string | undefined, limit: number, now: string): Task[] {
    return decodeMany(
      db,
      db
        .query<{ data: string }, [string, string, string | null, number, string]>(
          `SELECT data FROM tasks
             WHERE machine_id = ?1 AND project_id = ?2
               AND (state IN ('queued', 'running', 'idle') OR (?3 IS NULL OR ended_at > ?3)
                    OR (state = 'done' AND 'T' || n IN (SELECT task_id FROM ci_waits))
                    OR (state = 'done' AND EXISTS (SELECT 1 FROM threads th
                          WHERE th.machine_id = json_extract(tasks.data, '$.threadRef.machineId') AND th.thread_id = tasks.thread_id
                            AND json_extract(th.data, '$.watchingUntil') > ?5)))
             ORDER BY n DESC LIMIT ?4`,
        )
        .all(r.machineId, r.projectId, since ?? null, limit, now),
      r,
    );
  },

  /** Every done task that still waits: on a wait_ci, or on a Monitor of its own (its thread's `watchingUntil` is ahead of `now`). */
  waitingDone(db: Database, now: string): Task[] {
    const ciNums: number[] = [];
    for (const row of db.query<{ task_id: string }, []>("SELECT task_id FROM ci_waits").all()) {
      if (/^T\d+$/.test(row.task_id)) ciNums.push(Number(row.task_id.slice(1)));
    }
    const watching = db
      .query<{ machine_id: string; thread_id: string }, [string]>(
        `SELECT machine_id, thread_id FROM threads
         WHERE json_valid(data) AND json_extract(data, '$.watchingUntil') IS NOT NULL
           AND json_extract(data, '$.watchingUntil') > ?1`,
      )
      .all(now);
    if (ciNums.length === 0 && watching.length === 0) return [];
    const seen = new Map<number, { data: string }>();
    if (ciNums.length > 0) {
      for (const row of db
        .query<{ n: number; data: string }, [string]>(
          "SELECT n, data FROM tasks WHERE n IN (SELECT value FROM json_each(?)) AND state = 'done'",
        )
        .all(JSON.stringify(ciNums))) {
        seen.set(row.n, { data: row.data });
      }
    }
    if (watching.length > 0) {
      const watchKeys = new Set(watching.map((w) => `${w.machine_id}\u0000${w.thread_id}`));
      const threadIds = [...new Set(watching.map((w) => w.thread_id))];
      for (const row of db
        .query<{ n: number; m: string | null; thread_id: string | null; data: string }, [string]>(
          `SELECT n, json_extract(data, '$.threadRef.machineId') AS m, thread_id, data FROM tasks
           WHERE thread_id IN (SELECT value FROM json_each(?)) AND state = 'done'`,
        )
        .all(JSON.stringify(threadIds))) {
        if (row.m !== null && row.thread_id !== null && watchKeys.has(`${row.m}\u0000${row.thread_id}`)) {
          seen.set(row.n, { data: row.data });
        }
      }
    }
    return decodeMany(db, [...seen.values()]);
  },

  /** Every done task of an open order whose `ask_lead` question no message has answered yet: the answer continues it.
   * One of a closed order never runs again, whatever it asked. */
  askingDone(db: Database): Task[] {
    const nums: number[] = [];
    for (const row of db.query<{ task_id: string }, []>("SELECT DISTINCT task_id FROM pending_task_questions").all()) {
      if (/^T\d+$/.test(row.task_id)) nums.push(Number(row.task_id.slice(1)));
    }
    if (nums.length === 0) return [];
    return decodeMany(
      db,
      db
        .query<{ data: string }, [string]>(
          `SELECT t.data FROM tasks t JOIN workstreams w ON w.n = CAST(substr(t.workstream_id, 2) AS INTEGER)
           WHERE t.n IN (SELECT value FROM json_each(?)) AND t.state = 'done' AND w.state = 'open'`,
        )
        .all(JSON.stringify(nums)),
    );
  },

  /** `monitorWaits` of one task, by its number: what it watches and until when, or undefined. */
  monitorWait(db: Database, n: number, now: string): MonitorWait | undefined {
    const row = db
      .query<{ until: string; watching: string | null }, [number, string]>(
        `SELECT json_extract(th.data, '$.watchingUntil') AS until, json_extract(th.data, '$.watching') AS watching
           FROM tasks t JOIN threads th ON th.machine_id = json_extract(t.data, '$.threadRef.machineId') AND th.thread_id = t.thread_id
           WHERE t.n = ? AND t.state = 'done' AND json_extract(th.data, '$.watchingUntil') > ?`,
      )
      .get(n, now);
    return row === null ? undefined : { watching: watchingOf(row.watching), until: row.until };
  },

  /** The project's done tasks a Monitor of their own may still wake (their thread's `watchingUntil` is ahead of
   * `now`), by task id: what it watches and until when. */
  monitorWaits(db: Database, r: ProjectRef, now: string): Map<string, MonitorWait> {
    const rows = db
      .query<{ task_id: string; until: string; watching: string | null }, [string, string, string]>(
        `SELECT 'T' || t.n AS task_id, json_extract(th.data, '$.watchingUntil') AS until, json_extract(th.data, '$.watching') AS watching
           FROM tasks t JOIN threads th ON th.machine_id = json_extract(t.data, '$.threadRef.machineId') AND th.thread_id = t.thread_id
           WHERE t.machine_id = ? AND t.project_id = ? AND t.state = 'done' AND json_extract(th.data, '$.watchingUntil') > ?`,
      )
      .all(r.machineId, r.projectId, now);
    const out = new Map<string, MonitorWait>();
    for (const row of rows) out.set(row.task_id, { watching: watchingOf(row.watching), until: row.until });
    return out;
  },

  /** The project's queued, running and idle tasks. Newest first. */
  live(db: Database, r: ProjectRef, limit: number): Task[] {
    return decodeMany(
      db,
      db
        .query<{ data: string }, [string, string, number]>(
          `SELECT data FROM tasks
             WHERE machine_id = ?1 AND project_id = ?2 AND state IN ('queued', 'running', 'idle')
             ORDER BY n DESC LIMIT ?3`,
        )
        .all(r.machineId, r.projectId, limit),
      r,
    );
  },

  /** Queued, running and idle tasks for several projects in one query, grouped by `${machineId}\0${projectId}`, newest first. */
  liveMany(db: Database, projects: readonly ProjectRef[], limitPerProject: number): Map<string, Task[]> {
    const out = new Map<string, Task[]>();
    if (projects.length === 0) return out;
    const pairs = projects.map((p) => [p.machineId, p.projectId]);
    const rows = db
      .query<{ machine_id: string; project_id: string; data: string }, [string]>(
        `SELECT machine_id, project_id, data FROM tasks
           WHERE (machine_id, project_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?1))
             AND state IN ('queued', 'running', 'idle')
           ORDER BY n DESC`,
      )
      .all(JSON.stringify(pairs));
    const kept: { key: string; data: string }[] = [];
    const counts = new Map<string, number>();
    for (const row of rows) {
      const k = `${row.machine_id}\u0000${row.project_id}`;
      const c = counts.get(k) ?? 0;
      if (c >= limitPerProject) continue;
      counts.set(k, c + 1);
      kept.push({ key: k, data: row.data });
    }
    const decoded = decodeMany(db, kept);
    for (let i = 0; i < kept.length; i++) {
      const k = kept[i]!.key;
      let list = out.get(k);
      if (!list) out.set(k, (list = []));
      list.push(decoded[i]!);
    }
    return out;
  },

  /** The project's tasks by state. */
  counts(db: Database, r: ProjectRef): TaskCounts {
    const counts: TaskCounts = { queued: 0, running: 0, idle: 0, done: 0, failed: 0, cancelled: 0 };
    for (const row of db
      .query<{ state: string; n: number }, [string, string]>(
        "SELECT state, COUNT(*) AS n FROM tasks WHERE machine_id = ? AND project_id = ? GROUP BY state",
      )
      .all(r.machineId, r.projectId)) {
      (counts as Record<string, number>)[row.state] = row.n;
    }
    return counts;
  },

  /** Every thread a task of the project ran in, earlier ones included, so thread lists can leave them out. */
  threadIds(db: Database, r: ProjectRef): Set<string> {
    return new Set(
      db
        .query<{ thread_id: string }, [string, string]>(
          `SELECT thread_id FROM tasks WHERE machine_id = ?1 AND project_id = ?2 AND thread_id IS NOT NULL
             UNION SELECT p.thread_id FROM tasks t JOIN task_threads p ON p.n = t.n
               WHERE t.machine_id = ?1 AND t.project_id = ?2`,
        )
        .all(r.machineId, r.projectId)
        .map((row) => row.thread_id),
    );
  },
};

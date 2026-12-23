// The hub-global, append-only event log behind `events_wait` and the app stream,
// over the same `events` table: a row's `data` is the event without its
// seq, and seq is the row's AUTOINCREMENT key, so it never goes backwards past retention deletes.
import type { Clock } from "../../shared/clock.ts";
import type { HubEvent, HubEventType, MachineId, ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import type { HubDb } from "./db.ts";
import { type KnownEvent, type NewEvent as StoredEvent, trim } from "./new_event.ts";

const PAGE = 100;
/**
 * How long a walk over a backlog of the log (a projector catching up, a replay at start) holds the event loop before it
 * yields, so the hub answers while it catches up, as the Rust hub's walks run on tasks of their own.
 */
export const BATCH_MS = 20;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 60 * 60 * 1000;

/** The input to this hub's event log, before it assigns a sequence number. */
export type NewEvent = KnownEvent;

export type WaitInput = {
  /** Absent means start at the current end. */
  cursor?: number;
  types?: HubEventType[];
  machineId?: MachineId;
  timeoutSec: number;
  /** Maximum events per page; absent uses the default (100). Internal replay callers pass a larger value. */
  limit?: number;
};

export type WaitResult = {
  events: HubEvent[];
  /** Pass back as the next `cursor`; it moves past events the filters skipped. */
  cursor: number;
  /** More matching events are already waiting. */
  more: boolean;
};

/** The hub's one event log, `hub.area("events")`: `events(hub).append(…)`. Other areas name it the same way. */
export const events = (hub: Hub) => hub.area("events", (h) => new EventLog(h.db, h.clock));

/**
 * The type term of a read of a thread's run ends. Word for word the WHERE of the `events_thread_ends` partial index
 * (migration 202612030530), which SQLite uses only for a query that says the same: a `json_each` list of these types
 * walks every end of every thread instead.
 */
export const THREAD_END_TYPES_SQL = "type IN ('thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited')";

const withSeq = (event: StoredEvent, seq: number): HubEvent => ({ ...event, seq });

const SPARSE_TYPES = [
  "review.verdict", "change.queued", "change.needs_rebase", "change.ci_failed", "change.refused", "pr.merged", "pr.merged_outside",
  "request.opened", "request.updated", "workstream.created", "workstream.done", "project.fetch_failed", "decision.recorded", "agents.cap", "key.paired",
] satisfies HubEventType[];
const SPARSE_ACTIVITY = new Set<HubEventType>(["chat.activity", ...SPARSE_TYPES]);
const ACTIVITY_FILTER = `AND (events.type = 'chat.activity' OR events.type IN ('${SPARSE_TYPES.join("', '")}')
  OR (events.type = 'chat.message' AND json_extract(events.data, '$.data.author') = 'system'))`;

/**
 * `EventLog.projectPage` walks `events_by_project` newest first. For sparse filters the project half uses
 * `events_project_activity` instead: ACTIVITY_FILTER matches its predicate, including legacy system messages.
 * When `$legacy_sys` is set (`chat.activity` requested without `chat.message`), pre-migration `author: "system"`
 * `chat.message` events are included; ones whose `data.message` was omitted (> 1800 B) hydrate from `chat_messages`
 * by primary key `n` so Activity shows full text and Undo, and > 1800 B waiting held rules stay filtered out.
 */
const projectPageSql = (activity: boolean) => `SELECT seq, data, msg_data FROM (
         SELECT events.seq AS seq, events.data AS data,
                CASE WHEN $legacy_sys AND events.type = 'chat.message'
                          AND json_extract(events.data, '$.data.author') = 'system'
                          AND json_extract(events.data, '$.data.message') IS NULL
                     THEN cm.data ELSE NULL END AS msg_data
           FROM events ${activity ? "INDEXED BY events_project_activity" : ""}
           LEFT JOIN chat_messages cm
             ON $legacy_sys
            AND events.type = 'chat.message'
            AND json_extract(events.data, '$.data.author') = 'system'
            AND json_extract(events.data, '$.data.message') IS NULL
            AND cm.n = CASE WHEN json_extract(events.data, '$.data.messageId') GLOB 'm[0-9]*'
                            THEN CAST(SUBSTR(json_extract(events.data, '$.data.messageId'), 2) AS INTEGER) END
            AND cm.machine_id = events.machine_id
            AND cm.project_id = json_extract(events.data, '$.projectId')
          WHERE events.machine_id = $machine AND json_extract(events.data, '$.projectId') = $project
            ${activity ? ACTIVITY_FILTER : ""}
            AND events.seq < COALESCE($before, 9223372036854775807)
            AND ($types IS NULL
              OR events.type IN (SELECT value FROM json_each($types))
              OR ($legacy_sys AND events.type = 'chat.message'
                  AND json_extract(events.data, '$.data.author') = 'system'
                  AND COALESCE(
                        json_extract(events.data, '$.data.message.remembered.hold'),
                        json_extract(cm.data, '$.remembered.hold'),
                        ''
                      ) != 'waiting'
                  AND NOT EXISTS (
                    SELECT 1 FROM events e2 INDEXED BY events_project_activity
                     WHERE e2.type = 'chat.activity'
                       AND e2.machine_id = events.machine_id
                       AND json_extract(e2.data, '$.projectId') = json_extract(events.data, '$.projectId')
                       AND (
                         (json_extract(e2.data, '$.data.memoryId') = json_extract(events.data, '$.data.messageId')
                           AND (COALESCE(json_extract(e2.data, '$.data.undone'), 0) != 1
                                OR COALESCE(
                                     json_extract(events.data, '$.data.message.remembered.hold'),
                                     json_extract(cm.data, '$.remembered.hold')
                                   ) IS NOT NULL))
                         OR (COALESCE(
                               json_extract(events.data, '$.data.message.remembered.hold'),
                               json_extract(cm.data, '$.remembered.hold')
                             ) = 'dropped'
                             AND json_extract(e2.data, '$.data.sharedMemory') = 1
                             AND json_extract(e2.data, '$.data.label') = COALESCE(
                                   json_extract(events.data, '$.data.message.text'),
                                   json_extract(cm.data, '$.text')
                                 ))
                       )
                  )))
          ORDER BY events.seq DESC LIMIT $limit)
       UNION ALL
       SELECT seq, data, NULL AS msg_data FROM (
         SELECT seq, data FROM events
          WHERE $hub_wide AND machine_id IS NULL AND json_extract(data, '$.projectId') IS NULL
            AND seq < COALESCE($before, 9223372036854775807)
            AND ($types IS NULL OR type IN (SELECT value FROM json_each($types)))
          ORDER BY seq DESC LIMIT $limit)
       ORDER BY seq DESC LIMIT $limit`;
const PROJECT_PAGE = projectPageSql(false);
const ACTIVITY_PAGE = projectPageSql(true);

const PAGE_SQL = `SELECT seq, data FROM events
       WHERE seq > $after AND ($machine IS NULL OR machine_id = $machine)
       ORDER BY seq LIMIT $limit`;

/**
 * `PAGE_SQL` for one type: walks `events_by_type` from the cursor. A types filter over the whole log read every event
 * after the cursor to keep the few of those types, so each page of a rare type (a clone's progress, a lead's start)
 * cost a scan of the log; one of these per type, merged by seq, reads only the rows it returns.
 */
const TYPE_PAGE_SQL = `SELECT seq, data FROM events
       WHERE type = $type AND seq > $after AND ($machine IS NULL OR machine_id = $machine)
       ORDER BY seq LIMIT $limit`;

type Row = { seq: number; data: string };
type ProjectRow = Row & { msg_data: string | null };

/** `EventLog.appendedMs`'s query: the project's events newest first (`events_by_project`), the thread's of the types. */
const THREAD_LAST = `SELECT created_ms FROM events
  WHERE machine_id = $machine AND json_extract(data, '$.projectId') = $project
    AND type IN (SELECT value FROM json_each($types)) AND json_extract(data, '$.threadId') = $thread
  ORDER BY seq DESC LIMIT 1`;

/**
 * `THREAD_LAST` for run ends only: walks the thread's ends in `events_thread_ends`, not the project's whole log. The
 * project's term is `+`'d so it is checked per row and SQLite doesn't take `events_by_project` for it instead.
 */
const THREAD_LAST_END = `SELECT created_ms FROM events
  WHERE ${THREAD_END_TYPES_SQL} AND machine_id = $machine AND json_extract(data, '$.threadId') = $thread
    AND type IN (SELECT value FROM json_each($types)) AND +json_extract(data, '$.projectId') = $project
  ORDER BY seq DESC LIMIT 1`;

/** Like `THREAD_LAST_END`, returning one page of the thread's matching run ends newest first via `events_thread_ends`. */
const THREAD_ENDS_PAGE = `SELECT seq, data FROM events
  WHERE ${THREAD_END_TYPES_SQL} AND machine_id = $machine AND json_extract(data, '$.threadId') = $thread
    AND seq < COALESCE($before, 9223372036854775807)
    AND type IN (SELECT value FROM json_each($types)) AND +json_extract(data, '$.projectId') = $project
  ORDER BY seq DESC LIMIT $limit`;

const THREAD_END_TYPES: ReadonlySet<string> = new Set(["thread.completed", "thread.failed", "thread.interrupted", "thread.usage_limited"]);

/** `EventLog.latestOf`'s query: the type's events newest first (`events_by_type`), the thread's. */
const THREAD_LATEST = `SELECT seq, data FROM events
  WHERE type = $type AND machine_id = $machine AND json_extract(data, '$.threadId') = $thread
  ORDER BY seq DESC LIMIT 1`;

export class EventLog {
  private lastPruneMs: number;
  private headSeq: number;
  private readonly listeners = new Set<(event: HubEvent) => void>();
  private readonly others = new Set<(events: HubEvent[]) => void>();

  /** Prunes events past retention, then picks the head up where the database left it. */
  constructor(
    readonly db: HubDb,
    private readonly clock: Clock,
  ) {
    const now = clock.now();
    db.conn.query("DELETE FROM events WHERE created_ms < ?").run(now - RETENTION_MS);
    const row = db.conn.query<{ seq: number }, []>("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get();
    this.headSeq = row?.seq ?? 0;
    this.lastPruneMs = now;
  }

  /** Seq of the newest event ever appended; 0 for none. */
  head(): number {
    return this.headSeq;
  }

  /**
   * Calls `listener` after each append, in order, with the stored event (the Rust log's `subscribe`). Returns the
   * unsubscribe. A throwing listener is logged and never stops an append.
   */
  subscribe(listener: (event: HubEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Calls `listener` with the events another process appended (`fleetd people remove` on the workspace's machine, say)
   * once this log has delivered them, so an area can drop what it keeps in memory of the rows they changed.
   */
  onOthers(listener: (events: HubEvent[]) => void): () => void {
    this.others.add(listener);
    return () => this.others.delete(listener);
  }

  /**
   * Delivers what another process appended since the head, as if appended here, then tells `onOthers`. Run every
   * second (`followOthers`) and before each append, so a later seq of this process's never skips them.
   */
  catchUp(): HubEvent[] {
    return this.catchUpTo(Number.MAX_SAFE_INTEGER);
  }

  /** `catchUp` short of `before`: this process's own row, when it is the one appending. */
  private catchUpTo(before: number): HubEvent[] {
    const rows = this.db.all<Row>("SELECT seq, data FROM events WHERE seq > $after AND seq < $before ORDER BY seq", { after: this.headSeq, before });
    if (rows.length === 0) return [];
    const got = rows.map((r) => withSeq(JSON.parse(r.data) as StoredEvent, r.seq));
    this.headSeq = got[got.length - 1]!.seq;
    for (const stored of got) this.tell(stored);
    for (const listener of this.others) {
      try {
        listener(got);
      } catch (error) {
        console.error("event listener failed:", error);
      }
    }
    return got;
  }

  private tell(stored: HubEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(stored);
      } catch (error) {
        console.error("event listener failed:", error);
      }
    }
  }

  append(event: NewEvent): HubEvent {
    const now = this.clock.now();
    const trimmed = trim(event);
    const prune = now - this.lastPruneMs >= PRUNE_EVERY_MS;
    if (prune) this.lastPruneMs = now;
    if (prune) this.db.conn.query("DELETE FROM events WHERE created_ms < ?").run(now - RETENTION_MS);
    const row = this.db.conn
      .query<{ seq: number }, [number, string, string | null, string]>(
        "INSERT INTO events (created_ms, type, machine_id, data) VALUES (?, ?, ?, ?) RETURNING seq",
      )
      .get(now, trimmed.type, trimmed.machineId ?? null, JSON.stringify(trimmed));
    const seq = row?.seq ?? this.headSeq + 1;
    // Another process's rows between the head and this one go first.
    if (seq > this.headSeq + 1) this.catchUpTo(seq);
    this.headSeq = seq;
    const stored = withSeq(trimmed, seq);
    this.tell(stored);
    return stored;
  }

  /** One page after `after`, with the cursor to resume from. */
  page(after: number, types?: HubEventType[], machineId?: MachineId, limit = PAGE): WaitResult {
    const size = Math.max(1, limit);
    const machine = machineId ?? null;
    // Each type's first `size + 1` after the cursor hold the first `size + 1` of them all.
    const rows = types
      ? [...new Set(types)]
          .flatMap((type) => this.db.all<Row>(TYPE_PAGE_SQL, { type, after, machine, limit: size + 1 }))
          .sort((a, b) => a.seq - b.seq)
          .slice(0, size + 1)
      : this.db.all<Row>(PAGE_SQL, { after, machine, limit: size + 1 });
    const more = rows.length > size;
    const events = rows.slice(0, size).map((r) => withSeq(JSON.parse(r.data) as StoredEvent, r.seq));
    // Without more, every event up to head was looked at, matching or not.
    const cursor = more ? (events[size - 1]?.seq ?? after) : Math.max(after, this.headSeq);
    return { events, cursor, more };
  }

  /**
   * One project's events before `before` (the newest without it), newest first, and whether older ones remain.
   * `hubWide` adds the events that name no machine or project.
   */
  projectPage(
    project: ProjectRef,
    before: number | undefined,
    types: HubEventType[] | undefined,
    hubWide: boolean,
    limit: number,
  ): { events: HubEvent[]; more: boolean } {
    const legacySys = types !== undefined && types.includes("chat.activity") && !types.includes("chat.message");
    const sql = types?.every((type) => SPARSE_ACTIVITY.has(type)) ? ACTIVITY_PAGE : PROJECT_PAGE;
    const rows = this.db.all<ProjectRow>(sql, {
      before: before ?? null,
      types: types ? JSON.stringify(types) : null,
      legacy_sys: legacySys ? 1 : 0,
      machine: project.machineId,
      project: project.projectId,
      hub_wide: hubWide ? 1 : 0,
      limit: limit + 1,
    });
    return {
      events: rows.slice(0, limit).map((r) => {
        const ev = withSeq(JSON.parse(r.data) as StoredEvent, r.seq);
        if (r.msg_data !== null && ev.type === "chat.message" && ev.data !== undefined && typeof ev.data === "object" && !Array.isArray(ev.data)) {
          const d = ev.data as Record<string, unknown>;
          if (d["message"] === undefined) {
            try {
              return { ...ev, data: { ...d, message: JSON.parse(r.msg_data) } };
            } catch {}
          }
        }
        return ev;
      }),
      more: rows.length > limit,
    };
  }

  /**
   * When the thread's newest event of `types` was appended, on the hub's own clock (`created_ms`, never the node's `at`);
   * undefined when the log keeps none.
   */
  appendedMs(project: ProjectRef, thread: ThreadRef, types: HubEventType[]): number | undefined {
    const sql = types.length > 0 && types.every((t) => THREAD_END_TYPES.has(t)) ? THREAD_LAST_END : THREAD_LAST;
    const row = this.db.all<{ created_ms: number }>(sql, {
      machine: project.machineId,
      project: project.projectId,
      thread: thread.threadId,
      types: JSON.stringify(types),
    })[0];
    return row?.created_ms;
  }

  /** One page of a thread's run ends (`THREAD_END_TYPES`) newest first, read from `events_thread_ends`. */
  threadEndsPage(
    project: ProjectRef,
    threadId: string,
    types: readonly HubEventType[],
    before?: number,
    limit = PAGE,
  ): { events: HubEvent[]; more: boolean } {
    if (types.length === 0 || limit <= 0) return { events: [], more: false };
    const rows = this.db.all<Row>(THREAD_ENDS_PAGE, {
      machine: project.machineId,
      project: project.projectId,
      thread: threadId,
      before: before ?? null,
      types: JSON.stringify(types),
      limit: limit + 1,
    });
    return {
      events: rows.slice(0, limit).map((r) => withSeq(JSON.parse(r.data) as StoredEvent, r.seq)),
      more: rows.length > limit,
    };
  }

  /** The thread's newest event of `type` the log keeps; undefined for none. */
  latestOf(type: HubEventType, thread: ThreadRef): HubEvent | undefined {
    const row = this.db.all<Row>(THREAD_LATEST, { type, machine: thread.machineId, thread: thread.threadId })[0];
    return row === undefined ? undefined : withSeq(JSON.parse(row.data) as StoredEvent, row.seq);
  }

  /** Returns at once if matching events exist after `cursor`, otherwise waits up to `timeoutSec` for one. */
  async wait(input: WaitInput, signal?: AbortSignal): Promise<WaitResult> {
    const deadline = this.clock.now() + input.timeoutSec * 1000;
    const wantedTypes = input.types && input.types.length > 0 ? new Set(input.types) : undefined;
    // A cursor past head (say, from before a hub reset) waits for new events instead of forever.
    let after = Math.min(input.cursor ?? this.headSeq, this.headSeq);
    for (;;) {
      const page = this.page(after, input.types, input.machineId, input.limit);
      const remaining = deadline - this.clock.now();
      if (page.events.length > 0 || remaining <= 0 || signal?.aborted) return page;
      after = page.cursor;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          unsubscribe();
          signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, remaining);
        const unsubscribe = this.subscribe((e) => {
          if (wantedTypes && !wantedTypes.has(e.type)) return;
          if (input.machineId !== undefined && e.machineId !== input.machineId) return;
          done();
        });
        signal?.addEventListener("abort", done, { once: true });
      });
    }
  }
}

/** How often the hub looks for events another process appended. */
const FOLLOW_MS = 1_000;

/**
 * Delivers, every second until the hub stops, what another process appended to the log (the CLI writes the database
 * directly), so open apps, pushes and every area hear of it as they would of the hub's own. A removed person's open
 * connections are checked again at once.
 */
export function followOthers(hub: Hub): void {
  const log = events(hub);
  log.onOthers((got) => {
    if (got.some((e) => e.type === "people.changed")) hub.auth.revokedSome();
  });
  const timer = setInterval(() => {
    try {
      log.catchUp();
    } catch (error) {
      console.warn("events: another process's not read:", error);
    }
  }, FOLLOW_MS);
  hub.shutdown.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}

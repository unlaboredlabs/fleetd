// The Usage page's counts table (usage_facts): each thing it counts, folded from the tables that keep it, a batch at a
// time from each one's last row read. Rows only ever added (chat messages, orders, agents) fold once; answers that come
// later (an approval) fold when they come; states that can change back (an agent failed, an order stopped) are read
// whole each time, as there are few. Before people existed every message and lead's order was the owner's, so those
// count for the owner. A message copied into the chat from before it (`history`, an order's own words) is no one's
// message to a lead. Writes run inside the caller's transaction.
import type { Database } from "bun:sqlite";
import type { Hub } from "../api/hub.ts";
import { tableVersion } from "../store/table_version.ts";
import { parseMs } from "../store/time.ts";
import { ROLLUP_DAYS } from "../time/store.ts";
import type { Kind } from "./read.ts";

/** Rows read per source table per fold: a year of history folds in a few hundred milliseconds' steps. */
export const BATCH = 2_000;
export const DAY_MS = 86_400_000;
/** The counts are kept as long as the Time view's roll-ups, which hold the agent time beside them. */
export const KEEP_DAYS = ROLLUP_DAYS;


type Fact = { kind: Kind; key: string; at: number; m: string; p: string; order?: string | null; person?: string | null };

const cursor = (c: Database, source: string): number =>
  c.query<{ n: number }, [string]>("SELECT n FROM usage_cursors WHERE source = ?1").get(source)?.n ?? 0;

const setCursor = (c: Database, source: string, n: number) =>
  c.query("INSERT INTO usage_cursors (source, n) VALUES (?1, ?2) ON CONFLICT(source) DO UPDATE SET n = excluded.n").run(source, n);

function put(c: Database, f: Fact): void {
  c.query(
    `INSERT INTO usage_facts (kind, key, at_ms, machine_id, project_id, workstream_id, person_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT(kind, key) DO UPDATE SET at_ms = excluded.at_ms, person_id = excluded.person_id`,
  ).run(f.kind, f.key, f.at, f.m, f.p, f.order ?? null, f.person ?? null);
}

/** The owner, and since when people are known: what came before is theirs. */
function owner(c: Database): { id: string; since: number } | undefined {
  const row = c
    .query<{ person_id: string; created_ms: number }, []>("SELECT person_id, created_ms FROM people WHERE role = 'owner' ORDER BY created_ms LIMIT 1")
    .get();
  return row ? { id: row.person_id, since: row.created_ms } : undefined;
}

const before = (o: ReturnType<typeof owner>, at: number) => (o !== undefined && at < o.since ? o.id : null);

function messages(c: Database, o: ReturnType<typeof owner>): boolean {
  const from = cursor(c, "chat");
  const rows = c
    .query<{ n: number; m: string; p: string; at: number; human: number; person: string | null }, [number, number]>(
      `SELECT n, machine_id AS m, project_id AS p, created_ms AS at,
         json_extract(data, '$.author') = 'human' AND json_extract(data, '$.history') IS NULL AS human,
         json_extract(data, '$.person.personId') AS person
       FROM chat_messages WHERE n > ?1 ORDER BY n LIMIT ?2`,
    )
    .all(from, BATCH);
  for (const r of rows) {
    if (r.human !== 1) continue;
    put(c, { kind: "message", key: String(r.n), at: r.at, m: r.m, p: r.p, person: r.person ?? before(o, r.at) });
  }
  if (rows.length > 0) setCursor(c, "chat", rows.at(-1)!.n);
  return rows.length === BATCH;
}

function orders(c: Database, o: ReturnType<typeof owner>): boolean {
  const from = cursor(c, "orders");
  const rows = c
    .query<{ n: number; m: string; p: string; id: string; at: string; person: string | null; by: string | null }, [number, number]>(
      `SELECT n, machine_id AS m, project_id AS p, json_extract(data, '$.workstreamId') AS id, json_extract(data, '$.createdAt') AS at,
         json_extract(data, '$.startedBy.personId') AS person, json_extract(data, '$.source.by') AS by
       FROM workstreams WHERE n > ?1 ORDER BY n LIMIT ?2`,
    )
    .all(from, BATCH);
  for (const r of rows) {
    const at = parseMs(r.at) ?? 0;
    // A lead's order from before people was the owner's; an automation's or the train's is nobody's.
    const lead = r.by !== null && (r.by === "human" || r.by.startsWith("lead:"));
    put(c, { kind: "order", key: r.id, at, m: r.m, p: r.p, order: r.id, person: r.person ?? (lead ? before(o, at) : null) });
  }
  if (rows.length > 0) setCursor(c, "orders", rows.at(-1)!.n);
  return rows.length === BATCH;
}

function agents(c: Database): boolean {
  const from = cursor(c, "tasks");
  const rows = c
    .query<{ n: number; m: string; p: string; id: string; order: string; at: string }, [number, number]>(
      `SELECT n, machine_id AS m, project_id AS p, json_extract(data, '$.taskId') AS id, workstream_id AS "order",
         json_extract(data, '$.createdAt') AS at
       FROM tasks WHERE n > ?1 ORDER BY n LIMIT ?2`,
    )
    .all(from, BATCH);
  for (const r of rows) put(c, { kind: "agent", key: r.id, at: parseMs(r.at) ?? 0, m: r.m, p: r.p, order: r.order });
  if (rows.length > 0) setCursor(c, "tasks", rows.at(-1)!.n);
  return rows.length === BATCH;
}

/**
 * Agents failed and orders stopped, as they stand now: either can change (a retry, an order reopened), so both are read
 * whole each time, and only what changed since is written.
 */
function ended(c: Database): void {
  const now: Fact[] = [];
  const failed = c
    .query<{ m: string; p: string; id: string; order: string; at: string | null }, []>(
      `SELECT machine_id AS m, project_id AS p, 'T' || n AS id, workstream_id AS "order",
         CASE WHEN ended_at IS NOT NULL THEN ended_at ELSE json_extract(data, '$.endedAt') END AS at
       FROM tasks WHERE state = 'failed'`,
    )
    .all();
  for (const r of failed) now.push({ kind: "failed", key: r.id, at: parseMs(r.at ?? "") ?? 0, m: r.m, p: r.p, order: r.order });
  const stopped = c
    .query<{ m: string; p: string; id: string; at: string }, []>(
      `SELECT machine_id AS m, project_id AS p, json_extract(data, '$.workstreamId') AS id, json_extract(data, '$.updatedAt') AS at
       FROM workstreams WHERE state = 'stopped'`,
    )
    .all();
  for (const r of stopped) now.push({ kind: "stopped", key: r.id, at: parseMs(r.at) ?? 0, m: r.m, p: r.p, order: r.id });
  const id = (f: Pick<Fact, "kind" | "key">) => `${f.kind}\u0000${f.key}`;
  const row = (f: Fact) => [f.at, f.m, f.p, f.order ?? null].join("\u0000");
  const was = new Map(
    c
      .query<{ kind: Kind; key: string; at: number; m: string; p: string; order: string | null }, []>(
        `SELECT kind, key, at_ms AS at, machine_id AS m, project_id AS p, workstream_id AS "order" FROM usage_facts WHERE kind IN ('failed', 'stopped')`,
      )
      .all()
      .map((r) => [id(r), row(r)]),
  );
  const gone = c.query("DELETE FROM usage_facts WHERE kind = ?1 AND key = ?2");
  for (const f of now) {
    const before = was.get(id(f));
    was.delete(id(f));
    if (before === row(f)) continue;
    if (before !== undefined) gone.run(f.kind, f.key);
    put(c, f);
  }
  for (const key of was.keys()) {
    const [kind, k] = key.split("\u0000") as [Kind, string];
    gone.run(kind, k);
  }
}

type RequestRow = { n: number; key: string; at: string | null; by: string | null; person: string | null; order: string | null };
const REQUEST_COLUMNS = `n, project_key AS key, CASE WHEN state = 'open' THEN NULL ELSE json_extract(data, '$.answeredAt') END AS at,
  json_extract(data, '$.answeredBy') AS by, json_extract(data, '$.answeredByPerson.personId') AS person,
  json_extract(data, '$.workstreamId') AS "order"`;

/**
 * A request a person answered from one of their devices (`answeredBy` "human:<device>"). Not one the workspace closed
 * ("hub": its run ended, or it was answered elsewhere), a no-ask rule approved ("fleetd:no-ask") or a lead withdrew
 * ("lead:…"). From before people, the owner's.
 */
function answered(c: Database, r: RequestRow, o: ReturnType<typeof owner>): void {
  const at = r.at === null ? undefined : parseMs(r.at);
  if (at === undefined || r.by === null || !r.by.startsWith("human:")) return;
  const slash = r.key.indexOf("/");
  const person = r.person ?? before(o, at);
  put(c, { kind: "approval", key: String(r.n), at, m: r.key.slice(0, slash), p: r.key.slice(slash + 1), order: r.order, person });
}

/**
 * Approvals and secret requests answered: new requests a batch at a time ("requests", the last read), and again those
 * from the oldest still waiting at the last fold ("requests_open"), so an answer folds when it comes.
 */
function approvals(c: Database, o: ReturnType<typeof owner>): boolean {
  const seen = cursor(c, "requests");
  const openRow = c.query<{ n: number }, []>("SELECT n FROM usage_cursors WHERE source = 'requests_open'").get();
  const open = openRow?.n ?? seen;
  const again =
    open < seen
      ? c
          .query<RequestRow, [number, number]>(
            `SELECT ${REQUEST_COLUMNS} FROM requests
             WHERE n > ?1 AND n <= ?2
               AND state <> 'open' AND json_valid(data) AND json_extract(data, '$.answeredBy') GLOB 'human:*'
               AND NOT EXISTS (SELECT 1 FROM usage_facts f WHERE f.kind = 'approval' AND f.key = CAST(requests.n AS TEXT))`,
          )
          .all(open, seen)
      : [];
  for (const r of again) answered(c, r, o);
  const rows = c.query<RequestRow, [number, number]>(`SELECT ${REQUEST_COLUMNS} FROM requests WHERE n > ?1 ORDER BY n LIMIT ?2`).all(seen, BATCH);
  for (const r of rows) answered(c, r, o);
  const last = rows.at(-1)?.n ?? seen;
  if (last !== seen) setCursor(c, "requests", last);
  const waiting = c.query<{ n: number | null }, [number]>("SELECT MIN(n) AS n FROM requests WHERE state = 'open' AND n <= ?1").get(last)?.n ?? null;
  const nextOpen = waiting === null ? last : waiting - 1;
  if (openRow === null || nextOpen !== open) setCursor(c, "requests_open", nextOpen);
  return rows.length === BATCH;
}

/** One fold step over every source table; true while some table has more to fold. */
export function fold(c: Database, reconcile = true): boolean {
  const o = owner(c);
  // Orders before their agents, though a read joins them either way.
  const more = [orders(c, o), agents(c), messages(c, o), approvals(c, o)].some(Boolean);
  if (reconcile) ended(c);
  return more;
}

const sourcesVersion = tableVersion("usage_sources", ["requests", "chat_messages", "usage_cursors", "people"]);
const endingsInstalled = new WeakSet<Database>();
const folded = new WeakMap<Hub, { sources: string; endings: string; dataVersion: number }>();
const loopChecked = new WeakMap<Hub, { dataVersion: number; totalChanges: number }>();

function ensureEndingsTracking(c: Database): void {
  if (endingsInstalled.has(c)) return;
  c.run(`CREATE TEMP TABLE IF NOT EXISTS usage_endings_version (id INTEGER PRIMARY KEY, token INTEGER NOT NULL, in_ended INTEGER NOT NULL DEFAULT 0);
    INSERT OR IGNORE INTO usage_endings_version VALUES (1, random(), 0);
    CREATE TEMP TABLE IF NOT EXISTS usage_dirty_tasks (n INTEGER PRIMARY KEY);
    CREATE TEMP TABLE IF NOT EXISTS usage_dirty_orders (n INTEGER PRIMARY KEY);
    CREATE TEMP TABLE IF NOT EXISTS usage_dirty_full (id INTEGER PRIMARY KEY);
    CREATE TEMP TRIGGER IF NOT EXISTS usage_endings_tasks_ins AFTER INSERT ON main.tasks
      WHEN NEW.state = 'failed' OR EXISTS (SELECT 1 FROM usage_facts WHERE kind = 'failed' AND key = 'T' || NEW.n)
      BEGIN
        UPDATE usage_endings_version SET token = random();
        INSERT OR IGNORE INTO usage_dirty_tasks VALUES (NEW.n);
      END;
    CREATE TEMP TRIGGER IF NOT EXISTS usage_endings_tasks_upd AFTER UPDATE ON main.tasks
      WHEN (OLD.n <> NEW.n OR OLD.state = 'failed' OR NEW.state = 'failed')
        AND NOT (OLD.n = NEW.n AND OLD.state = NEW.state AND OLD.machine_id = NEW.machine_id
          AND OLD.project_id = NEW.project_id AND OLD.workstream_id = NEW.workstream_id
          AND OLD.ended_at IS NEW.ended_at AND OLD.data = NEW.data)
      BEGIN
        UPDATE usage_endings_version SET token = random();
        INSERT OR IGNORE INTO usage_dirty_tasks VALUES (NEW.n);
        INSERT OR IGNORE INTO usage_dirty_tasks VALUES (OLD.n);
      END;
    CREATE TEMP TRIGGER IF NOT EXISTS usage_endings_tasks_del AFTER DELETE ON main.tasks
      WHEN OLD.state = 'failed'
      BEGIN
        UPDATE usage_endings_version SET token = random();
        INSERT OR IGNORE INTO usage_dirty_tasks VALUES (OLD.n);
      END;
    CREATE TEMP TRIGGER IF NOT EXISTS usage_endings_ws_ins AFTER INSERT ON main.workstreams
      WHEN NEW.state = 'stopped' OR (NEW.data <> '' AND json_valid(NEW.data) AND EXISTS (SELECT 1 FROM usage_facts WHERE kind = 'stopped' AND key = json_extract(NEW.data, '$.workstreamId')))
      BEGIN
        UPDATE usage_endings_version SET token = random();
        INSERT OR IGNORE INTO usage_dirty_orders VALUES (NEW.n);
      END;
    CREATE TEMP TRIGGER IF NOT EXISTS usage_endings_ws_upd AFTER UPDATE ON main.workstreams
      WHEN (OLD.n <> NEW.n OR OLD.state = 'stopped' OR NEW.state = 'stopped')
        AND NOT (OLD.n = NEW.n AND OLD.state = NEW.state AND OLD.machine_id = NEW.machine_id
          AND OLD.project_id = NEW.project_id AND OLD.data = NEW.data)
      BEGIN
        UPDATE usage_endings_version SET token = random();
        INSERT OR IGNORE INTO usage_dirty_orders VALUES (NEW.n);
        INSERT OR IGNORE INTO usage_dirty_orders VALUES (OLD.n);
      END;
    CREATE TEMP TRIGGER IF NOT EXISTS usage_endings_ws_del AFTER DELETE ON main.workstreams
      WHEN OLD.state = 'stopped'
      BEGIN
        UPDATE usage_endings_version SET token = random();
        INSERT OR IGNORE INTO usage_dirty_full VALUES (1);
      END;
    CREATE TEMP TRIGGER IF NOT EXISTS usage_endings_facts_ins AFTER INSERT ON main.usage_facts
      WHEN (NEW.kind = 'failed' OR NEW.kind = 'stopped') AND (SELECT in_ended FROM usage_endings_version WHERE id = 1) = 0
      BEGIN
        UPDATE usage_endings_version SET token = random();
        INSERT OR IGNORE INTO usage_dirty_full VALUES (1);
      END;
    CREATE TEMP TRIGGER IF NOT EXISTS usage_endings_facts_upd AFTER UPDATE ON main.usage_facts
      WHEN (OLD.kind = 'failed' OR OLD.kind = 'stopped' OR NEW.kind = 'failed' OR NEW.kind = 'stopped')
        AND (SELECT in_ended FROM usage_endings_version WHERE id = 1) = 0
      BEGIN
        UPDATE usage_endings_version SET token = random();
        INSERT OR IGNORE INTO usage_dirty_full VALUES (1);
      END;
    CREATE TEMP TRIGGER IF NOT EXISTS usage_endings_facts_del AFTER DELETE ON main.usage_facts
      WHEN (OLD.kind = 'failed' OR OLD.kind = 'stopped') AND (SELECT in_ended FROM usage_endings_version WHERE id = 1) = 0
      BEGIN
        UPDATE usage_endings_version SET token = random();
        INSERT OR IGNORE INTO usage_dirty_full VALUES (1);
      END;`);
  if (!c.inTransaction) endingsInstalled.add(c);
}

function endingsState(c: Database): { sig: string; dataVersion: number } {
  ensureEndingsTracking(c);
  const row = c
    .query<{ sig: string; dv: number }, []>(
      `SELECT token || ':' || data_version AS sig, data_version AS dv FROM temp.usage_endings_version, pragma_data_version`,
    )
    .get()!;
  return { sig: row.sig, dataVersion: row.dv };
}

function endedIncremental(c: Database): void {
  const dirtyTasks = c.query<{ n: number }, []>("SELECT n FROM temp.usage_dirty_tasks").all();
  const dirtyOrders = c.query<{ n: number }, []>("SELECT n FROM temp.usage_dirty_orders").all();
  if (dirtyTasks.length === 0 && dirtyOrders.length === 0) return;

  c.run("UPDATE temp.usage_endings_version SET in_ended = 1 WHERE id = 1");
  try {
    const readTask = c.query<
      { m: string; p: string; id: string; order: string; state: string; at: string | null },
      [number]
    >(
      `SELECT machine_id AS m, project_id AS p, 'T' || n AS id, workstream_id AS "order", state,
         CASE WHEN ended_at IS NOT NULL THEN ended_at ELSE json_extract(data, '$.endedAt') END AS at
       FROM tasks WHERE n = ?1`,
    );
    const readOrder = c.query<{ m: string; p: string; id: string; state: string; at: string }, [number]>(
      `SELECT machine_id AS m, project_id AS p, json_extract(data, '$.workstreamId') AS id, state, json_extract(data, '$.updatedAt') AS at
       FROM workstreams WHERE n = ?1`,
    );
    const readFact = c.query<{ at: number; m: string; p: string; order: string | null }, [Kind, string]>(
      `SELECT at_ms AS at, machine_id AS m, project_id AS p, workstream_id AS "order" FROM usage_facts WHERE kind = ?1 AND key = ?2`,
    );
    const gone = c.query("DELETE FROM usage_facts WHERE kind = ?1 AND key = ?2");

    for (const { n } of dirtyTasks) {
      const key = `T${n}`;
      const t = readTask.get(n);
      const was = readFact.get("failed", key);
      if (t && t.state === "failed") {
        const at = parseMs(t.at ?? "") ?? 0;
        if (was && was.at === at && was.m === t.m && was.p === t.p && was.order === t.order) continue;
        if (was) gone.run("failed", key);
        put(c, { kind: "failed", key, at, m: t.m, p: t.p, order: t.order });
      } else if (was) {
        gone.run("failed", key);
      }
    }

    for (const { n } of dirtyOrders) {
      const w = readOrder.get(n);
      if (!w) {
        ended(c);
        break;
      }
      const key = w.id;
      const was = readFact.get("stopped", key);
      if (w.state === "stopped") {
        const at = parseMs(w.at) ?? 0;
        if (was && was.at === at && was.m === w.m && was.p === w.p && was.order === key) continue;
        if (was) gone.run("stopped", key);
        put(c, { kind: "stopped", key, at, m: w.m, p: w.p, order: key });
      } else if (was) {
        gone.run("stopped", key);
      }
    }

    c.run("DELETE FROM temp.usage_dirty_tasks; DELETE FROM temp.usage_dirty_orders");
  } finally {
    c.run("UPDATE temp.usage_endings_version SET in_ended = 0 WHERE id = 1");
  }
}

function clearEndingsDirty(c: Database): void {
  c.run("DELETE FROM temp.usage_dirty_tasks; DELETE FROM temp.usage_dirty_orders; DELETE FROM temp.usage_dirty_full");
}

function dbChangeStamp(c: Database): { dataVersion: number; totalChanges: number } {
  const row = c.query<{ dv: number; tc: number }, []>("SELECT data_version AS dv, total_changes() AS tc FROM pragma_data_version").get()!;
  return { dataVersion: row.dv, totalChanges: row.tc };
}

export function catchUp(hub: Hub, source: "loop" | "read"): boolean {
  const last = folded.get(hub);
  if (source === "loop" && !last) {
    const stamp = dbChangeStamp(hub.db.conn);
    const prev = loopChecked.get(hub);
    if (prev && prev.dataVersion === stamp.dataVersion && prev.totalChanges === stamp.totalChanges) return false;
    const more = hub.db.transaction(fold);
    if (!more) loopChecked.set(hub, dbChangeStamp(hub.db.conn));
    else loopChecked.delete(hub);
    return more;
  }
  const end = endingsState(hub.db.conn);
  const sources = sourcesVersion(hub.db.conn);
  if (last?.endings === end.sig && last.sources === sources) {
    const hasNew = hub.db.conn.query(
      `SELECT 1 WHERE EXISTS (SELECT 1 FROM tasks WHERE n > COALESCE((SELECT n FROM usage_cursors WHERE source = 'tasks'), 0))
                  OR EXISTS (SELECT 1 FROM workstreams WHERE n > COALESCE((SELECT n FROM usage_cursors WHERE source = 'orders'), 0))`,
    );
    if (!hasNew.get()) return false;
  }
  const version = hub.db.transaction((conn) => {
    const endNow = endingsState(conn);
    const needEndings = last?.endings !== endNow.sig;
    const canIncremental =
      needEndings &&
      last !== undefined &&
      last.dataVersion === endNow.dataVersion &&
      conn.query("SELECT 1 FROM temp.usage_dirty_full LIMIT 1").get() === null;
    if (fold(conn, needEndings && !canIncremental)) return undefined;
    if (canIncremental) endedIncremental(conn);
    else if (needEndings) clearEndingsDirty(conn);
    const endAfter = endingsState(conn);
    return { sources: sourcesVersion(conn), endings: endAfter.sig, dataVersion: endAfter.dataVersion };
  });
  if (version === undefined) return true;
  folded.set(hub, version);
  return false;
}

/** Drops counts older than KEEP_DAYS. */
export function prune(c: Database, nowMs: number): void {
  c.query("DELETE FROM usage_facts WHERE at_ms < ?1").run(nowMs - KEEP_DAYS * DAY_MS);
}

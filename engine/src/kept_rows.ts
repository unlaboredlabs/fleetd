// Rows an instance keeps between calls. The apps and the leads ask for the same lists again on every change, and nearly
// every row is as it was: a large board can be megabytes of rows that the database unpacks and sends, and the instance
// parsed, for one agent that moved. Here a read still picks its rows in the database, as the team, each time, but it
// names the versions this instance already has, so only the rows that changed are unpacked, sent and parsed.
//
// A version is the row's `xmin` and `ctid`: the transaction that wrote it and where it stands. Every write gives
// another, whichever instance made it, so nothing tells this one that a row changed and none can go stale; an instance
// of an older release writes as before. What is kept is saved only once its transaction committed.
//
// A kept row is shared by every later call of its team, so it is frozen. Who may see a row stays each call's own
// question: a row comes from here only when that call's own statement picked it.
import type { SQL } from "bun";
import { afterCommit, type Db, scopeOf, type Tx } from "./area.ts";

/** One picked row: its key within the view, its version, and its body as JSON text, null when this instance has it. */
export type KeptRow = { key: string; version: string; body: string | null };
/** A piece of a statement, as `tx` makes one. */
type Part = SQL.Query<unknown>;
type Kept = { version: string; value: unknown; size: number; usedAt: number };
type View = { rows: Map<string, Kept>; size: number; usedAt: number };

/** A row no read of its view picked for this long is dropped. */
const UNUSED_MS = 10 * 60_000;
/** Characters of JSON kept: of one view, and of all of an instance's. A row past them is read whole each time. */
const LIMITS = { view: 12_000_000, all: 48_000_000 };
/** Rows of one view: their versions go out with each read. */
const ROWS = 6_000;

/** The train's changes, each whole: the view the board and the status rows share. */
export const CHANGES = "changes";

const instances = new WeakMap<Db, Map<string, View>>();

function frozen<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) frozen(inner);
  }
  return value;
}

/**
 * A read of `view`'s rows that asks only for those this instance lacks. `version` is a row's version, for the statement
 * that picks it from its table; `body` answers with null for one already here, else with `whole`, and `take` gives each
 * row its value. `view` names one kind of row in one shape: two shapes of a row are two views.
 */
export function keptRows<T>(tx: Tx, view: string, limits: { view: number; all: number } = LIMITS) {
  const scope = scopeOf(tx);
  const name = scope && `${scope.team}/${view}`;
  const now = performance.now();
  // A copy: another call may put newer versions in the view while this one's answer is on its way.
  const before = new Map(name === undefined ? undefined : instances.get(scope!.db)?.get(name)?.rows);
  const versions: Record<string, string> = {};
  for (const [key, row] of before) versions[key] = row.version;
  const taken = new Map<string, Kept>();
  if (name !== undefined) afterCommit(tx, (db) => save(db, name, taken, now, limits));
  return {
    version: tx`xmin::text || ctid::text`,
    body: (key: Part, version: Part, whole: Part) => tx`case when ${versions}::jsonb ->> ${key} = ${version} then null else ${whole} end`,
    take({ key, version, body }: KeptRow): T {
      const had = body === null ? before.get(key) : undefined;
      if (body === null && had?.version !== version) throw new Error(`a row of ${view} was not sent, and is not kept`);
      const row = had ?? { version, value: frozen(JSON.parse(body!)), size: body!.length, usedAt: now };
      taken.set(key, row);
      return row.value as T;
    },
  };
}

function save(db: Db, name: string, taken: Map<string, Kept>, now: number, limits: { view: number; all: number }): void {
  let views = instances.get(db);
  if (!views) instances.set(db, (views = new Map()));
  const view = views.get(name) ?? { rows: new Map<string, Kept>(), size: 0, usedAt: now };
  view.usedAt = now;
  const drop = (key: string) => {
    view.size -= view.rows.get(key)?.size ?? 0;
    view.rows.delete(key);
  };
  // Each used row moves to the end, so the start holds the ones longest unused.
  for (const [key, row] of taken) {
    drop(key);
    row.usedAt = now;
    view.rows.set(key, row);
    view.size += row.size;
  }
  for (const [key, row] of view.rows) {
    if (row.usedAt >= now - UNUSED_MS && view.size <= limits.view && view.rows.size <= ROWS) break;
    drop(key);
  }
  views.delete(name);
  if (view.rows.size > 0) views.set(name, view);
  let all = 0;
  for (const kept of views.values()) all += kept.size;
  for (const [other, kept] of views) {
    if (all <= limits.all && kept.usedAt >= now - UNUSED_MS) break;
    all -= kept.size;
    views.delete(other);
  }
}

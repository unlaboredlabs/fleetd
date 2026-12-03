// Counts the SQL statements a piece of hub code runs, by text, and the time each took: for the hot reads' query
// budgets (hot-reads.test.ts) and bench/hub-load.ts. Each statement a Database's `query` or `prepare` hands out is
// wrapped once, so one cached and reused counts on every run. A Database's own `run` and `exec` (writes, DDL) aren't
// counted, nor the reads a HubDb hands its read workers, which run on their own connections.
import { Database } from "bun:sqlite";

export type SqlCount = { queries: number; bySql: Map<string, number>; msBySql: Map<string, number> };

let sink: SqlCount | undefined;
let installed = false;
const COUNTED = Symbol("counted");
const METHODS = ["all", "get", "run", "values", "iterate"] as const;

function timed<A extends unknown[], R>(sql: string, f: (...a: A) => R): (...a: A) => R {
  return function (this: unknown, ...a: A): R {
    const to = sink;
    if (to === undefined) return f.apply(this, a);
    to.queries++;
    to.bySql.set(sql, (to.bySql.get(sql) ?? 0) + 1);
    const t0 = performance.now();
    try {
      return f.apply(this, a);
    } finally {
      to.msBySql.set(sql, (to.msBySql.get(sql) ?? 0) + performance.now() - t0);
    }
  };
}

function wrap<S>(stmt: S, sql: string): S {
  const s = stmt as Record<string | symbol, unknown>;
  if (!s || s[COUNTED]) return stmt;
  for (const m of METHODS) {
    const f = s[m];
    if (typeof f === "function") s[m] = timed(sql, f.bind(stmt) as (...a: unknown[]) => unknown);
  }
  s[COUNTED] = true;
  return stmt;
}

/** Wraps every Database's statements from here on; statements prepared before go uncounted. */
export function installSqlCounter(): void {
  if (installed) return;
  installed = true;
  const proto = Database.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const m of ["query", "prepare"] as const) {
    const f = proto[m]!;
    proto[m] = function (this: Database, sql: unknown, ...a: unknown[]) {
      return wrap(f.call(this, sql, ...a), String(sql));
    };
  }
}

/** The statements `fn` ran, counted and timed by text. Calls don't nest. */
export async function countSql<T>(fn: () => T | Promise<T>): Promise<SqlCount & { value: T }> {
  installSqlCounter();
  const out: SqlCount = { queries: 0, bySql: new Map(), msBySql: new Map() };
  sink = out;
  try {
    return { ...out, value: await fn(), queries: out.queries };
  } finally {
    sink = undefined;
  }
}

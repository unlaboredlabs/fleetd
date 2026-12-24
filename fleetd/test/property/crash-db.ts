// A SQLite connection that dies at a chosen write, as a process killed there would: from the k-th write statement after
// the arming on, nothing reaches the file. A transaction it was in rolls back, as SQLite's journal does on the next
// open after a real kill.
//
// A killed process runs no more code; a test's dead hub still could (the rest of the call the crash cut, its loops).
// Its statements from the crash on are inert rather than throwing (a write changes nothing, a read finds nothing):
// a throw would surface from the hub's own loops as an unhandled rejection, which bun's test runner counts as a failure
// whatever handler is set. `onDeath` runs at once, before the cut call goes on, and stops the hub (its shutdown signal,
// its node link), so nothing it does after reaches the node either.
import type { Database } from "bun:sqlite";

export class Crashed extends Error {
  constructor() {
    super("the process crashed here (test)");
    this.name = "Crashed";
  }
}

/** A statement that changes the file: what a crash can land before. */
const WRITES = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b|^\s*WITH\b[\s\S]*\b(?:INSERT|UPDATE|DELETE)\b/i;

export type CrashSwitch = {
  /** Writes so far. */
  readonly writes: number;
  /** Whether it has crashed. */
  readonly dead: boolean;
  /** While true the disk is full: every write is refused as SQLite refuses it, and reads go on. */
  full: boolean;
  /** The `k`-th write from now (1 = the next) crashes; undefined disarms. */
  arm(k: number | undefined): void;
  /** Crashes now. */
  kill(): void;
};

/** What an inert statement returns, by the method called. */
function inert(method: PropertyKey): unknown {
  if (method === "all" || method === "values") return [];
  if (method === "iterate") return [][Symbol.iterator]();
  if (method === "get") return null;
  return { changes: 0, lastInsertRowid: 0 };
}

/** A statement of a dead connection: every call is inert. */
const deadStatement: object = new Proxy(
  {},
  {
    get: (_t, prop) => (prop === "finalize" ? () => {} : (..._a: unknown[]) => inert(prop)),
  },
);

/** `conn` wrapped so it can crash: a Proxy that every caller uses as the Database it was. */
export function crashable(conn: Database, onDeath: () => void = () => {}): { conn: Database; crash: CrashSwitch } {
  let writes = 0;
  let at: number | undefined;
  let dead = false;
  let full = false;
  function die() {
    if (dead) return;
    dead = true;
    onDeath();
  }
  const crash: CrashSwitch = {
    get writes() {
      return writes;
    },
    get dead() {
      return dead;
    },
    get full() {
      return full;
    },
    set full(to) {
      full = to;
    },
    arm(k) {
      at = k === undefined ? undefined : writes + k;
    },
    kill: die,
  };
  /** Whether the statement may run: false once dead, and for the write that crashes. */
  const live = (sql: string): boolean => {
    if (dead) return false;
    if (!WRITES.test(sql)) return true;
    if (full) throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
    writes += 1;
    if (at !== undefined && writes >= at) {
      die();
      return false;
    }
    return true;
  };
  const statement = <S extends object>(st: S, sql: string): S =>
    new Proxy(st, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (typeof v !== "function") return v;
        if (prop === "run" || prop === "get" || prop === "all" || prop === "values" || prop === "iterate")
          return (...args: unknown[]) => (live(sql) ? (v as (...a: unknown[]) => unknown).apply(target, args) : inert(prop));
        return v.bind(target);
      },
    });
  const wrapped = new Proxy(conn, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== "function") return v;
      if (prop === "query" || prop === "prepare")
        return (sql: string, ...rest: unknown[]) => (dead ? deadStatement : statement((v as (...a: unknown[]) => object).call(target, sql, ...rest), sql));
      if (prop === "run" || prop === "exec")
        return (sql: string, ...rest: unknown[]) => (live(sql) ? (v as (...a: unknown[]) => unknown).call(target, sql, ...rest) : inert(prop));
      if (prop === "transaction")
        return (fn: (...a: unknown[]) => unknown) => {
          // A transaction the crash lands in rolls back: its body throws once dead, and the caller gets nothing.
          const body = (...a: unknown[]) => {
            const out = fn(...a);
            if (dead) throw new Crashed();
            return out;
          };
          const tx = (v as (f: unknown) => ((...a: unknown[]) => unknown) & Record<"deferred" | "immediate" | "exclusive", (...a: unknown[]) => unknown>).call(target, body);
          const guard =
            (run: (...a: unknown[]) => unknown) =>
            (...a: unknown[]) => {
              if (dead) return undefined;
              try {
                return run(...a);
              } catch (error) {
                if (error instanceof Crashed) return undefined;
                throw error;
              }
            };
          return Object.assign(guard(tx), { deferred: guard(tx.deferred), immediate: guard(tx.immediate), exclusive: guard(tx.exclusive) });
        };
      return v.bind(target);
    },
  });
  return { conn: wrapped, crash };
}

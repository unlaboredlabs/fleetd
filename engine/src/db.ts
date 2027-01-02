// How every statement reaches Postgres: as one team, or as none.
//
// A team's rows are closed by row-level security on the setting fleetd.team, which is set here and nowhere else,
// per transaction (set_config(…, true)): it ends with the transaction, so nothing is left on a connection the
// pooler hands to the next client. Nothing else is kept on a connection either: no SET, no SQL PREPARE, no LISTEN.
//
// The same first statement takes the team's fence (`fence`) shared, before any row: a team's delete takes it alone
// before it deletes anything, so it waits out the team's transactions in flight, and those that
// start meanwhile wait for it. Without it the two took their locks in opposite orders and deadlocked: the delete the
// team's row then each of its rows, a team's transaction one of its rows then the team's row (a foreign key's check).
//
// That statement also says which limited bots the transaction's viewer doesn't see (`fleetd.hidden`, worked out in the
// database by `fleetd_hidden_keep`): the viewer is whoever the work runs for (src/viewer.ts). With nobody named it is
// every limited bot, and the transaction is counted by where it comes from (`unnamed`). The bots are read each time;
// their places are kept from one transaction to the next, until a row they are read from changes
// (migrations/202612291500_frame_hidden_kept.sql). Keeping writes a row of the team's, so the fence comes first in
// the statement's list, which Postgres works out from left to right.
//
// The database is a few milliseconds away, so BEGIN, set_config and the first statement leave together, without
// waiting for one another's answer: one round trip, not three. Bun's client only does that with protocol-level
// prepared statements, which a transaction pooler tracks per client (max_prepared_statements above 0).
// On a pooler that doesn't, DATABASE_PREPARE=off trades it for BEGIN and set_config in one trip, then the statement,
// then COMMIT.
//
// A person's own requests (the web app's host, the apps' sockets) run inside `upFront`, and take their connections
// from FRONT_MAX kept for them beside the shared pool, waiting only for one another. The jobs, follows, pumps and lead
// calls take the shared pool, every connection of it at times: a person opening the app never waits behind them. A
// transaction opened inside one that holds a kept connection takes the shared pool's, so it can't wait on its parent.
// They stay open and are picked in a fixed order (src/kept_connections.ts).
//
// What says an instance is alive (its row, its leases: `live`) goes on one connection of its own straight to Postgres,
// outside the pooler: the pooler's few server connections are every host's, and transactions idling in
// them can hold renewals up until hosts let their teams go. A database that can't take it (its connections full, the
// direct address not reached) gets the statement through the shared pool, as before. A statement there that isn't
// answered within LIVE_TIMEOUT_MS fails, and its connection is closed and opened anew for the next one: the statements
// on it queue one behind another, so one stuck must not hold up the renewals after it until the leases' fence
// (src/liveness.ts). Postgres ends such a statement itself too; this side doesn't wait for it, since a connection whose
// network went away answers nothing, and TCP's backoff would
// keep it silent well past the network's return.
//
// An app's call that is timed (src/call.ts) counts its wait for a connection (`dbQueue`) and each of its statements
// (`db`) as its steps: by those names only, never a statement's text or values.
import { AsyncLocalStorage } from "node:async_hooks";
import { type ReservedSQL, SQL } from "bun";
import { currentTrace, step } from "fleetd/shared/timing";
import { carried, measuring } from "./db_traffic.ts";
import { KeptConnections } from "./kept_connections.ts";
import { BEAT_MS } from "./liveness.ts";
import { conflicted, failure } from "./log.ts";
import { type Viewer, viewer, viewerText, viewing } from "./viewer.ts";

export type Tx = ReservedSQL;

const clocks = new WeakMap<Tx, { now(): number }>();
export const nowOf = (tx: Tx): number => clocks.get(tx)?.now() ?? Date.now();
const scopes = new WeakMap<Tx, { db: Db; team: string }>();
/** What the tests see of each statement of a team's transaction, and who that transaction is for (test/bot_queries.ts); nothing else sets it. */
export const watched: { statement?: (made: unknown, args: readonly unknown[], who: Viewer | undefined) => void } = {};
export const scopeOf = (tx: Tx) => scopes.get(tx);

export type Db = {
  /** As no team: the tables that belong to none (teams, instances). A team's table read through it is empty. */
  readonly sql: SQL;
  /** One statement as a team; prepared, COMMIT leaves with it too. */
  one<T>(team: string, statement: (tx: Tx) => SQL.Query<T>): Promise<T>;
  /** Several statements as a team, in one transaction. */
  transaction<T>(team: string, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** One statement as no team, as through `sql`, but inside `upFront` on a connection kept for people's requests. */
  plain<T>(statement: (tx: Tx) => SQL.Query<T>): Promise<T>;
  /** Runs `call`, a person's read called `name`, again on each idle kept connection it hasn't run on, so that its statements are prepared there before a person waits for them (src/kept_connections.ts). */
  warm(name: string, call: () => Promise<unknown>): void;
  /** One statement (or `begin`) as no team, on the liveness connection: the instance's row and its leases, nothing else. */
  live<T>(statement: (sql: SQL) => PromiseLike<T>): Promise<T>;
  close(): Promise<void>;
};

/** How long a statement on the liveness connection may wait for its answer: two beats, so the fence has two more tries
 * on a new connection before it lets the teams go. A renewal takes a few ms when the database is well. */
export const LIVE_TIMEOUT_MS = 2 * BEAT_MS;
/** How long opening the liveness connection may take before the statement goes through the shared pool instead. */
const LIVE_CONNECT_SECONDS = 5;
/** Postgres closes a direct connection at 24 hours: the liveness connection is replaced before that, between statements. */
const LIVE_LIFETIME_SECONDS = 23 * 60 * 60;

/** The direct URL as the liveness connection takes it: named apart from the LISTEN one in pg_stat_activity. */
function liveUrl(direct: string): string {
  const url = new URL(direct);
  url.searchParams.set("application_name", `${url.searchParams.get("application_name") ?? "fleetd"} live`);
  return url.href;
}

/** The liveness connection couldn't be opened, so its statement never ran: the shared pool may run it instead. */
function unopened(error: unknown): boolean {
  const { code, errno } = (error ?? {}) as { code?: string; errno?: string };
  // too_many_connections, cannot_connect_now (starting up, or a failover).
  return code === "ERR_POSTGRES_CONNECTION_REFUSED" || code === "ERR_POSTGRES_CONNECTION_FAILED" || code === "ERR_POSTGRES_CONNECTION_TIMEOUT" || errno === "53300" || errno === "57P03";
}

/** A turn to wait for before a transaction opens; one that ends gives it back. */
export type Turn = <T>(open: () => Promise<T>) => Promise<T>;
const turns = new AsyncLocalStorage<Turn>();

/**
 * Runs `work` with every transaction it opens, however deep in its awaits, waiting for `turn` first: a machine's lead
 * call takes its turns this way (src/link/socket.ts). A transaction opened inside one that holds its turn is not held
 * up again, so a nested one can't wait on its own parent.
 */
export const inTurns = <T>(turn: Turn, work: () => Promise<T>): Promise<T> => turns.run(turn, work);

function turned<T>(open: () => Promise<T>): Promise<T> {
  const turn = turns.getStore();
  return turn ? turn(() => turns.exit(open)) : open();
}

/** How often a transaction is run in all when it loses a deadlock or a serialization, inside `triedAgain`. */
export const CONFLICT_TRIES = 3;
const again = new AsyncLocalStorage<true>();

/**
 * Runs `work` with every transaction it opens, however deep in its awaits, run again when the database ended it for
 * another's sake (`conflicted`): a machine's lead call, which nothing else tries again (src/leads/calls.ts); a job has its
 * own next try (src/jobs.ts). Only that transaction runs again, never the call around it: what the call committed before
 * and what it asked a machine stand, and are not done twice. The lost try left nothing behind, as a transaction does
 * nothing outside the database before it commits (`afterCommit`).
 */
export const triedAgain = <T>(work: () => Promise<T>): Promise<T> => again.run(true, work);

async function tried<T>(open: () => Promise<T>, site: Error): Promise<T> {
  const tries = again.getStore() ? CONFLICT_TRIES : 1;
  for (let n = 1; ; n++) {
    try {
      return await open();
    } catch (error) {
      if (n >= tries || !conflicted(error)) throw error;
      console.warn(`db: a transaction lost to another (${failure(error)}) and runs again, opened at ${openedAt(site)}`);
      await Bun.sleep(n * 50 + Math.random() * 50);
    }
  }
}

/**
 * A transaction that sends nothing for this long is ended by Postgres, its connection with it (the pooler opens
 * another): set in each transaction's first statement, so it is the transaction's own and nothing stays on the
 * connection. The pooler shares a few connections among every instance, and one held
 * by a transaction stuck on something outside the database starves every host's work: their leases, their jobs.
 * No transaction waits on a machine or the network on purpose (the vault's delivery asks its nodes with none open,
 * src/vault/deliver.ts): this only ends one that is stuck.
 */
export const IDLE_IN_TRANSACTION_MS = 30_000;
/** A transaction that held its connection for longer says so in the log, with where it was opened and for which job or tool. */
export const HELD_LONG_MS = 2_000;

/** Where a transaction was opened, from the stack taken at its call: the first frames outside this file. */
function openedAt(site: Error): string {
  const frames = (site.stack ?? "").split("\n").slice(1).map((line) => line.trim().replace(/^at /, "")).filter((line) => line && !line.includes("/src/db.ts"));
  return frames.slice(0, 3).map((frame) => frame.replace(/(^|\()[^()]*?\/src\//, "$1src/")).join(" < ") || "unknown";
}

/** What a transaction is run for, for the log: a job of a kind (src/jobs.ts) or a tool call (src/call.ts). */
const runFor = new AsyncLocalStorage<string>();
/** Runs `work` for a job of `kind`: its transactions that hold their connection long say which job they were. */
export const forJob = <T>(kind: string, work: () => T): T => runFor.run(`job ${kind}`, work);
/** Runs `work` for a call of the tool `name`: its transactions that hold their connection long say which tool. */
export const forTool = <T>(name: string, work: () => T): T => runFor.run(`tool ${name}`, work);

/** A transaction opened at `site`, measured by the job or tool it runs for, else by the line that opened it. */
const measured = <T>(site: Error, open: () => T): T => measuring(() => runFor.getStore() ?? (openedAt(site).match(/src\/[^ )]+?:\d+/)?.[0] ?? "unknown"), open);

/**
 * Connections an instance keeps for people's own requests, beside DATABASE_POOL_MAX's (src/config.ts `POOL_MAX`).
 * An app that opens or reconnects asks dozens of things at once: keeping a dedicated pool larger than a handful avoids
 * queuing people's calls behind each other during reconnect bursts.
 */
export const FRONT_MAX = 12;
/** `asked`: in a person's request; `holding`: inside its transaction on a kept connection; `on`: warming that one, for its transactions one after another. */
const front = new AsyncLocalStorage<"asked" | "holding" | { on: Tx; busy: boolean }>();
/** Runs `work` as a person's own request: its transactions, however deep in its awaits, take the kept connections. */
export const upFront = <T>(work: () => T): T => front.run("asked", work);
/** Whether this runs in a person's own request, from an app that hears the team's events. */
export const isUpFront = (): boolean => front.getStore() !== undefined;
/** Starts `work` as none of the caller's, as `afterCommit` runs its own: no person waits on it, so it takes the shared pool, and nobody is looking until it names someone. */
export const apart = <T>(work: () => T): T => viewing(undefined, () => again.exit(() => turns.exit(() => front.exit(work))));

/**
 * How many transactions named no viewer, by where they come from: the job or tool they ran for, else the lines that
 * opened them. In this process, since its start.
 */
const unnamed = new Map<string, number>();
const count = (from: string) => void unnamed.set(from, (unnamed.get(from) ?? 0) + 1);
export const unnamedViewers = (): ReadonlyMap<string, number> => unnamed;
/** The same as one line for the log, the most first; undefined with none. */
export function unnamedLine(most = 40): string | undefined {
  if (unnamed.size === 0) return undefined;
  const from = [...unnamed].sort((a, b) => b[1] - a[1]);
  const shown = from.slice(0, most).map(([where, n]) => `${where} ${n}`).join("; ");
  return `db: ${from.reduce((sum, [, n]) => sum + n, 0)} transactions named no viewer since the start, from ${from.length} places: ${shown}${from.length > most ? "; …" : ""}`;
}

/** The start of a team's fence's key (its text, for hashtextextended): this, then the team's id. */
export const FENCE = "fleetd.team ";
/** The advisory lock every transaction of `team` holds shared and its delete alone, as hashtextextended's text. */
export const fence = (team: string) => `${FENCE}${team}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isUuid = (text: string) => UUID.test(text);

/** What runs once the transaction on a connection has committed (`afterCommit`), with its Db and team. */
const commits = new WeakMap<Tx, ((db: Db, team: string) => void)[]>();

/**
 * Runs `fn` once the team's transaction on `tx` has committed, on this instance, never when it rolls back. It runs
 * before the transaction's caller goes on, so it must not wait: it starts what it needs and returns. What it starts is
 * none of the caller's: outside a person's request (`upFront`) and a lead call's turns and tries (`inTurns`,
 * `triedAgain`), so a job it starts takes the shared pool, never the connections kept for people, and only its own tries.
 */
/**
 * A transaction's independent reads sent together: each goes on the wire without waiting for the others' answers, so
 * they share round trips, as `withRepos` sends a project's. Every one ends before this answers or throws: one that
 * fails never leaves another still sending on a connection given back. None may hold a savepoint, which would take in
 * the others' statements.
 */
export async function together<T extends readonly unknown[]>(...reads: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
  const settled = await Promise.allSettled(reads);
  const failed = settled.find((s) => s.status === "rejected");
  if (failed) throw failed.reason;
  return settled.map((s) => (s as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

export function afterCommit(tx: Tx, fn: (db: Db, team: string) => void): void {
  const fns = commits.get(tx);
  if (fns) fns.push(fn);
  else commits.set(tx, [fn]);
}

/**
 * A reserved connection whose statements each have an answer to a failure, so the connection's end can't leave one
 * unhandled: Bun fails every statement made on a connection that ends while it is reserved (a database that drops it
 * mid-transaction), a fragment too (`tx\`a = ${x}\`` put into another statement), which nothing
 * ever awaits. Unhandled, that rejection ends the process (src/backstop.ts keeps a serving one up; a test file fails on
 * it). Whoever awaits a statement still gets its error. Promise.prototype.then, not the statement's own, which would
 * send it. `tx.unsafe(...)` makes its statement through the connection's property, not by calling it, so it is
 * answered (and timed) there too. `who`: whom the transaction is for, for `watched`.
 */
function answered(tx: Tx, who?: Viewer): Tx {
  const made = (query: unknown, args: readonly unknown[]) => {
    watched.statement?.(query, args, who);
    return statement(query, args);
  };
  return new Proxy(tx, {
    apply(target, self, args) {
      return made(Reflect.apply(target, self, args), args);
    },
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (prop !== "unsafe" || typeof value !== "function") return value;
      return function (this: unknown, ...args: unknown[]) {
        return made(Reflect.apply(value, this, args), args);
      };
    },
  });
}

/** A client whose statements are of no team, each on its own: measured for the traffic's counts as a team's are. */
const plainly = (sql: SQL): SQL => {
  const one = (make: () => unknown, args: readonly unknown[]) =>
    measured(new Error(), () => {
      const made = make();
      if (made instanceof Promise) carried(made, args);
      return made;
    });
  return new Proxy(sql, {
    apply: (target, self, args) => one(() => Reflect.apply(target, self, args), args),
    get(target, prop) {
      if (prop === "unsafe") return (...args: Parameters<SQL["unsafe"]>) => one(() => target.unsafe(...args), args);
      if (prop === "begin") {
        return (...args: [...options: string[], work: (tx: Tx) => unknown]) => {
          const work = args.pop() as (tx: Tx) => unknown;
          return measured(new Error(), () => Reflect.apply(target.begin, target, [...args, (tx: Tx) => work(answered(tx))]));
        };
      }
      return Reflect.get(target, prop, target);
    },
  });
};

/** A statement just made from `args`: answered, measured for the traffic's counts (src/db_traffic.ts), and when a call is being timed, one of its steps from now until it is answered. */
function statement<T>(made: T, args: readonly unknown[]): T {
  if (made instanceof Promise) {
    carried(made, args);
    const trace = currentTrace();
    if (trace) {
      const start = trace.now();
      const done = () => trace.add("db", "statement", start, trace.now());
      Promise.prototype.then.call(made, done, done);
    } else Promise.prototype.then.call(made, undefined, () => {});
  }
  return made;
}

/** `direct`: Postgres itself, for the liveness connection; without it (a measuring probe's), `live` takes the shared pool. */
/** `liveTimeoutMs`: LIVE_TIMEOUT_MS unless a test's. */
export function connect(
  url: string,
  options: { clock?: { now(): number }; max: number; prepare: boolean; direct?: string; keptTimes?: { pingMs: number; staleMs: number }; idleInTransactionMs?: number; heldLongMs?: number; liveTimeoutMs?: number },
): Db {
  const { prepare, idleInTransactionMs = IDLE_IN_TRANSACTION_MS, heldLongMs = HELD_LONG_MS, liveTimeoutMs = LIVE_TIMEOUT_MS } = options;
  const sql = new SQL({ url, max: options.max, prepare });
  const kept = new KeptConnections((closed) => new SQL({ url, max: 1, prepare, onclose: closed }), FRONT_MAX, options.keptTimes);
  const direct = options.direct;
  const opened = (at: string) =>
    new SQL({
      url: liveUrl(at),
      max: 1,
      connectionTimeout: LIVE_CONNECT_SECONDS,
      maxLifetime: LIVE_LIFETIME_SECONDS,
      // Its statements and its transactions (an instance's enlisting) end on the server as they do here.
      connection: { statement_timeout: liveTimeoutMs, idle_in_transaction_session_timeout: liveTimeoutMs },
    });
  let own = direct ? opened(direct) : undefined;
  /** Whether the last statement on `own` went through the shared pool instead: said once each time it changes. */
  let pooled = false;

  /** A connection of its own until `release`: a kept one for a person's request, and whether it is. */
  async function reserve(who: Viewer | undefined): Promise<{ tx: Tx; held: boolean; release: () => void }> {
    const at = front.getStore();
    if (typeof at === "object" && !at.busy) {
      at.busy = true;
      return { tx: answered(at.on, who), held: true, release: () => void (at.busy = false) };
    }
    if (at === "asked") {
      const { tx, release } = await step("dbQueue", "kept connection", () => kept.reserve());
      return { tx: answered(tx, who), held: true, release };
    }
    const tx = await step("dbQueue", "connection", () => sql.reserve());
    return { tx: answered(tx, who), held: false, release: () => tx.release() };
  }

  async function as<T>(team: string, who: Viewer | undefined, run: (tx: Tx) => PromiseLike<T>, single: boolean, site: Error): Promise<T> {
    if (!isUuid(team)) throw new Error("not a team's id");
    const job = runFor.getStore();
    if (!who) count(job ?? openedAt(site));
    const looks = viewerText(who);
    const { tx, held, release } = await reserve(who);
    scopes.set(tx, { db, team });
    if (options.clock) clocks.set(tx, options.clock);
    const work = held ? (t: Tx) => front.run("holding", () => run(t)) : run;
    const began = performance.now();
    try {
      if (!prepare) {
        const quoted = looks === null ? "null" : `'${looks.replaceAll("'", "''")}'`;
        await tx.unsafe(`BEGIN; select pg_advisory_xact_lock_shared(hashtextextended('${fence(team)}', 0)), set_config('fleetd.hidden', fleetd_hidden_keep(set_config('fleetd.team', '${team}', true)::uuid, ${quoted}::jsonb), true), set_config('idle_in_transaction_session_timeout', '${idleInTransactionMs}', true)`).simple();
        const result = await work(tx);
        await tx.unsafe("COMMIT");
        committed(tx, team);
        return result;
      }
      // The team is set where `fleetd_hidden_keep` takes it, so before that reads the team's rows.
      // Started in this order and not awaited one by one: they are on the wire before the first answer.
      const sent: PromiseLike<unknown>[] = [
        tx`BEGIN`.execute(),
        tx`select pg_advisory_xact_lock_shared(hashtextextended(${fence(team)}, 0)), set_config('fleetd.hidden', fleetd_hidden_keep(set_config('fleetd.team', ${team}, true)::uuid, ${looks}::text::jsonb), true), set_config('idle_in_transaction_session_timeout', ${String(idleInTransactionMs)}, true)`.execute(),
      ];
      sent.push(single ? (work(tx) as SQL.Query<T>).execute() : work(tx));
      if (single) sent.push(tx`COMMIT`.execute());
      const results = await Promise.allSettled(sent);
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
      if (!single) await tx`COMMIT`;
      committed(tx, team);
      return (results[2] as PromiseFulfilledResult<T>).value;
    } catch (error) {
      // A failed statement leaves the transaction aborted or, cut off before COMMIT, open: never hand that back.
      await tx.unsafe("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      commits.delete(tx);
      scopes.delete(tx);
      release();
      const took = performance.now() - began;
      if (took > heldLongMs) console.warn(`db: a transaction of team ${team} held its connection for ${(took / 1000).toFixed(1)} s, opened at ${openedAt(site)}${job ? `, for ${job}` : ""}`);
    }
  }

  function committed(tx: Tx, team: string): void {
    const fns = commits.get(tx);
    commits.delete(tx);
    for (const fn of fns ?? []) {
      try {
        apart(() => fn(db, team));
      } catch (error) {
        console.error(`after a commit: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  const db: Db = {
    sql: plainly(sql),
    // The call's stack and its viewer are taken here, before any turn: whoever gives the turn may run for another, and the
    // work and what it opens are the opener's.
    one: (team, statement) => {
      const site = new Error();
      const who = viewer();
      return measured(site, () => tried(() => turned(() => viewing(who, () => as(team, who, statement, true, site))), site));
    },
    transaction: (team, work) => {
      const site = new Error();
      const who = viewer();
      return measured(site, () => tried(() => turned(() => viewing(who, () => as(team, who, work, false, site))), site));
    },
    async plain(statement) {
      const site = new Error();
      const { tx, release } = await reserve(undefined);
      try {
        return await measured(site, () => statement(tx));
      } finally {
        release();
      }
    },
    warm(name, call) {
      const who = viewer();
      if (prepare) turns.exit(() => kept.warm(name, (on) => viewing(who, () => front.run({ on, busy: false }, call))));
    },
    async live(statement) {
      if (!own || !direct) return await statement(plainly(sql));
      const on = own;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // Every statement queued behind it fails with it; the next one opens a new connection.
          if (own === on) {
            own = opened(direct);
            void on.close({ timeout: 0 }).catch(() => {});
            console.warn(`db: the liveness connection didn't answer within ${liveTimeoutMs / 1000} s, so it is closed and the next statement opens a new one`);
          }
          reject(new Error(`the liveness connection didn't answer within ${liveTimeoutMs / 1000} s`));
        }, liveTimeoutMs);
      });
      try {
        const result = await Promise.race([statement(plainly(on)), late]).finally(() => clearTimeout(timer));
        if (pooled) console.info("db: the liveness connection is open again");
        pooled = false;
        return result;
      } catch (error) {
        if (!unopened(error)) throw error;
        if (!pooled) console.warn(`db: the liveness connection couldn't be opened, so the instance's row and leases go through the shared pool: ${error instanceof Error ? error.message : String(error)}`);
        pooled = true;
        return await statement(plainly(sql));
      }
    },
    close: async () => {
      await Promise.all([sql.close(), kept.close(), own?.close()]);
    },
  };
  return db;
}

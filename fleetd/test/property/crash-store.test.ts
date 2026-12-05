// Crash at any step of the node's store: a session's changes (a message sent, a step of its turn, the turn ending)
// made through SessionService.update, the node dying at its k-th write, for every k of the run. Then it starts again
// and what was cut is done again, as the hub sends a message again and the turn's events come again. What the store
// holds after the crash is the state before the change it cut or after it, never part of it. The end is what the run
// without a crash leaves.
import { afterAll, beforeAll, expect, jest, test } from "bun:test";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import fc from "fast-check";
import { type SessionConfig, SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { crashable } from "./crash-db.ts";
import { checkAsync } from "./fc.ts";

const SID = "lead-1";
const START = Date.parse("2026-11-08T10:00:00Z");

let service: SessionService;
let raw: Database;
const home = tempHome();

// One node for the whole file, its store's connection wrapped so it can die (crash-db.ts). Opening a store costs more
// than a run: a restart wraps the same connection again, which holds just what the file does, the transaction a
// crash cut rolled back.
beforeAll(async () => {
  const config: SessionConfig = {
    home: join(home.dir, "node"),
    claudeEnv: join(home.dir, "claude.env"),
    baseEnv: { HOME: home.dir, PATH: process.env.PATH ?? "/usr/bin:/bin", BUN_BIN: process.execPath },
    claudeBin: "/bin/true",
    fleetd: ["/bin/true"],
    retryScheduleMs: [50],
    idleReapMs: 60_000,
  };
  service = await SessionService.start(config);
  raw = service.store.db;
  raw.run("PRAGMA synchronous = OFF");
});
afterAll(async () => {
  (service.store as { db: Database }).db = raw;
  await service.stopAll();
  home.done();
});

/** A change to the session, named so that doing it again after it was made changes nothing. */
type Op = { k: "send"; runId: string; text: string } | { k: "step"; runId: string; itemId: string } | { k: "end"; runId: string };

const active = (status: string) => status === "queued" || status === "starting" || status === "running";

/** The change, as the node makes it (sessions/index.ts: #recordRun, a step's item, a run's end). */
function apply(op: Op): void {
  service.update(SID, (c) => {
    const run = c.runs.find((r) => r.id === op.runId);
    if (op.k === "send") {
      if (run) return;
      const queued = c.runs.some((r) => active(r.status));
      c.runs.push({ id: op.runId, status: queued ? "queued" : "starting", ordinal: c.runs.length + 1, queuedAt: c.at });
      service.store.putMessage(SID, { id: op.runId, runId: op.runId, role: "user", text: op.text, createdAt: c.at });
      return;
    }
    if (!run || !active(run.status)) return;
    if (op.k === "step") {
      if (service.store.item(SID, op.itemId)) return;
      run.status = "running";
      run.startedAt ??= c.at;
      service.store.putItem(SID, { id: op.itemId, runId: op.runId, status: "completed", title: "ls", startedAt: c.at, updatedAt: c.at, kind: { type: "command", command: "ls" } } as never);
      return;
    }
    run.status = "completed";
    run.endedAt = c.at;
    service.store.putMessage(SID, { id: `${op.runId}-answer`, runId: op.runId, role: "assistant", text: "done", createdAt: c.at });
    const next = c.runs.find((r) => r.status === "queued");
    if (next) next.status = "starting";
  });
}

/** The session's rows, as the store holds them. */
function state(): string {
  const rows = (sql: string) => raw.query(sql).all();
  return JSON.stringify({
    session: rows("SELECT summary, local FROM sessions"),
    runs: rows("SELECT id, ordinal, json FROM runs ORDER BY ordinal"),
    messages: rows("SELECT * FROM messages ORDER BY rowid"),
    items: rows("SELECT * FROM items ORDER BY rowid"),
  });
}

/** A fresh session on an empty store, on the fixed clock. */
function begin(): void {
  for (const table of ["sessions", "runs", "messages", "items", "machine_events", "sqlite_sequence"]) raw.run(`DELETE FROM ${table}`);
  jest.setSystemTime(START);
  const at = new Date(START).toISOString();
  service.store.commit(
    {
      summary: { sessionId: SID, projectId: "p1", title: "lead", status: "idle", model: "claude-opus-5-5", effort: "medium", runtimeMode: "full-access", createdAt: at, updatedAt: at },
      local: { cwd: "/srv/shop" },
    } as never,
    [],
    false,
  );
}

/** The run, the node dying at write `at` (undefined: never): the states the store passed through, its end. */
function storeRun(ops: Op[], at: number | undefined): { states: string[]; cut?: { op: number; held: string }; end: string; writes: number } {
  begin();
  const wrapped = crashable(raw);
  (service.store as { db: Database }).db = wrapped.conn;
  wrapped.crash.arm(at);
  const states = [state()];
  let cut: { op: number; held: string } | undefined;
  try {
    for (let i = 0; i < ops.length; i++) {
      jest.advanceTimersByTime(1000);
      try {
        apply(ops[i]!);
      } catch (error) {
        // What a dead node's call does after the crash is nothing anyone sees.
        if (!wrapped.crash.dead) throw error;
      }
      if (wrapped.crash.dead && !cut) {
        // It died in this change: what the file holds, then the node again, the change made again.
        cut = { op: i, held: state() };
        (service.store as { db: Database }).db = raw;
        apply(ops[i]!);
      }
      states.push(state());
    }
    return { states, ...(cut ? { cut } : {}), end: state(), writes: wrapped.crash.writes };
  } finally {
    (service.store as { db: Database }).db = raw;
  }
}

/** Sends, steps and ends, each naming the run it is for as the node would see it then. */
const ops = fc.array(fc.constantFrom("send", "send", "step", "end"), { minLength: 1, maxLength: 7 }).map((kinds) => {
  const out: Op[] = [];
  const open: string[] = [];
  let n = 0;
  for (const k of kinds) {
    if (k === "send") {
      const runId = `r${++n}`;
      open.push(runId);
      out.push({ k, runId, text: `hello ${n}` });
    } else if (open[0]) {
      out.push(k === "step" ? { k, runId: open[0], itemId: `i${++n}` } : { k, runId: open[0] });
      if (k === "end") open.shift();
    }
  }
  return out;
});

/** Runs `ops` once whole, then once dying at each of its writes: each must pass through whole states and end alike. */
export function crashEveryWrite(list: Op[]): void {
  const whole = storeRun(list, undefined);
  for (let k = 1; k <= whole.writes; k++) {
    const run = storeRun(list, k);
    if (!run.cut) throw new Error(`write ${k} of ${whole.writes} never came`);
    const { op, held } = run.cut;
    if (held !== whole.states[op] && held !== whole.states[op + 1])
      throw new Error(`dying at write ${k} (in ${JSON.stringify(list[op])}) left part of it: ${held}\n  before it: ${whole.states[op]}\n  after it: ${whole.states[op + 1]}`);
    if (run.end !== whole.end) throw new Error(`dying at write ${k} (in ${JSON.stringify(list[op])}) ended ${run.end}\n  not ${whole.end}`);
  }
}

test("the node's store, dying at any write of a session's change, holds all of it or none, and ends alike", async () => {
  jest.useFakeTimers({ now: START });
  try {
    await checkAsync(
      fc.asyncProperty(ops, async (list) => crashEveryWrite(list)),
      { runs: 60, includeErrorInReport: true },
    );
  } finally {
    jest.useRealTimers();
  }
  expect(true).toBe(true);
}, 10 * 60_000);

test("a message sent to a session lands with its run, or not at all", () => {
  // Its counterexample: the message was stored before the session and its runs were, outside their transaction; a
  // node dying between them kept a message no run had.
  jest.useFakeTimers({ now: START });
  try {
    crashEveryWrite([{ k: "send", runId: "r1", text: "hello 1" }]);
  } finally {
    jest.useRealTimers();
  }
});

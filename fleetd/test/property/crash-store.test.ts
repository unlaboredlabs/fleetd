// Crash at any step of the node's store: a session's changes (a message sent, a step of its turn, the turn ending)
// made through SessionService.update, the node dying with any number of its transactions stored. What the file holds
// then is the node's state before one of those changes or after it, never part of it, row numbers included; stored
// whole, it is just what the node had in memory.
import { afterAll, beforeAll, expect, jest, spyOn, test } from "bun:test";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import fc from "fast-check";
import { SCHEMA, type Write, writes } from "../../src/node/sessions/disk-ops.ts";
import { type SessionConfig, SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { checkAsync } from "./fc.ts";

const SID = "lead-1";
const START = Date.parse("2026-11-08T10:00:00Z");

let service: SessionService;
/** The transactions handed to the file since `begin`. */
let handed: Write[][] = [];
const home = tempHome();

// One node for the whole file: a crash is what a file with only the first of its transactions holds.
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
  spyOn(service.store.disk, "write").mockImplementation((batch) => void handed.push(batch));
});
afterAll(async () => {
  await service.stopAll();
  home.done();
});

/** A change to the session. */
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

/** The session's rows in a database, row numbers included. */
function state(db: Database): string {
  const rows = (sql: string) => db.query(sql).all();
  return JSON.stringify({
    session: rows("SELECT summary, local FROM sessions"),
    runs: rows("SELECT id, ordinal, json FROM runs ORDER BY ordinal"),
    messages: rows("SELECT * FROM messages ORDER BY rid"),
    items: rows("SELECT * FROM items ORDER BY rid"),
  });
}

/** A fresh session on an empty store, on the fixed clock. */
function begin(): void {
  for (const table of ["sessions", "runs", "messages", "items", "sqlite_sequence"]) service.store.db.run(`DELETE FROM ${table}`);
  handed = [];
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

/** Runs `ops`, then stores what they handed over one transaction at a time: the file is after each as the node was
 * between two of them. */
export function crashAfterEach(list: Op[]): void {
  begin();
  const states = [state(service.store.db)];
  for (const op of list) {
    jest.advanceTimersByTime(1000);
    apply(op);
    states.push(state(service.store.db));
  }
  const file = new Database(":memory:", { strict: true });
  file.run(SCHEMA);
  let at = 0;
  for (const [n, batch] of handed.entries()) {
    file.transaction(() => {
      for (const write of batch)
        if (Array.isArray(write)) file.query(write[0]).run(...write[1]);
        else (writes[write.op] as (db: Database, ...args: unknown[]) => void)(file, ...write.args);
    })();
    const held = state(file);
    const next = states.indexOf(held, at);
    if (next < 0) throw new Error(`dying after ${n + 1} of ${handed.length} transactions left part of a change: ${held}\n  after ${states[at]}`);
    at = next;
  }
  expect(state(file)).toBe(states.at(-1)!);
  file.close();
}

test("the node's store, dying at any moment, holds all of a session's change or none, in order", async () => {
  jest.useFakeTimers({ now: START });
  try {
    await checkAsync(
      fc.asyncProperty(ops, async (list) => crashAfterEach(list)),
      { runs: 1, includeErrorInReport: true },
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
    crashAfterEach([{ k: "send", runId: "r1", text: "hello 1" }]);
  } finally {
    jest.useRealTimers();
  }
});

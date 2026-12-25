// `<node home>/sessions.sqlite`: the node's projects, sessions, runs, messages, items and machine event log. Contract
// types are stored as JSON next to the few columns queries need.
//
// The node works on a copy in its memory, of the same schema: what it changes there goes to the file in order, one
// transaction there for one here, on another thread (./disk.ts). A disk so busy that a page takes seconds then holds up
// no agent. The copy has what is at work: every project, and the sessions in use with their runs and newest messages
// and steps; `load` brings another session in, `unload` lets go of those done with, and the reads of what is only in
// the file (`window`, `newest`, `eventsAfter`, …) are asked for and awaited. What rests on a change leaves the node only
// once the file has it (`saved`).
import { Database } from "bun:sqlite";
import type { ClaudeAccount } from "../../shared/contracts.ts";
import type { GitTools } from "../../shared/git_agent.ts";
import type { SessionConnection } from "../../shared/connections.ts";
import type { AskingServer } from "../../shared/sessions.ts";
import type { Plan } from "../worktree/setup.ts";
import type { BenchState } from "./bench.ts";
import { Disk } from "./disk.ts";
import { ASKED_NOW, IN_MEMORY, type Kept, reads, SCHEMA, SHOWN_MESSAGES, SPANS_KEPT, TURN_HISTORY, UNSETTLED, type Value, type Write } from "./disk-ops.ts";
import type { Track } from "./steers.ts";
import type { MachineEvent, MachineEventFrame, ProjectInfo, RunInfo, SessionRole, SessionSummary, ThreadItem, ThreadMessage, WindowEntry, PendingPermission } from "./types.ts";

/** How many machine events are kept for `subscribe{after}`; an older cursor gets a snapshot. */
export const EVENTS_KEPT = 10_000;
/** How far a node's first event is numbered past the newest in the file: more than a computer that loses its power can
 * lose of what was told since the disk last had all, so no number is ever given to two events. */
const SEQ_GAP = 1_000_000;
export { SPANS_KEPT, SPANS_KEPT_MS } from "./disk-ops.ts";

/** A session's steps (`items`: tool calls and their outputs) are kept this long after they last changed; its
 * messages, the chat itself, and the steps of a session at work now are kept whatever their age. */
export const ITEMS_KEPT_MS = 30 * 24 * 3600 * 1000;
/** A session unchanged this long has its prompt kept with the others' (`pruneSessions`). */
export const PROMPT_OWN_MS = 24 * 3600 * 1000;
/** Sessions read at once by `sessions` and `summaries`, so no other call waits long on it. */
const SESSIONS_BATCH = 32;
/** Session ids per read as a starting node lists them. */
const IDS_BATCH = 500;
/** Rows the prunes change in one transaction: whatever the node stores meanwhile waits for those under way. */
const PRUNED_AT_ONCE = 25;

/** What the node keeps about a session beyond its summary: everything a respawn needs to resume it in place. Fields
 * this port doesn't use (an MCP role, skills, a Claude account) are kept as the Rust node wrote them. */
export type SessionLocal = {
  gitTools?: GitTools;
  bench?: BenchState;
  cwd: string;
  addDirs: string[];
  configDir: string;
  workspaceRoot: string;
  baseRef?: string;
  branch?: string;
  stopAutoPush?: boolean;
  pushedHead?: string;
  pushedBranch?: string;
  restoreBranch?: string;
  started: boolean;
  pid?: number;
  pidStart?: string;
  /** What the process under way runs on, where known (sessions `paidOf`), kept for a node that adopts it. */
  paid?: "key" | "plan";
  allowedTools?: string[];
  disallowedTools?: string[];
  allowedOnly?: boolean;
  /** Connections to ask about: a lead's `SessionLaunch.asking`, or a kept session's exact launch servers. */
  asking?: AskingServer[];
  role?: SessionRole;
  usageBotId?: string;
  orderId?: string;
  /** `SessionLaunch.repoAccess`: it reads its order's variables as an agent that only reads or reviews does. */
  repoAccess?: "read";
  /** The hosted provider the hub's slot board placed its next start in (node/place/hosted.ts); absent: this machine. */
  hosted?: string;
  size?: { cpu: number; memGb: number };
  setup?: Plan;
  setupPending?: boolean;
  /** SessionLaunch.desktopStart: run on the Linux desktop its agent opens on this machine. */
  desktopStart?: string;
  /** The messages of runs whose claude never started because their hosted box didn't come up (the brief, a lead's
   * message), and the prompt of a launch started ahead of its first turn: they go to claude ahead of the next message
   * it gets. */
  unsent?: string[];
  /** Dispatch IDs of the messages in unsent, excluding startup instructions. Null means missing provenance. */
  unsentRunIds?: string[] | null;
  /** A recovery run's combined input, until the host starts it. Never replay a started prompt. */
  carriedInputs?: { runId: string; text: string }[];
  /** Sends still waiting to steer. A replacement process must not retry these behind plain wakes. */
  queuedSteers?: string[];
  leadGroups?: [runId: string, group: string][];
  /** The account each run still under way was sent for (`send.claudeAccount`, `send.modelAccount`), and whether its
   * plan may go on on the workspace's key (`send.keyFallback`): a held one waits for its process. */
  runAccounts?: [runId: string, account: ClaudeAccount, keyFallback?: true][];
  /** A session on Antigravity or Codex moved to another account (`send.modelAccount`): its next start opens a new
   * conversation, with a note and the brief, as its conversation stayed with the account it ran on. */
  newConversation?: true;
  legacyWaiting?: { ids: string[]; passes: number; startRetries?: string[] };
  /** Stop acknowledged by the host but not yet reflected in the interrupted run's outcome. */
  stoppedFor?: { run: string; next: string };
  /** Tagged inputs still waiting for a receipt, including riders. */
  steerTracks?: Track[];
  /** Fresh host uuid → original run id for active retries, including when a new node adopts this host. */
  retryAliases?: [uuid: string, runId: string, attempt?: number][];
  stoppedRetryIds?: string[];
  /** The run writing host text, independent of other runs waiting out retry delays. */
  pumpRunId?: string;
  /** Scheduled network retries not yet handed to the host. */
  retryWaits?: { runId: string; atMs: number; attempt: number; unread: boolean }[];
  profile?: string;
  exactReview?: true;
  exactModel?: true;
  fast?: boolean;
  /** OpenAI's Ultrafast service tier (`fast` is set too, as the launch carries it). */
  ultrafast?: boolean;
  systemPrompt?: string;
  /** The added endpoint the session runs on, as it was launched. */
  connection?: SessionConnection;
  queuedPrompts?: PendingPermission[];
  /** The Monitors the agent armed, until it has been told each ended: `ended` once claude's watch of it is over (its
   * notice is queued, or its claude went) and only a turn that starts or completes after that tells the agent.
   * `command`: not a Monitor but a command claude runs in the background, whose end claude tells the same way. */
  monitors?: { id: string; description?: string; untilMs: number; ended?: true; command?: true; waitForExit?: true; host?: true }[];
  /** The session whose scratch dir ($TMPDIR) it uses: the earliest of the sessions it took over (a task restarted
   * fresh), so the task goes on with the files it kept there. Absent: its own. */
  scratchOf?: string;
  /** True once the hub stopped this session because its task moved to a newer threadRef: the node refuses to run or push it. */
  superseded?: boolean;
  [more: string]: unknown;
};

/** Lets the event loop's waiting work (the link's frames and timers) go first. */
export const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

export type SessionRow = { summary: SessionSummary; local: SessionLocal };

/** The event's JSON as serde writes an internally tagged enum: its tag first, then its fields. */
const eventJson = (event: MachineEvent) => JSON.stringify(event);

/** The ids of a loaded session's messages and steps that are only in the file. */
type Older = { messages: Set<string>; items: Set<string> };

/** Where the clean-up of folders (../storage.ts) and the checkouts still to verify (./bench.ts) keep their records. */
export type Ledger = {
  query: Database["query"];
  run(sql: string, params?: Value[]): unknown;
  transaction<R>(fn: () => R): () => R;
  /** What setup's files were at a worktree, and gives room back to the disk: only in the file. */
  outputs(root: string): Promise<Uint8Array<ArrayBuffer> | undefined>;
  keepOutputs(root: string, files: Uint8Array<ArrayBuffer>): void;
  shrink(): void;
};

export class NodeStore {
  /** What is at work, in memory. */
  readonly db = new Database(":memory:", { strict: true });
  /** What the transaction under way changed so far, for the file. */
  readonly #log: Write[] = [];
  /** The newest machine event's seq. */
  #seq = 0;
  /** That as the store was opened. */
  #openedSeq = 0;
  #closed = false;
  /** The sessions only the file has; while `#listing`, those found so far. */
  readonly #away = new Set<string>();
  /** The sessions deleted while `#listing`, which may still find them in the file. */
  readonly #forgotten = new Set<string>();
  /** Reading which sessions the file has, which a node doesn't wait for as it starts: many seconds' work on a busy disk. */
  #listing: Promise<void> | undefined;
  readonly #loading = new Map<string, Promise<void>>();
  readonly #older = new Map<string, Older>();
  /** When each loaded session was last asked for. */
  readonly #used = new Map<string, number>();
  /** Reads the node waited for on its own thread, as what they asked for should have been loaded: each may hold it up. */
  misses = 0;
  #file: Database | undefined;
  /** The sessions changed since each `snapshot` under way began. */
  readonly #readers = new Set<Set<string>>();

  private constructor(
    readonly path: string,
    readonly disk: Disk,
    readonly eventsKept: number,
  ) {
    this.db.run(SCHEMA);
  }

  static async open(path: string, eventsKept = EVENTS_KEPT): Promise<NodeStore> {
    const store = new NodeStore(path, await Disk.open(path), eventsKept);
    const { tables, unsettled, seqs } = await store.disk.read("start");
    store.db.transaction(() => {
      for (const [table, rows] of Object.entries(tables))
        for (const row of rows) store.db.query(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
      // A message or step has the same row number here as in the file.
      for (const table of ["messages", "items"] as const) store.db.run("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", [table, seqs[table]]);
    })();
    store.#seq = store.#openedSeq = seqs.machine_events;
    for (const kept of unsettled) store.#take(kept.row[0], kept);
    store.#listing = store.#list().finally(() => {
      store.#listing = undefined;
      store.#forgotten.clear();
    });
    return store;
  }

  async #list(): Promise<void> {
    for (let after = ""; !this.#closed; ) {
      const ids = await this.disk.read("sessionIds", after, IDS_BATCH).catch((error) => {
        if (!this.#closed) console.warn(`${new Date().toISOString()} WARN the node's sessions weren't listed: ${(error as Error).message}`);
      });
      if (this.#closed) return;
      if (!ids) {
        await Bun.sleep(1_000);
        continue;
      }
      for (const id of ids) if (!this.#held(id) && !this.#forgotten.has(id)) this.#away.add(id);
      if (ids.length < IDS_BATCH) return;
      after = ids.at(-1)!;
    }
  }

  /** Stores what is left and closes the file. What is in memory stays readable. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.disk.close();
    this.#file?.close();
    this.#file = undefined;
  }

  /** Runs `fn` as one transaction, here and in the file. It throws, with nothing changed, while the file takes no
   * writes. */
  tx<R>(fn: () => R): R {
    if (!this.db.inTransaction && this.disk.refused) throw this.disk.refused;
    const mark = this.#log.length;
    const seq = this.#seq;
    let out: R;
    try {
      out = this.db.transaction(fn)();
    } catch (error) {
      this.#log.length = mark;
      this.#seq = seq;
      throw error;
    }
    if (!this.db.inTransaction && this.#log.length) this.disk.write(this.#log.splice(0));
    return out;
  }

  /** Runs `fn` once the file has every change made so far, in the order asked; at once when it does. */
  saved(fn: () => void): void {
    this.disk.saved(fn, this.#log.length > 0);
  }

  /** `saved`, awaited. It throws once the node stops without that. */
  flushed(): Promise<void> {
    return new Promise((resolve, reject) => this.disk.saved(resolve, this.#log.length > 0, reject));
  }

  /** A statement run here and in the file. */
  #run(sql: string, params: Value[] = []) {
    return this.tx(() => {
      const done = this.db.query(sql).run(...params);
      this.#log.push([sql, params]);
      return done;
    });
  }

  /** A write only the file gets: what the node never reads back from memory. */
  #keep(...writes: Write[]): void {
    this.tx(() => void this.#log.push(...writes));
  }

  readonly ledger: Ledger = {
    query: ((sql: string) => this.db.query(sql)) as Database["query"],
    run: (sql, params) => this.#run(sql, params),
    transaction: (fn) => () => this.tx(fn),
    outputs: (root) => this.disk.read("outputs", root),
    keepOutputs: (root, files) => this.#keep(["INSERT OR REPLACE INTO storage_outputs VALUES (?, ?)", [root, files]]),
    shrink: () => this.#keep({ op: "shrink", args: [] }),
  };

  #held(id: string): boolean {
    return this.db.query("SELECT 1 FROM sessions WHERE id = ?").get(id) !== null;
  }

  /** Whether only the file has the session, or may have. */
  away(id: unknown): id is string {
    return typeof id === "string" && (this.#away.has(id) || (!!this.#listing && !this.#held(id) && !this.#forgotten.has(id)));
  }

  /** Those of `ids` there is a session of. */
  async known(ids: string[]): Promise<Set<string>> {
    const asked = ids.filter((id) => this.away(id));
    return new Set([...ids.filter((id) => this.#held(id)), ...(asked.length ? await this.disk.read("known", asked) : [])]);
  }

  /** Brings a session into memory, unless it is there or there is none: what asks for it then doesn't wait on the disk. */
  async load(id: string | undefined): Promise<void> {
    if (!this.away(id)) return;
    let loading = this.#loading.get(id);
    if (!loading) {
      loading = this.disk.read("kept", id).then(async (kept) => {
        // Else deleted meanwhile.
        if (this.#loading.get(id) === loading) this.#take(id, kept);
        if (!kept) await this.#listing;
      }).finally(() => this.#loading.get(id) === loading && this.#loading.delete(id));
      this.#loading.set(id, loading);
    }
    await loading;
  }

  /** Whether the session is in memory. One that isn't has nothing under way (`UNSETTLED`). */
  loaded(id: string): boolean {
    return this.#held(id);
  }

  #take(id: string, kept: Kept | undefined): void {
    this.#away.delete(id);
    // Brought in by `#here` meanwhile.
    if (!kept || this.#held(id)) return;
    this.db.transaction(() => {
      this.db.query("INSERT INTO sessions (id, project_id, summary, local) VALUES (?, ?, ?, ?)").run(...kept.row);
      const run = this.db.query("INSERT INTO runs (session_id, id, ordinal, json) VALUES (?, ?, ?, ?)");
      for (const row of kept.runs) run.run(id, ...row);
      for (const table of ["messages", "items"] as const) {
        const put = this.db.query(`INSERT INTO ${table} (rid, session_id, id, json) VALUES (?, ?, ?, ?)`);
        for (const [rid, key, json] of kept[table]) put.run(rid, id, key, json);
      }
    })();
    this.#older.set(id, { messages: new Set(kept.older.messages), items: new Set(kept.older.items) });
    this.#used.set(id, Date.now());
  }

  /** A read of the file on the node's own thread, for what no `load` brought in ahead. Nothing of it waits to be stored. */
  #missed(what: string): Database {
    this.misses++;
    console.warn(`${new Date().toISOString()} WARN the node waited on its database for ${what}`);
    return (this.#file ??= new Database(this.path, { readonly: true, strict: true }));
  }

  /** Has the session in memory before it is read or changed. */
  #here(id: string): void {
    if (this.away(id)) this.#take(id, reads.kept(this.#missed(`session ${id}`), id));
    else this.#used.set(id, Date.now());
  }

  /** Lets go of what nothing needs in memory: sessions with nothing under way that `inUse` doesn't name and nobody asked
   * for since `before`, and of the rest, the ended steps and the messages past the newest IN_MEMORY. */
  unload(inUse: (id: string) => boolean, before: number): void {
    // Else the file lacks some of it.
    if (!this.disk.idle || this.#closed) return;
    for (const { id, idle } of this.db.query<{ id: string; idle: number }, []>(`SELECT id, (${UNSETTLED}) IS NOT TRUE AS idle FROM sessions`).all()) {
      if (idle && !inUse(id) && (this.#used.get(id) ?? 0) < before) {
        for (const table of ["runs", "messages", "items"]) this.db.query(`DELETE FROM ${table} WHERE session_id = ?`).run(id);
        this.db.query("DELETE FROM sessions WHERE id = ?").run(id);
        this.#older.delete(id);
        this.#used.delete(id);
        this.#away.add(id);
        continue;
      }
      for (const table of ["messages", "items"] as const) {
        const gone = this.db
          .query<{ id: string }, [string]>(
            `DELETE FROM ${table} WHERE session_id = ?1 AND rid < (SELECT rid FROM ${table} WHERE session_id = ?1 ORDER BY rid DESC LIMIT 1 OFFSET ${IN_MEMORY - 1})
               AND ${table === "items" ? "json_extract(json, '$.status') <> 'running'" : ASKED_NOW} RETURNING id`,
          )
          .all(id);
        if (!gone.length) continue;
        const older = this.#older.get(id) ?? { messages: new Set(), items: new Set() };
        for (const row of gone) older[table].add(row.id);
        this.#older.set(id, older);
      }
    }
  }

  #append(event: MachineEvent): MachineEventFrame {
    const at = new Date().toISOString();
    this.#seq += this.#seq && this.#seq === this.#openedSeq ? SEQ_GAP : 1;
    const seq = this.#seq;
    this.#keep(["INSERT INTO machine_events (seq, at, json) VALUES (?, ?, ?)", [seq, at, eventJson(event)]]);
    // By count, as the numbers have gaps; now and then, as counting goes through all of them.
    if (seq % Math.ceil(this.eventsKept / 10) === 0)
      this.#keep(["DELETE FROM machine_events WHERE seq <= (SELECT seq FROM machine_events ORDER BY seq DESC LIMIT 1 OFFSET ?)", [this.eventsKept]]);
    return { seq, at, event };
  }

  upsertProject(project: ProjectInfo): MachineEventFrame {
    return this.tx(() => {
      this.#run("INSERT INTO projects (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json", [project.projectId, JSON.stringify(project)]);
      return this.#append({ type: "project_upserted", ...project });
    });
  }

  appendEvent(event: MachineEvent): MachineEventFrame {
    return this.tx(() => this.#append(event));
  }

  /** undefined when there was no such project. */
  removeProject(id: string): MachineEventFrame | undefined {
    return this.tx(() => {
      if (this.#run("DELETE FROM projects WHERE id = ?", [id]).changes === 0) return undefined;
      return this.#append({ type: "project_removed", projectId: id });
    });
  }

  /** Deletes the project's sessions, `ids`, and everything they hold, and their summaries from the machine stream. */
  forgetSessions(projectId: string, ids: string[]): void {
    this.#changed(ids);
    this.tx(() => {
      for (const table of ["runs", "messages", "items", "spans"])
        this.#run(`DELETE FROM ${table} WHERE session_id IN (SELECT id FROM sessions WHERE project_id = ?)`, [projectId]);
      this.#run("DELETE FROM sessions WHERE project_id = ?", [projectId]);
      this.#keep(["DELETE FROM machine_events WHERE json_extract(json, '$.type') = 'session_updated' AND json_extract(json, '$.projectId') = ?", [projectId]]);
    });
    for (const id of ids) {
      if (this.#listing) this.#forgotten.add(id);
      this.#away.delete(id);
      this.#loading.delete(id);
      this.#older.delete(id);
      this.#used.delete(id);
    }
  }

  project(id: string): ProjectInfo | undefined {
    const row = this.db.query<{ json: string }, [string]>("SELECT json FROM projects WHERE id = ?").get(id);
    return row ? (JSON.parse(row.json) as ProjectInfo) : undefined;
  }

  projects(): ProjectInfo[] {
    return this.db.query<{ json: string }, []>("SELECT json FROM projects ORDER BY id").all().map((r) => JSON.parse(r.json) as ProjectInfo);
  }

  session(id: string): SessionRow | undefined {
    this.#here(id);
    const row = this.db.query<{ summary: string; local: string }, [string]>("SELECT summary, local FROM sessions WHERE id = ?").get(id);
    return row ? { summary: JSON.parse(row.summary), local: JSON.parse(row.local) } : undefined;
  }

  /** The sessions a starting node has something to do for (`UNSETTLED`). */
  unsettled(): SessionRow[] {
    return this.db.query<{ summary: string; local: string }, []>(`SELECT summary, local FROM sessions WHERE ${UNSETTLED} ORDER BY rowid`).all()
      .map((r) => ({ summary: JSON.parse(r.summary), local: JSON.parse(r.local) }));
  }

  #changed(ids: string[]): void {
    for (const reader of this.#readers) for (const id of ids) reader.add(id);
  }

  async sessionIds(): Promise<string[]> {
    await this.#listing;
    return [...this.#away, ...this.db.query<{ id: string }, []>("SELECT id FROM sessions").all().map((r) => r.id)];
  }

  /** Every session, or a project's, a few read at a time with the node's other work let in between: one changed
   * meanwhile is as it was when its turn came. Ends early once the store closes. */
  async *sessions(projectId?: string): AsyncGenerator<SessionRow> {
    for await (const row of this.#each(true, projectId)) yield { summary: JSON.parse(row.summary), local: JSON.parse(row.local!) };
  }

  /** Every session's summary, as `sessions`. */
  async *summaries(): AsyncGenerator<SessionSummary> {
    for await (const row of this.#each(false)) yield JSON.parse(row.summary);
  }

  async *#each(local: boolean, projectId?: string) {
    for (let after = 0; !this.#closed; await yieldTurn()) {
      const rows = await this.disk.read("sessions", after, SESSIONS_BATCH, local, projectId ?? null).catch((error) => {
        if (this.#closed) return [];
        throw error;
      });
      yield* rows;
      if (rows.length < SESSIONS_BATCH) return;
      after = rows.at(-1)!.rowid;
    }
  }

  /** The projects and sessions as they are at event `seq`, read as `summaries` does. Undefined once the store closes or
   * nobody has it `wanted` any more. */
  async snapshot(wanted: () => boolean): Promise<{ seq: number; projects: ProjectInfo[]; sessions: SessionSummary[] } | undefined> {
    const changed = new Set<string>();
    this.#readers.add(changed);
    try {
      // What changed before is in the file then, also while the disk is full: `latestSeq` counts it.
      await this.flushed();
      const sessions = new Map<string, SessionSummary>();
      for await (const summary of this.summaries()) {
        if (!wanted()) return undefined;
        sessions.set(summary.sessionId, summary);
      }
      if (this.#closed || !wanted()) return undefined;
      for (const id of changed) {
        const row = this.session(id);
        if (row) sessions.set(id, row.summary);
        else sessions.delete(id);
      }
      return { seq: this.latestSeq(), projects: this.projects(), sessions: [...sessions.values()] };
    } finally {
      this.#readers.delete(changed);
    }
  }

  /** Saves the session and the runs that changed in one transaction; with `announce`, appends its summary to the
   * machine stream and returns that frame. */
  commit(row: SessionRow, runs: RunInfo[], announce: boolean): MachineEventFrame | undefined {
    const id = row.summary.sessionId;
    this.#here(id);
    this.#changed([id]);
    return this.tx(() => {
      this.#run(
        `INSERT INTO sessions (id, project_id, summary, local) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET summary = excluded.summary, local = excluded.local`,
        [id, row.summary.projectId, JSON.stringify(row.summary), JSON.stringify(row.local)],
      );
      for (const run of runs)
        this.#run(
          `INSERT INTO runs (session_id, id, ordinal, json) VALUES (?, ?, ?, ?)
           ON CONFLICT(session_id, id) DO UPDATE SET ordinal = excluded.ordinal, json = excluded.json`,
          [id, run.id, run.ordinal, JSON.stringify(run)],
        );
      return announce ? this.#append({ type: "session_updated", ...row.summary }) : undefined;
    });
  }

  runs(sessionId: string): RunInfo[] {
    this.#here(sessionId);
    return this.db
      .query<{ json: string }, [string]>("SELECT json FROM runs WHERE session_id = ? ORDER BY ordinal")
      .all(sessionId)
      .map((r) => JSON.parse(r.json) as RunInfo);
  }

  turnRuns(sessionId: string, runId: string): RunInfo[] {
    this.#here(sessionId);
    return this.db
      .query<{ json: string }, [string, string, string, string]>(
        `SELECT json FROM runs WHERE rowid IN (
           SELECT rowid FROM runs WHERE session_id = ? AND (${TURN_HISTORY})
           UNION ALL SELECT rowid FROM runs WHERE session_id = ? AND id = ?
           UNION ALL SELECT (SELECT rowid FROM runs WHERE session_id = ? AND json_extract(json, '$.status') = 'completed' ORDER BY ordinal DESC LIMIT 1)
         ) ORDER BY ordinal`,
      )
      .all(sessionId, sessionId, runId, sessionId)
      .map((row) => JSON.parse(row.json) as RunInfo);
  }

  nextOrdinal(sessionId: string): number {
    this.#here(sessionId);
    return this.db.query<{ next: number }, [string]>("SELECT count(*) + 1 AS next FROM runs WHERE session_id = ?").get(sessionId)!.next;
  }

  #put(table: "messages" | "items", sessionId: string, id: string, json: string): void {
    this.#row(table, sessionId, id);
    this.tx(() => {
      const { rid } = this.db
        .query<{ rid: number }, [string, string, string]>(
          `INSERT INTO ${table} (session_id, id, json) VALUES (?, ?, ?) ON CONFLICT(session_id, id) DO UPDATE SET json = excluded.json RETURNING rid`,
        )
        .get(sessionId, id, json)!;
      this.#keep([`INSERT INTO ${table} (rid, session_id, id, json) VALUES (?, ?, ?, ?) ON CONFLICT(session_id, id) DO UPDATE SET json = excluded.json`, [rid, sessionId, id, json]]);
    });
  }

  putMessage(sessionId: string, message: ThreadMessage): void {
    this.#put("messages", sessionId, message.id, JSON.stringify(message));
  }

  putItem(sessionId: string, item: ThreadItem): void {
    this.#put("items", sessionId, item.id, JSON.stringify(item));
  }

  /** A message or step of a session, brought into memory if only the file has it. */
  #row<T>(table: "messages" | "items", sessionId: string, id: string): T | undefined {
    this.#here(sessionId);
    if (this.#older.get(sessionId)?.[table].delete(id)) {
      const kept = reads.row(this.#missed(`an older one of ${table}`), table, sessionId, id);
      if (kept) this.db.query(`INSERT INTO ${table} (rid, session_id, id, json) VALUES (?, ?, ?, ?)`).run(kept[0], sessionId, id, kept[2]);
    }
    const row = this.db.query<{ json: string }, [string, string]>(`SELECT json FROM ${table} WHERE session_id = ? AND id = ?`).get(sessionId, id);
    return row ? (JSON.parse(row.json) as T) : undefined;
  }

  run(sessionId: string, id: string): RunInfo | undefined {
    this.#here(sessionId);
    const row = this.db.query<{ json: string }, [string, string]>("SELECT json FROM runs WHERE session_id = ? AND id = ?").get(sessionId, id);
    return row ? (JSON.parse(row.json) as RunInfo) : undefined;
  }

  message(sessionId: string, id: string): ThreadMessage | undefined {
    return this.#row("messages", sessionId, id);
  }

  item(sessionId: string, id: string): ThreadItem | undefined {
    return this.#row("items", sessionId, id);
  }

  /** `item`, awaited: also one only the file has. */
  async readItem(sessionId: string, id: string): Promise<ThreadItem | undefined> {
    const row = await this.disk.read("row", "items", sessionId, id);
    return row && (JSON.parse(row[2]) as ThreadItem);
  }

  /** At most IN_MEMORY of a session's newest messages or steps, oldest first; and whether there are older ones. */
  #newest<T>(table: "messages" | "items", sessionId: string, limit: number): [T[], boolean] {
    this.#here(sessionId);
    const rows = this.db
      .query<{ json: string }, [string, number]>(`SELECT json FROM ${table} WHERE session_id = ? ORDER BY rid DESC LIMIT ?`)
      .all(sessionId, limit + 1)
      .map((r) => JSON.parse(r.json) as T);
    return [rows.slice(0, limit).reverse(), rows.length > limit || !!this.#older.get(sessionId)?.[table].size];
  }

  newestMessages(sessionId: string, limit: number): [ThreadMessage[], boolean] {
    return this.#newest("messages", sessionId, limit);
  }

  newestItems(sessionId: string, limit: number): [ThreadItem[], boolean] {
    return this.#newest("items", sessionId, limit);
  }

  /** A session's newest `limit` messages, SHOWN_MESSAGES at most, oldest first. */
  async lastMessages(sessionId: string, limit = SHOWN_MESSAGES): Promise<ThreadMessage[]> {
    // Also while the disk is full: what the next model is given to go on with would lack the newest.
    await this.flushed();
    return (await this.disk.read("newest", "messages", sessionId, limit)).map((json) => JSON.parse(json) as ThreadMessage);
  }

  /** The newest outbox row ever written (0 when none). */
  spansHead(): Promise<number> {
    return this.disk.read("spansHead");
  }

  spansAfter(after: number, limit: number): Promise<[number, unknown][]> {
    return this.disk.read("spansAfter", after, limit);
  }

  /** Appends spans to the outbox in one transaction, then holds the outbox to its bounds. `sent` is the newest row sent
   * to the hub: a gap span past it may still take a later drop's count. */
  putSpans(spans: { sessionId: string; endMs: number }[], nowMs = Date.now(), kept = SPANS_KEPT, sent = 0): void {
    if (spans.length) this.#keep({ op: "spans", args: [spans, nowMs, kept, sent] });
  }

  spansAcked(upto: number): void {
    this.#keep(["DELETE FROM spans WHERE rid <= ?", [upto]]);
  }

  /** One batch of the items prune: of the ITEMS_PRUNE_BATCH steps after row `after`, deletes those last updated before
   * `before` (RFC 3339), but none of a session with an active run. How many went, and the row to go on after, or
   * undefined once the rest is newer. */
  async pruneItems(after: number, before: string): Promise<[number, number | undefined]> {
    const { old, next } = await this.disk.read("oldItems", after, before);
    let gone = 0;
    for (let i = 0; i < old.length && !this.#closed; i += PRUNED_AT_ONCE) {
      this.tx(() => {
        for (const [rid, sessionId, id] of old.slice(i, i + PRUNED_AT_ONCE)) {
          // What changed since the file was read is in memory; a session with a run under way always is.
          const now = this.db
            .query<{ kept: number }, [string, number, string]>(
              `SELECT EXISTS (SELECT 1 FROM sessions WHERE id = ?1 AND json_extract(summary, '$.activeRunId') IS NOT NULL)
                 OR EXISTS (SELECT 1 FROM items WHERE rid = ?2 AND json_extract(json, '$.updatedAt') >= ?3) AS kept`,
            )
            .get(sessionId, rid, before)!;
          if (now.kept) continue;
          this.#run("DELETE FROM items WHERE rid = ?", [rid]);
          this.#older.get(sessionId)?.items.delete(id);
          gone++;
        }
      });
      await this.flushed();
    }
    return [gone, next];
  }

  /** Takes out of the file what grows without end and nothing needs: messages no reader reaches (`SHOWN_MESSAGES`), and
   * the prompt of each session unchanged since `before` (RFC 3339), kept once for all that share it. A batch at a time
   * with `pause` between. How many messages went. */
  async pruneSessions(before: string, pause: () => Promise<unknown>): Promise<number> {
    const used = new Set<string>();
    let gone = 0;
    for (let after: number | undefined = 0; after !== undefined; await pause()) {
      const { messages, own, shared, next }: ReturnType<typeof reads.spare> = await this.disk.read("spare", after, before);
      for (const hash of [...shared, ...own.map(([, hash]) => hash)]) used.add(hash);
      for (let i = 0; i < messages.length && !this.#closed; i += PRUNED_AT_ONCE) {
        this.tx(() => {
          for (const [rid, sessionId, id] of messages.slice(i, i + PRUNED_AT_ONCE)) {
            this.#run("DELETE FROM messages WHERE rid = ?", [rid]);
            this.#older.get(sessionId)?.messages.delete(id);
            gone++;
          }
        });
        await this.flushed();
      }
      for (let i = 0; i < own.length && !this.#closed; i += PRUNED_AT_ONCE) {
        this.#keep(...own.slice(i, i + PRUNED_AT_ONCE).map((args): Write => ({ op: "sharePrompt", args })));
        await this.flushed();
      }
      after = next;
    }
    const unused = (await this.disk.read("promptHashes")).filter((hash) => !used.has(hash));
    if (unused.length) this.#keep(...unused.map((hash): Write => ["DELETE FROM prompts WHERE hash = ?", [hash]]));
    return gone;
  }

  /** The items around `itemId` and the messages between them, in time order; with the index of the item. */
  window(sessionId: string, itemId: string, before: number, after: number): Promise<[WindowEntry[], number | undefined]> {
    return this.disk.read("window", sessionId, itemId, before, after);
  }

  /** The seq of the newest machine event ever appended (0 when none). */
  latestSeq(): number {
    return this.#seq;
  }

  /** The steer receipts stored past `after` that are still kept, oldest first. */
  async steerEventsAfter(after: number): Promise<MachineEventFrame[]> {
    await this.flushed();
    return this.disk.read("steerEventsAfter", after);
  }

  /** The events after `after`, or undefined when some are no longer kept, or `after` is from another database or was lost
   * with the computer's power. */
  async eventsAfter(after: number): Promise<MachineEventFrame[] | undefined> {
    if (after > this.#seq) return undefined;
    if (after === this.#seq) return [];
    // Also while the disk is full: the subscriber goes on from the newest, and would never be told what is left out.
    await this.flushed();
    return await this.disk.read("eventsAfter", after);
  }
}

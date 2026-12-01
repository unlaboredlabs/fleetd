// A move's two files (export.ts `part`, tables.ts MOVE_HISTORY): the core holds what the workspace needs to open and
// work, the history the rest, and every row of a split table is in exactly one of them.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { closeSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { exportHub } from "../src/hub/transfer/export.ts";
import { MANIFEST_PATH, readManifest, readPart } from "../src/hub/transfer/format.ts";
import { CHAT_KEPT, MOVE_HISTORY } from "../src/hub/transfer/tables.ts";
import { AT, entriesOf, place, type Place } from "./transfer-kit.ts";

const DAY = 86_400_000;
const CUT = AT - DAY;
const OLD = AT - 3 * DAY;
const iso = (ms: number) => new Date(ms).toISOString();
const ALL = Object.keys(MOVE_HISTORY);

const places: Place[] = [];
afterEach(() => {
  for (const p of places.splice(0)) p.done();
});

/** The rows of `p`'s hub as one part of a move, by table, and each table's counter as the manifest gives it. */
async function partOf(p: Place, kind: "core" | "history", tables: readonly string[] = ALL) {
  const file = join(p.dir, `${kind}.tar`);
  const fd = openSync(file, "wx", 0o600);
  try {
    await exportHub({ home: p.home, fleetd: "1.2.3", now: () => AT, recordings: false, part: { kind, cutMs: CUT, tables }, write: (c) => void writeSync(fd, c) });
  } finally {
    closeSync(fd);
  }
  const entries = new Map(await entriesOf(file));
  const manifest = readManifest(entries.get(MANIFEST_PATH) as Uint8Array);
  const rows: Record<string, Record<string, unknown>[]> = {};
  const sequence: Record<string, number | undefined> = {};
  for (const t of manifest.tables) {
    rows[t.name] = t.parts.flatMap((part) => readPart(part.path, entries.get(part.path) as Uint8Array) as Record<string, unknown>[]);
    sequence[t.name] = t.sequence;
  }
  return { rows, sequence };
}

/** A hub with orders, agents and time, old and new. */
function filled(): Place {
  const p = place();
  places.push(p);
  const db = new Database(join(p.home, "hub.sqlite"));
  const m = "devbox";
  const pr = "p1";
  db.query("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (1, ?, ?, 'open', '{}'), (2, ?, ?, 'done', '{}')").run(m, pr, m, pr);
  const task = db.query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, ended_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, '{}')");
  task.run(1, m, pr, "W1", "done", "th1", iso(OLD)); // an agent of an open order
  task.run(2, m, pr, "W2", "done", "th2", iso(OLD)); // a done order's, long ago
  task.run(3, m, pr, "W2", "running", "th3", null); // still running
  task.run(4, m, pr, "W2", "done", "th4", iso(AT - 3_600_000)); // ended since the cut
  task.run(5, m, pr, "W2", "done", "th5", iso(OLD)); // the writer of a change on its way
  task.run(6, m, pr, "W2", "done", "th6", iso(OLD)); // its reviewer
  task.run(7, m, pr, "W2", "cancelled", null, null); // never ended, never ran
  const thread = db.query("INSERT INTO threads (machine_id, thread_id, project_id, last_progress_at, data) VALUES (?, ?, ?, ?, '{}')");
  for (const n of [1, 2, 3, 4, 5, 6]) thread.run(m, `th${n}`, pr, iso(OLD));
  thread.run(m, "lead", pr, iso(OLD)); // a lead's: no agent's
  db.query("INSERT INTO changes (n, repo, pr_number, state, machine_id, project_id, train_order, data) VALUES (1, 'o/r', 7, 'ci', ?, ?, 1, ?), (2, 'o/r', 8, 'merged', ?, ?, 2, '{}')").run(
    m,
    pr,
    JSON.stringify({ taskId: "T5" }),
    m,
    pr,
  );
  db.query("INSERT INTO review_tasks (task_id, change_id, role, patch_id) VALUES ('T6', 'X1', 'review', 'p'), ('T2', 'X2', 'review', 'q')").run();
  db.query("INSERT INTO time_labels (id, hash, family, text) VALUES (100, X'01', 'tool', 'open'), (101, X'02', 'tool', 'closed')").run();
  const span = db.query("INSERT INTO time_spans (id, src, src_key, kind, cat, start_ms, end_ms, lane, status, label_id) VALUES (?, 'h', ?, 1, 1, ?, ?, 'lead', 0, ?)");
  span.run(10, "open", AT - 60_000, null, 100);
  span.run(11, "closed", OLD, OLD + 1_000, 101);
  db.close();
  return p;
}

const keys = (rows: Record<string, unknown>[] | undefined, key: string) => (rows ?? []).map((r) => String(r[key])).sort();

test("the core holds the open orders' agents, the changes on their way, the leads and the open time; the history the rest, each row once", async () => {
  const p = filled();
  const core = await partOf(p, "core");
  const history = await partOf(p, "history");
  expect(keys(core.rows.tasks, "n")).toEqual(["1", "3", "4", "5", "6", "7"]);
  expect(keys(history.rows.tasks, "n")).toEqual(["2"]);
  expect(keys(core.rows.threads, "thread_id")).toEqual(["lead", "th1", "th3", "th4", "th5", "th6"]);
  expect(keys(history.rows.threads, "thread_id")).toEqual(["th2"]);
  expect(keys(core.rows.review_tasks, "task_id")).toEqual(["T6"]);
  expect(keys(history.rows.review_tasks, "task_id")).toEqual(["T2"]);
  expect(keys(core.rows.time_spans, "id")).toEqual(["10"]);
  expect(keys(history.rows.time_spans, "id")).toEqual(["11"]);
  expect(keys(core.rows.time_labels, "id")).toEqual(["100"]);
  expect(keys(history.rows.time_labels, "id")).toEqual(["101"]);
  // Tables that don't split go whole in the core, and not at all in the history.
  expect(keys(core.rows.workstreams, "n")).toEqual(["1", "2"]);
  expect(keys(core.rows.changes, "n")).toEqual(["1", "2"]);
  expect(history.rows.workstreams).toEqual([]);
  // The cloud numbers what it makes past every row, the history's too.
  expect(core.sequence.time_labels).toBe(101);
  expect(core.sequence.time_spans).toBe(11);
  expect(core.sequence.tasks).toBeGreaterThanOrEqual(7);
});

test("a table the cloud doesn't name goes whole in the core", async () => {
  const p = filled();
  const core = await partOf(p, "core", ["events"]);
  const history = await partOf(p, "history", ["events"]);
  expect(keys(core.rows.tasks, "n")).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
  expect(keys(core.rows.time_labels, "id")).toEqual(["100", "101"]);
  expect(history.rows.tasks).toEqual([]);
  expect(core.sequence.time_labels).toBeUndefined();
});

test("the core holds each chat's newest messages and the older ones the cloud acts on or points at; the history the rest", async () => {
  const p = filled();
  const db = new Database(join(p.home, "hub.sqlite"));
  const chat = db.query("INSERT INTO chat_messages (machine_id, project_id, seq, created_ms, held, data) VALUES ('devbox', ?, ?, ?, ?, ?)");
  // A long chat, all of it from before the cut: its oldest held, its second a nudge not yet cleared, its third cleared,
  // its fourth a card still open, its fifth one answered, its sixth a memory line held for an admin, its seventh pinned.
  const long = CHAT_KEPT + 9;
  const older: Record<number, unknown> = {
    2: { text: "", nudge: { at: OLD } },
    3: { text: "", nudge: { at: OLD, cleared: OLD } },
    4: { text: "", item: { state: "open" } },
    5: { text: "", item: { state: "denied" } },
    6: { text: "", remembered: { hold: "waiting" } },
  };
  for (let seq = 1; seq <= long; seq++) chat.run("p1", seq, OLD + seq, seq === 1 ? 1 : 0, JSON.stringify(older[seq] ?? { text: `m${seq}` }));
  const pinned = db.query<{ n: number }, []>("SELECT n FROM chat_messages WHERE project_id = 'p1' AND seq = 7").get()?.n;
  db.query("INSERT INTO chat_message_pins (machine_id, project_id, message_n, pinned_ms, person_id, person_name) VALUES ('devbox', 'p1', ?, ?, 'u1', 'Ann')").run(pinned ?? 0, OLD);
  // A short one, as old: all of it stays.
  for (let seq = 1; seq <= 3; seq++) chat.run("p2", seq, OLD + seq, 0, "{}");
  db.close();
  const core = await partOf(p, "core");
  const history = await partOf(p, "history");
  const seqs = (rows: Record<string, unknown>[] | undefined, project: string) =>
    (rows ?? []).filter((r) => r.project_id === project).map((r) => Number(r.seq)).sort((a, b) => a - b);
  expect(seqs(core.rows.chat_messages, "p1")).toEqual([1, 2, 4, 6, 7, ...Array.from({ length: CHAT_KEPT }, (_, i) => long - CHAT_KEPT + 1 + i)]);
  expect(seqs(history.rows.chat_messages, "p1")).toEqual([3, 5, 8, 9]);
  expect(seqs(core.rows.chat_messages, "p2")).toEqual([1, 2, 3]);
  expect(seqs(history.rows.chat_messages, "p2")).toEqual([]);
  // The cloud numbers its messages past every one of them.
  expect(core.sequence.chat_messages).toBe(long + 3);
  expect(core.rows.chat_message_pins?.length).toBe(1);
});

// The budgets of the reads the apps make most: the snapshot each connection opens with, and the reads the app makes
// again on every agent, order and change event (agents, orders, status, requests), on a seeded workspace
// (hub_seed.ts). Each read's warm call stays within its statement count, and no statement it runs walks
// a whole big table: the event log, the chats, the tasks, the Changes. A read that starts scanning one is fast on a
// test's small seed and slow on a team's year of them, so the plans are what catch it here, not the clock.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installSqlCounter, countSql } from "./sql_counter.ts";

installSqlCounter();

import type { Caller } from "../src/hub/api/registry.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { rows as agentRows } from "../src/hub/agents/index.ts";
import { chat } from "../src/hub/chat/index.ts";
import { fillStep } from "../src/hub/chat/find.ts";
import { sessions, within, withinSessions } from "../src/hub/metrics/human.ts";
import { chartTouch, fromJson, touchesSql, upsertMerge, upsertTouch } from "../src/hub/metrics/store.ts";
import { metricsGet } from "../src/hub/metrics/tools.ts";
import { addDays, dateText, dayStart, localDate, type LocalDate } from "../src/hub/metrics/zone.ts";
import { erase } from "../src/hub/project_lead/erase.ts";
import { resumeIntros } from "../src/hub/projects/intro.ts";
import { badge } from "../src/hub/push/index.ts";
import { board, card, lookups, projectChanges } from "../src/hub/orders/index.ts";
import { PrsGitHub } from "../src/hub/prs/github.ts";
import { ChangeRecords } from "../src/hub/train/records.ts";
import { workstreamGet } from "../src/hub/orders/workstreams.ts";
import { caller as testCaller, PROJECT as TEST_PROJECT, testHub } from "./hub-helpers.ts";
import { read as readGroups, WINDOW_MS } from "../src/hub/status/groups.ts";
import { listSql, TaskRecords } from "../src/hub/tasks/records.ts";
import { readMeta } from "../src/hub/time/store.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { events } from "../src/hub/store/events.ts";
import { Status } from "../src/hub/status/index.ts";
import type { ChatFindOutput, ProjectRef } from "../src/shared/contracts.ts";
import { MACHINE, seed, type Seeded } from "./hub_seed.ts";

/** The tables that grow with a workspace's age: a statement that walks one whole is a full scan. */
const BIG = ["events", "chat_messages", "tasks", "threads", "changes", "workstreams", "requests", "agent_messages"];

/**
 * Each hot read: its input and its warm call's statement budget (about 1.3 times today's on this seed, so a new
 * statement per order or per agent fails it). Wall-clock latency is measured in bench/hub-load.ts on the full seed,
 * not here, because a few-ms query on a small seed fails wall-clock thresholds under CPU contention.
 */
const HOT: { tool: string; input: (s: Fill) => Record<string, unknown>; queries: number }[] = [
  { tool: "fleetd_status", input: () => ({}), queries: 50 },
  { tool: "hub_info", input: () => ({}), queries: 140 },
  { tool: "status_get", input: () => ({}), queries: 10 },
  { tool: "agents_list", input: () => ({}), queries: 90 },
  { tool: "orders_board", input: () => ({}), queries: 125 },
  { tool: "order_get", input: (s) => ({ workstreamId: s.order }), queries: 45 },
  { tool: "names_get", input: (s) => ({ ids: [s.order, "T1", "T2", "T3"] }), queries: 2 },
  { tool: "requests_list", input: () => ({}), queries: 30 },
  { tool: "requests_list", input: () => ({ states: ["open"] }), queries: 30 },
  { tool: "memory_get", input: (s) => ({ projectRef: s.bot }), queries: 18 },
  { tool: "chat_history", input: (s) => ({ projectRef: s.bot, limit: 50 }), queries: 24 },
  { tool: "workspace_usage", input: () => ({ days: 30, tz: "UTC" }), queries: 30 },
  {
    tool: "time_spans",
    input: (s) => ({ scope: { kind: "project", projectRef: s.bot }, since: "2026-09-01T00:00:00.000Z", until: "2026-12-01T12:00:00.000Z" }),
    queries: 5,
  },
];

type Fill = { bot: ProjectRef; order: string };

let root: string;
let seeded: Seeded;
let fill: Fill;
const tools = new Registry();
registerAll(tools);
let owner: Caller;

beforeAll(() => {
  root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "fleetd-hot-reads-"));
  seeded = seed(join(root, "hub"), { bots: 4, orders: 8, chat: 150, events: 6000 }, Date.parse("2026-12-01T12:00:00Z"));
  const conn = seeded.hub.db.conn;
  const w = conn.query<{ n: number; project_id: string }, []>("SELECT n, project_id FROM workstreams ORDER BY n DESC LIMIT 1").get()!;
  fill = { bot: { machineId: MACHINE, projectId: w.project_id }, order: `W${w.n}` };
  owner = {
    keyId: "key_hot",
    name: "desktop",
    prefix: "fld_hot000",
    grants: [{ role: "admin", machines: "*" }],
    createdAt: "2026-12-01T12:00:00.000Z",
    kind: "human",
    person: { personId: seeded.ownerPersonId, name: "Owner" },
  } as Caller;
});

afterAll(() => {
  seeded.hub.shutdown.abort();
  seeded.hub.db.close();
  rmSync(root, { recursive: true, force: true });
});

/** The statements of `bySql` whose plan walks a whole big table. A newest-first page of one with no filter is not. */
function fullScans(bySql: Map<string, number>): string[] {
  const out: string[] = [];
  for (const sql of bySql.keys()) {
    if (!/^\s*(SELECT|WITH)\b/i.test(sql)) continue;
    if (!/\bWHERE\b/i.test(sql) && /\bLIMIT\b/i.test(sql)) continue;
    let plan: { detail: string }[];
    try {
      plan = explain(sql);
    } catch {
      continue;
    }
    for (const { detail } of plan) {
      const m = /^SCAN (\w+)(?: AS \w+)?$/.exec(detail);
      // A hub has a machine or two: a search on machine_id alone walks nearly the whole log too.
      const machine = /^SEARCH (\w+)(?: AS \w+)? USING (?:COVERING )?INDEX \w+ \(machine_id=\?\)$/.exec(detail);
      const table = m?.[1] ?? machine?.[1];
      if (table && BIG.includes(table)) out.push(`${detail}: ${sql.replace(/\s+/g, " ").slice(0, 200)}`);
    }
  }
  return out;
}

function explain(sql: string) {
  const statement = seeded.hub.db.conn.prepare<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`);
  try {
    return statement.all();
  } finally {
    statement.finalize();
  }
}

describe("hot reads", () => {
  for (const [idx, hot] of HOT.entries()) {
    const label = idx === 8 ? "requests_list (open)" : hot.tool;
    test(label, async () => {
      const input = hot.input(fill);
      const first = await tools.call(seeded.hub, owner, hot.tool, input);
      expect("output" in first ? "ok" : JSON.stringify(first)).toBe("ok");
      const warm = await countSql(() => tools.call(seeded.hub, owner, hot.tool, input));
      if (process.env.HOT_READS_PRINT) console.log(label, warm.queries, "queries", fullScans(warm.bySql));
      expect(fullScans(warm.bySql)).toEqual([]);
      expect(warm.queries).toBeLessThanOrEqual(hot.queries);
    });
  }

  const planText = (sql: string) =>
    explain(sql)
      .map((r) => r.detail)
      .join(" | ");

  test("a single-bot status read never serves as the fleet or another bot's row", () => {
    const status = new Status(seeded.hub);
    const [first, second] = seeded.bots;
    const row = status.project(owner, first!);
    expect(row?.projectRef).toEqual(first);
    expect(status.project(owner, first!)).toBe(row);
    expect(status.project(owner, second!)?.projectRef).toEqual(second);
    expect(status.all()).toHaveLength(seeded.bots.length);
    expect(status.all().find((item) => item.projectRef.projectId === first!.projectId)).toEqual({ ...row!, asOf: expect.any(String) });
    const missing = new Status(seeded.hub);
    expect(missing.project(owner, { ...first!, projectId: "missing" })).toBeUndefined();
    expect(missing.projectRows(owner)).toHaveLength(seeded.bots.length);
  });

  test("one bot's agents match its fleet rows without scanning unrelated leads", async () => {
    const read = (project?: ProjectRef) => agentRows(seeded.hub, owner, project, undefined, 100)[0];
    const fleet = read();
    const scoped = await countSql(() => read(fill.bot));
    expect(scoped.value).toEqual(fleet.filter((agent) => agent.projectRef.projectId === fill.bot.projectId));
    expect(scoped.value.some((agent) => agent.role === "lead")).toBe(true);
    expect([...scoped.bySql.keys()].join("\n")).not.toContain("FROM leads ORDER BY");
    expect(read({ ...fill.bot, projectId: "missing" })).toEqual([]);
  });

  test("machine Time reads seek gaps and command labels rather than scanning all its threads", async () => {
    for (const filter of [{ kind: "gap" as const }, { labelIds: [1] }]) {
      const read = await countSql(() => readMeta(seeded.hub.db.conn, {
        machineId: MACHINE, sinceMs: 0, startFrom: 0, untilMs: 60_000, ...filter,
      }, 10_000_000));
      const sql = [...read.bySql.keys()].find((query) => query.includes("FROM time_spans"))!;
      expect(planText(sql)).toContain(filter.kind ? "time_spans_gaps" : "time_spans_by_label");
    }
  });

  test("board and status reuse tasks only until a write, and status ages finished tasks out", () => {
    const { hub } = seeded;
    const conn = hub.db.conn;
    const order = workstreamGet(conn, fill.order)!;
    const readBoard = () => board(hub, [order]).cards[0]!;
    const now = Date.parse("2026-12-01T12:00:00Z");
    const groups = (at: number) => readGroups(hub, fill.bot, false, at);
    const first = readBoard();
    const task = first.lanes[0]!.taskId!;
    const before = groups(now);
    conn.run("SAVEPOINT updating_task");
    try {
      conn.query(`UPDATE tasks SET state='done', ended_at=?1, data=json_set(data,'$.state','done','$.endedAt',?1,'$.kind','write') WHERE n=?2`)
        .run(new Date(now).toISOString(), Number(task.slice(1)));
      expect(readBoard().settled).toBe(first.settled + 1);
      expect(groups(now)[1].some((item) => item.taskId === task)).toBe(true);
      expect(groups(now + WINDOW_MS + 1)[1].some((item) => item.taskId === task)).toBe(false);
      const tasks = TaskRecords.list(conn, { workstreamId: fill.order, limit: 200 });
      const parts = { tasks, workstream: order, changes: [], openRequests: 0, leadWorking: true };
      const look = lookups(hub);
      expect(card(parts, look, false).card).toEqual(card(parts, look).card);
      look.stillWaits = (id) => id === task ? { ci: [], asked: true } : undefined;
      expect(card(parts, look, false).card).toEqual(card(parts, look).card);
    } finally {
      conn.run("ROLLBACK TO updating_task; RELEASE updating_task");
    }
    expect(readBoard()).toEqual(first);
    expect(groups(now)).toEqual(before);
  });

  test("sparse activity pages keep workspace events and fall back for mixed filters", async () => {
    const log = events(seeded.hub);
    const ref = { machineId: MACHINE, projectId: "activity" };
    const base = { at: new Date().toISOString(), summary: "event", data: {} };
    const review = log.append({ ...base, ...ref, type: "review.verdict" });
    const paired = log.append({ ...base, type: "key.paired" });
    const started = log.append({ ...base, ...ref, type: "thread.started" });
    const read = await countSql(() => log.projectPage(ref, undefined, ["review.verdict", "key.paired"], true, 1));
    expect(read.value).toEqual({ events: [paired], more: true });
    const sql = [...read.bySql.keys()].find((query) => query.includes("msg_data"));
    expect(planText(sql!)).toContain("SEARCH events USING INDEX events_project_activity");
    expect(log.projectPage(ref, paired.seq, ["review.verdict"], false, 1)).toEqual({ events: [review], more: false });
    expect(log.projectPage(ref, undefined, ["thread.started", "review.verdict"], false, 2).events).toEqual([started, review]);
  });

  test("Factory reads project and shared repo touches once, in time and insertion order", () => {
    const conn = seeded.hub.db.conn;
    const repo = "github.com/acme/shared";
    const base = { src: "chat", kind: "chat.message", creditMs: 100, estimated: false, outside: false, atMs: 5 };
    upsertTouch(conn, { ...base, srcKey: "both", ...fill.bot, repo });
    upsertTouch(conn, { ...base, srcKey: "repo", repo });
    upsertTouch(conn, { ...base, srcKey: "bot", ...fill.bot, atMs: 4 });
    upsertTouch(conn, { ...base, srcKey: "other", ...fill.bot, machineId: "other" });
    upsertTouch(conn, { ...base, srcKey: "late", repo, atMs: 6 });
    const [sql, params] = touchesSql(4, 6, { project: fill.bot, repos: [repo] });
    const rows = conn.query<{ src_key: string }, (number | string)[]>(sql).all(...params);
    expect(rows.map((row) => row.src_key)).toEqual(["bot", "both", "repo"]);
    expect(planText(sql)).toContain("metric_touches_by_project");
    expect(planText(sql)).toContain("metric_touches_by_repo");
  });

  test("Factory chart preserves ties and attribution, including sessions crossing day boundaries", () => {
    const conn = seeded.hub.db.conn;
    const base = { src: "host", kind: "host.review", creditMs: 100, estimated: false, outside: true, atMs: 77, repo: "github.com/acme/shared" };
    for (const keyId of ['first,"', "second"]) upsertTouch(conn, { ...base, keyId, srcKey: keyId, prNumber: 8 });
    for (const scope of [undefined, { project: fill.bot, repos: [base.repo] }]) {
      const [sql, params] = touchesSql(77, 78, scope, "chart");
      const touches = fromJson(conn.query<{ j: string }, (number | string)[]>(sql).all(...params)).map(chartTouch);
      expect(touches.map((touch) => [touch.keyId, touch.repo, touch.prNumber, touch.outside])).toEqual([
        ['first,"', base.repo, 8, true],
        ["second", base.repo, 8, true],
      ]);
    }
    const pieces = sessions([{ start: 5, end: 15, source: "chat" }, { start: 18, end: 27, source: "app" }], 5);
    for (const start of [0, 5, 10, 15, 20, 27, 30]) expect(withinSessions(pieces, start, start + 10)).toBe(within(pieces, start, start + 10));
  });

  test("Factory reuses chart inputs without widening the time range or bot scope, and rereads writes", async () => {
    const conn = seeded.hub.db.conn;
    const since = "2001-01-02T00:00:00Z";
    const start = Date.parse(since);
    const repo = "github.com/acme/factory";
    const merge = { ...fill.bot, repo, route: "train", src: "event", mergedMs: start, unitKey: "one", prNumber: 1 };
    upsertMerge(conn, merge);
    upsertMerge(conn, { ...merge, mergedMs: start + 60_000, unitKey: "two", prNumber: 2 });
    const touch = { ...fill.bot, repo, src: "chat", kind: "chat.message", creditMs: 100, estimated: false, outside: false, prNumber: 1 };
    upsertTouch(conn, { ...touch, srcKey: "cross", atMs: start - 1000, endMs: start + 1000 });
    upsertTouch(conn, { ...touch, srcKey: "edge", atMs: start + 21 * 60_000 });
    const read = (minutes: number, projectRef?: ProjectRef) => metricsGet(seeded.hub, owner, {
      since, until: new Date(start + minutes * 60_000).toISOString(), tz: "UTC", projectRef,
    });
    expect((await read(120)).mergesTotal).toBe(2);
    const narrow = await read(1);
    expect(narrow.merges.map((row) => [row.prNumber, row.touches])).toEqual([[1, 1]]);
    expect(narrow.tiles.human.totalMs).toBe(1000);
    expect((await read(1, seeded.bots[0])).mergesTotal).toBe(0);
    expect((await read(2)).mergesTotal).toBe(2);
    upsertMerge(conn, { ...merge, mergedMs: start + 90_000, unitKey: "three", prNumber: 3 });
    expect((await read(2)).mergesTotal).toBe(3);
  });

  test("erasing a bot finds both forms of its events without walking the log", async () => {
    const counts = await countSql(() => erase(seeded.hub, { machineId: MACHINE, projectId: "retired" }));
    const sql = [...counts.bySql.keys()].find((query) => query.startsWith("DELETE FROM events WHERE type"));
    const plan = planText(sql!);
    expect(plan).toContain("events_by_project");
    expect(plan).toContain("events_project_ref");
  });

  test("a cold phone badge reads chat tails, not the whole message history", async () => {
    const counts = await countSql(() => badge(seeded.hub, "other"));
    const reads = [...counts.bySql.keys()].filter((sql) => sql.includes("seq, data FROM chat_messages"));
    expect(reads.length).toBeGreaterThan(0);
    for (const sql of reads) expect(planText(sql)).toContain("SEARCH chat_messages");
  });

  test("stopping an order reads only that order's tasks, newest first within the bot", () => {
    const conn = seeded.hub.db.conn;
    const filter = { projectRef: fill.bot, workstreamId: fill.order, limit: 3 };
    const expected = TaskRecords.list(conn, { projectRef: fill.bot, limit: 1000 })
      .filter(task => task.workstreamId === fill.order)
      .slice(0, filter.limit);
    expect(expected.length).toBeGreaterThan(0);
    expect(TaskRecords.list(conn, filter)).toEqual(expected);
    expect(planText(listSql(filter)[0])).toContain("tasks_by_workstream");
  });

  test("a counted chat page searches once and probes visibility by message number", async () => {
    while (fillStep(seeded.hub.db.conn)) {}
    const search = async (limit: number, before?: string) => {
      const reply = await tools.call(seeded.hub, owner, "chat_find", { projectRef: fill.bot, words: "the", limit, before });
      if (!("output" in reply)) throw new Error(JSON.stringify(reply));
      return reply.output as ChatFindOutput;
    };
    const page = await countSql(() => search(3));
    expect(page.value.more).toBe(true);
    expect(page.value.count).toBeGreaterThan(3);
    const next = await search(3, page.value.hits.at(-1)!.messageId);
    expect(next.count).toBeUndefined();
    const combined = await search(6);
    expect(combined.count).toBe(page.value.count);
    expect(combined.hits).toEqual([...page.value.hits, ...next.hits]);
    const searches = [...page.bySql].filter(([sql]) => sql.includes("chat_find MATCH"));
    expect(searches).toHaveLength(1);
    const [sql, count] = searches[0]!;
    expect(count).toBe(1);
    expect(planText(sql)).toMatch(/chat_search_visible \(machine_id=\? AND project_id=\? AND n=\?\)/);
  });

  test("unchanged usage and metrics skip history totals and failed-task reconciliation", async () => {
    for (const [tool, input] of [
      ["workspace_usage", { days: 30, tz: "UTC" }],
      ["metrics_get", { since: "2026-11-01T00:00:00Z", tz: "UTC" }],
    ] as const) {
      const read = () => tools.call(seeded.hub, owner, tool, input);
      await read();
      const warm = await countSql(read);
      expect("output" in warm.value).toBe(true);
      expect([...warm.bySql.keys()].join("\n")).not.toMatch(/FROM (metric_touches|time_rollups)|FROM tasks WHERE state = 'failed'|COUNT\(person_id\)/);
    }
  });

  test("project changes are reused until a write, including rollback and other connections", async () => {
    const read = () => projectChanges(seeded.hub, fill.bot);
    const first = read()[0]!;
    const warm = await countSql(read);
    expect([...warm.bySql.keys()].join("\n")).not.toContain("FROM changes");
    const update = (conn: Database, branch: string) =>
      conn.query("UPDATE changes SET data = json_set(data, '$.branch', ?) WHERE json_extract(data, '$.changeId') = ?").run(branch, first.changeId);
    expect(() =>
      seeded.hub.db.transaction((conn) => {
        update(conn, "rolled-back");
        expect(read()[0]!.branch).toBe("rolled-back");
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    expect(read()[0]!.branch).toBe(first.branch);
    const other = new Database(seeded.hub.db.path!);
    try {
      update(other, "external");
      expect(read()[0]!.branch).toBe("external");
    } finally {
      other.close();
    }
  });

  test("request-path queries use partial and covering indexes", () => {
    expect(planText("SELECT machine_id FROM threads WHERE thread_id = ? LIMIT 1")).toContain("SEARCH threads USING COVERING INDEX threads_by_id");
    expect(planText(`SELECT seq, data FROM chat_messages WHERE machine_id = ?1 AND project_id = ?2
      AND source LIKE 'checkin:%' ORDER BY seq DESC LIMIT 1`)).toContain("chat_checkin_offers");
    expect(planText(`SELECT DISTINCT json_extract(data, '$.person.personId') FROM chat_messages
      WHERE machine_id = ?1 AND project_id = ?2 AND seq > ?3 AND seq <= ?4 AND held = 0
        AND json_extract(data, '$.author') = 'human' AND json_extract(data, '$.person') IS NOT NULL`)).toContain("chat_refresh_people");
    expect(planText(`SELECT data FROM requests WHERE project_key = 'project' AND json_valid(data)
      AND json_extract(data, '$.purchase') IS NOT NULL ORDER BY n DESC`)).toContain("requests_purchases");
    expect(planText("SELECT COUNT(*) FROM browser_sessions WHERE machine_id = 'm1' AND state = 'live'")).toContain("browser_sessions_live");
    expect(planText("SELECT data FROM browser_sessions WHERE state = 'lost' AND json_extract(data, '$.endedAt') >= '2026-01-01'"))
      .toContain("browser_sessions_lost_end");
    expect(planText(`SELECT n FROM vault_audit WHERE action = 'purchase' AND outcome = 'pending'
      AND json_extract(data, '$.purchaseId') = 'test' ORDER BY n DESC LIMIT 1`)).toContain("vault_audit_pending_purchase");
    expect(planText(`SELECT DISTINCT json_extract(data, '$.site'), json_extract(data, '$.fields[0]') FROM vault_audit
      WHERE action = 'fill' AND outcome IN ('pending', 'ok') AND json_extract(data, '$.sessionId') = 'test'
      AND json_extract(data, '$.fields[0]') IN ('username', 'password')`)).toContain("vault_login_sessions");
    expect(planText("SELECT DISTINCT automation_id FROM automation_runs WHERE state = 'queued'")).toContain("automation_runs_active");
    expect(planText("SELECT data FROM steers WHERE stage IN ('queued', 'delivered') AND held = 0")).toContain("steers_open");
    expect(planText(`SELECT data, worktree FROM tasks WHERE state IN ('done', 'failed', 'cancelled') AND thread_id IS NOT NULL
      AND ended_at < '2026-01-01' AND (worktree IS NULL OR worktree = 'flagged') ORDER BY n`)).toContain("tasks_unswept_worktree");
    expect(planText(`SELECT data FROM tasks WHERE machine_id = 'm1' AND project_id = 'p1'
      AND state IN ('queued', 'running', 'idle') ORDER BY n DESC LIMIT 10`)).toContain("tasks_live_by_project");
    expect(
      planText(
        `SELECT seq, created_ms, type FROM events
         WHERE type IN ('thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited')
           AND json_extract(data, '$.threadId') = 't1' AND created_ms <= 100
         ORDER BY seq DESC LIMIT 2`,
      ),
    ).toContain("events_thread_ends_by_thread");
    expect(
      planText(
        `SELECT DISTINCT json_extract(data, '$.threadId') AS t FROM events
         WHERE type = 'lead.started' AND machine_id = 'm1' AND json_extract(data, '$.projectId') = 'p1'`,
      ),
    ).toContain("events_lead_started_thread");
    expect(
      planText(
        `SELECT json_extract(data, '$.data.workstreamIds[0]') AS id FROM events INDEXED BY events_lead_woken_order
         WHERE type = 'lead.woken' AND machine_id = 'm1' AND json_extract(data, '$.projectId') = 'p1'
           AND created_ms > 0 AND created_ms <= 100 AND json_array_length(data, '$.data.workstreamIds') = 1`,
      ),
    ).toContain("events_lead_woken_order (machine_id=? AND <expr>=? AND created_ms>? AND created_ms<?)");
    expect(
      planText(
        `SELECT data FROM chat_messages
         WHERE +machine_id = 'm1' AND +project_id = 'p1'
           AND (json_type(data, '$.remembered') IS NOT NULL OR json_type(data, '$.memoryRefreshed') IS NOT NULL)
         ORDER BY n DESC LIMIT 10`,
      ),
    ).toContain("chat_memory_notes");
    expect(
      planText(
        `SELECT machine_id, thread_id FROM threads
         WHERE json_valid(data) AND json_extract(data, '$.watchingUntil') IS NOT NULL
           AND json_extract(data, '$.watchingUntil') > '2026-01-01T00:00:00.000Z'`,
      ),
    ).toContain("threads_watching");
    expect(
      planText(`SELECT id FROM time_spans WHERE machine_id = 'm1' AND project_id = 'p1' ORDER BY id LIMIT 10`),
    ).toContain("time_spans_by_project");
    expect(
      planText(`SELECT COUNT(*) FROM time_spans WHERE role = 'reviewer' AND kind = 1`),
    ).toContain("time_spans_reviewer");
    const threadPlan = planText(
      `SELECT machine_id AS m, thread_id AS t FROM threads
       WHERE (machine_id, thread_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each('[["m1","t1"]]'))`,
    );
    expect(threadPlan).toContain("SEARCH threads");
    expect(threadPlan).not.toContain("SCAN threads");
    expect(
      planText(
        `SELECT seq FROM events INDEXED BY events_usage_markers
         WHERE (type IN ('thread.usage_limited', 'usage.breaker', 'usage.resumed')
            OR (type = 'thread.interrupted' AND json_extract(data, '$.data.reason') = 'usage_stopped')
            OR (type = 'thread.failed' AND json_extract(data, '$.data.error.class') IN ('invalid_request', 'other') AND json_type(data, '$.data.error.message') = 'text'))
           AND seq > 0
         ORDER BY seq LIMIT 200`,
      ),
    ).toContain("events_usage_markers");
    expect(
      planText(
        `SELECT 1 FROM events INDEXED BY events_usage_replay
         WHERE type IN ('thread.usage_limited', 'thread.started', 'thread.completed', 'thread.failed', 'thread.interrupted', 'usage.breaker', 'usage.resumed')
           AND machine_id = 'm1'
           AND CASE WHEN json_type(data, '$.data.usageAccount') = 'text' THEN json_extract(data, '$.data.usageAccount') END IS NULL
           AND CASE WHEN json_type(data, '$.data.model') = 'text' THEN json_extract(data, '$.data.model') END = 'claude-opus-5-5'
         LIMIT 1`,
      ),
    ).toContain("events_usage_replay");
    expect(
      planText(
        `SELECT thread_id, json_extract(data, '$.model') FROM threads
         WHERE machine_id = 'm1' AND json_valid(data) AND json_type(data, '$.model') = 'text'`,
      ),
    ).toContain("threads_usage_model");
  });

  test("metrics zone helpers match Intl.DateTimeFormat across DST transitions and non-hour offsets", () => {
    const zones = ["UTC", "America/New_York", "Europe/London", "Australia/Lord_Howe", "Asia/Kathmandu", "Pacific/Apia"];
    const dates: LocalDate[] = [
      { y: 2026, m: 3, d: 8 },
      { y: 2026, m: 3, d: 29 },
      { y: 2026, m: 4, d: 5 },
      { y: 2026, m: 10, d: 4 },
      { y: 2026, m: 10, d: 25 },
      { y: 2026, m: 11, d: 1 },
    ];
    for (const tz of zones) {
      const fmt = new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      });
      for (const d of dates) {
        const start = dayStart(d, tz);
        const next = dayStart(addDays(d, 1), tz);
        expect(localDate(start, tz)).toEqual(d);
        expect(localDate(start - 1, tz)).toEqual(addDays(d, -1));
        expect(localDate(next, tz)).toEqual(addDays(d, 1));
        const parts = Object.fromEntries(fmt.formatToParts(new Date(start)).map((p) => [p.type, p.value]));
        expect(`${parts.year}-${parts.month}-${parts.day}`).toBe(dateText(d));
      }
    }
  });

  test("hot read caches isolate caller grants and invalidate on DB writes", async () => {
    const restricted = {
      keyId: "key_other",
      name: "other",
      prefix: "fld_oth000",
      grants: [{ role: "read", machines: ["other-machine"] }],
      createdAt: "2026-12-01T12:00:00.000Z",
      kind: "human",
      person: { personId: "other-person", name: "Other" },
    } as Caller;
    const callTool = async (c: Caller, tool: string, input: Record<string, unknown>) => {
      const r = await tools.call(seeded.hub, c, tool, input);
      if ("error" in r) throw new Error(`${tool} failed: ${JSON.stringify(r.error)}`);
      return r.output as Record<string, unknown>;
    };

    // orders_board & agents_list: admin vs restricted caller never leak cached rows across grants.
    const adminOrders = await callTool(owner, "orders_board", {});
    const restrictedOrders = await callTool(restricted, "orders_board", {});
    expect((adminOrders.orders as unknown[]).length).toBeGreaterThan(0);
    expect((restrictedOrders.orders as unknown[]).length).toBe(0);

    const adminAgents = await callTool(owner, "agents_list", {});
    const restrictedAgents = await callTool(restricted, "agents_list", {});
    expect((adminAgents.agents as unknown[]).length).toBeGreaterThan(0);
    expect((restrictedAgents.agents as unknown[]).length).toBe(0);

    // requests_list: warm hit, then DB write invalidates immediately.
    const reqBefore = (await callTool(owner, "requests_list", { state: "open", limit: 100 })).requests as unknown[];
    const reqWarm = (await callTool(owner, "requests_list", { state: "open", limit: 100 })).requests as unknown[];
    expect(reqWarm).toEqual(reqBefore);
    const bot = fill.bot;
    const newReq = {
      requestId: "R99999",
      projectRef: bot,
      kind: "approval",
      state: "open",
      text: "Check cache invalidation",
      createdAt: new Date(seeded.hub.clock.now()).toISOString(),
    };
    seeded.hub.db.conn
      .query("INSERT INTO requests (n, project_key, kind, state, created_ms, data) VALUES (99999, ?1, 'approval', 'open', ?2, ?3)")
      .run(`${bot.machineId}/${bot.projectId}`, seeded.hub.clock.now(), JSON.stringify(newReq));
    try {
      const reqAfter = (await callTool(owner, "requests_list", { state: "open", limit: 100 })).requests as { requestId: string }[];
      expect(reqAfter.some((r) => r.requestId === "R99999")).toBe(true);
    } finally {
      seeded.hub.db.conn.query("DELETE FROM requests WHERE n = 99999").run();
    }

    // hub_info: warm hit + invalidates when a running task is inserted/removed.
    const infoBefore = await callTool(owner, "hub_info", {});
    expect(await callTool(owner, "hub_info", {})).toEqual(infoBefore);
    const busyCountBefore = (infoBefore.busy as unknown[]).length;
    const runningTask = {
      taskId: "T99999",
      projectRef: bot,
      title: "Busy check",
      kind: "write",
      state: "running",
      createdAt: new Date(seeded.hub.clock.now()).toISOString(),
      startedAt: new Date(seeded.hub.clock.now()).toISOString(),
    };
    seeded.hub.db.conn
      .query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, data) VALUES (99999, ?1, ?2, ?3, 'running', ?4)")
      .run(bot.machineId, bot.projectId, fill.order, JSON.stringify(runningTask));
    try {
      const infoDuring = await callTool(owner, "hub_info", {});
      expect((infoDuring.busy as unknown[]).length).toBe(busyCountBefore + 1);
    } finally {
      seeded.hub.db.conn.query("DELETE FROM tasks WHERE n = 99999").run();
    }
    expect(((await callTool(owner, "hub_info", {})).busy as unknown[]).length).toBe(busyCountBefore);

    // work_list: warm hit + invalidation on DB write.
    const workBefore = await callTool(owner, "work_list", { projectRef: bot });
    expect(await callTool(owner, "work_list", { projectRef: bot })).toEqual(workBefore);
    const workItemsBefore = (workBefore.items as unknown[]).length;
    const changeRow = {
      changeId: "C99999",
      projectRef: bot,
      workstreamId: fill.order,
      repo: "example/repo",
      prNumber: 99999,
      prUrl: "https://github.com/example/repo/pull/99999",
      branch: "feat/cache-check",
      state: "queued",
      trainOrder: 99999,
      createdAt: new Date(seeded.hub.clock.now()).toISOString(),
      updatedAt: new Date(seeded.hub.clock.now()).toISOString(),
    };
    seeded.hub.db.conn
      .query("INSERT INTO changes (n, repo, pr_number, state, machine_id, project_id, train_order, data) VALUES (99999, 'example/repo', 99999, 'queued', ?1, ?2, 99999, ?3)")
      .run(bot.machineId, bot.projectId, JSON.stringify(changeRow));
    try {
      const workAfter = await callTool(owner, "work_list", { projectRef: bot });
      expect((workAfter.items as unknown[]).length).toBeGreaterThanOrEqual(workItemsBefore);
      expect(await callTool(owner, "work_list", { projectRef: bot })).toEqual(workAfter);
    } finally {
      seeded.hub.db.conn.query("DELETE FROM changes WHERE n = 99999").run();
    }
  });

  test("names_get names agents and orders as their own reads do, and leaves out what isn't there or isn't the caller's", async () => {
    const conn = seeded.hub.db.conn;
    const agents = conn.query<{ n: number }, []>("SELECT n FROM tasks ORDER BY n DESC LIMIT 3").all().map((r) => `T${r.n}`);
    const named = await tools.call(seeded.hub, owner, "names_get", { ids: [...agents, fill.order, fill.order, "T999999", "W999999"] });
    if ("error" in named) throw new Error(JSON.stringify(named.error));
    const names = (named.output as { names: { id: string; title: string; projectRef: ProjectRef }[] }).names;
    expect(names.map((n) => n.id)).toEqual([...agents, fill.order]);
    for (const n of names) {
      const one = n.id.startsWith("T")
        ? ((await tools.call(seeded.hub, owner, "task_get", { taskId: n.id })) as { output: { task: { title: string; projectRef: ProjectRef } } }).output.task
        : ((await tools.call(seeded.hub, owner, "order_get", { workstreamId: n.id })) as { output: { order: { title: string; projectRef: ProjectRef } } }).output.order;
      expect({ title: n.title, projectRef: n.projectRef }).toEqual({ title: one.title, projectRef: one.projectRef });
    }
    const elsewhere = { ...owner, grants: [{ role: "read", machines: ["elsewhere"] }] } as Caller;
    expect(await tools.call(seeded.hub, elsewhere, "names_get", { ids: [...agents, fill.order] })).toMatchObject({ output: { names: [] } });
  });

  test("order_get preserves stored model and effort for an untracked lead thread", async () => {
    const conn = seeded.hub.db.conn;
    conn.run("SAVEPOINT lead_model_test");
    try {
      conn
        .query("UPDATE threads SET data = json_set(data, '$.model', ?1, '$.effort', ?2) WHERE thread_id LIKE 'lead-%'")
        .run("gpt-6.3-astra", "high");
      const res = await tools.call(seeded.hub, owner, "order_get", { workstreamId: fill.order });
      if ("error" in res) throw new Error(JSON.stringify(res.error));
      const lead = (res.output as { lead?: { model?: string; effort?: string } }).lead;
      expect(lead?.model).toBe("gpt-6.3-astra");
      expect(lead?.effort).toBe("high");
    } finally {
      conn.run("ROLLBACK TO lead_model_test; RELEASE lead_model_test");
    }
  });

  test("pr_list does not cache stale local rows when a change commits during GitHub fetch", async () => {
    const { hub, clock, done } = testHub();
    const localTools = new Registry();
    registerAll(localTools);
    const rec = new ChangeRecords(hub.db);
    const repo = "acme/web";
    const at = new Date(clock.now()).toISOString();
    rec.ensureTrain(repo, TEST_PROJECT, clock.now());
    let once = false;
    const gh = {
      async run() {
        if (!once) {
          once = true;
          rec.create({
            changeId: "X0",
            workstreamId: "W1",
            branch: "fleetd/test",
            createdAt: at,
            updatedAt: at,
            headSha: "b".repeat(40),
            prNumber: 7,
            prUrl: `https://github.com/${repo}/pull/7`,
            projectRef: TEST_PROJECT,
            repo,
            reviews: [],
            state: "queued",
          });
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } }),
          stderr: "",
        };
      },
    };
    hub.area("prs", () => new PrsGitHub(gh, clock));
    const listNums = async () => {
      const r = await localTools.call(hub, testCaller("read"), "pr_list", { projectRef: TEST_PROJECT });
      if ("error" in r) throw new Error(JSON.stringify(r.error));
      return (r.output as { prs: { number: number }[] }).prs.map((p) => p.number);
    };
    try {
      expect(await listNums()).toEqual([]);
      expect(await listNums()).toEqual([7]);
    } finally {
      done();
    }
  });

  test("resuming intros and handing off questions probe only project additions and the departing member's messages", async () => {
    const intros = await countSql(() => resumeIntros(seeded.hub, MACHINE));
    const handoff = await countSql(() => chat(seeded.hub).handOn({ personId: "former", name: "Former" }, owner.person!));
    expect(handoff.value).toEqual([]);
    const plans = (counts: Map<string, number>) => [...counts.keys()].map(planText).join(" | ");
    expect(plans(intros.bySql)).toContain("events_by_type (type=?)");
    expect(plans(handoff.bySql)).toContain("chat_messages_for_person (<expr>=?)");
  });
});

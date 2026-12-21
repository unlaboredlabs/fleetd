// The budgets of the reads the apps make most: the snapshot each connection opens with, and the reads the app makes
// again on every agent, order and change event (agents, orders, status, requests), on a seeded workspace
// (hub_seed.ts). Each read's warm call stays within its statement count, and no statement it runs walks
// a whole big table: the event log, the chats, the tasks, the Changes. A read that starts scanning one is fast on a
// test's small seed and slow on a team's year of them, so the plans are what catch it here, not the clock.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installSqlCounter, countSql } from "./sql_counter.ts";

installSqlCounter();

import type { Caller } from "../src/hub/api/registry.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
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
      plan = seeded.hub.db.conn.prepare<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all();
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

describe("hot reads", () => {
  for (const [idx, hot] of HOT.entries()) {
    const label = idx === 7 ? "requests_list (open)" : hot.tool;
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

  test("request-path queries use partial and covering indexes", () => {
    const planText = (sql: string) =>
      seeded.hub.db.conn
        .prepare<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
        .all()
        .map((r) => r.detail)
        .join(" | ");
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
        `SELECT json_extract(data, '$.data.workstreamIds') AS ids FROM events
         WHERE type = 'lead.woken' AND machine_id = 'm1' AND json_extract(data, '$.projectId') = 'p1'
           AND created_ms > 0 AND created_ms <= 100 AND json_extract(data, '$.data.workstreamIds') IS NOT NULL`,
      ),
    ).toContain("events_lead_woken");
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
  });
});

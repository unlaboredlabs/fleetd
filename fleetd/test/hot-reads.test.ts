// The budgets of the reads the apps make most: the snapshot each connection opens with, and the reads the app makes
// again on every agent, order and change event (agents, orders, status, requests), on a seeded workspace
// (hub_seed.ts). Each read's warm call stays within its statement count and its time, and no statement it runs walks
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
import { chat } from "../src/hub/chat/index.ts";
import { sweep } from "../src/hub/outage/index.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { MACHINE, seed, type Seeded } from "./hub_seed.ts";

/** The tables that grow with a workspace's age: a statement that walks one whole is a full scan. */
const BIG = ["events", "chat_messages", "tasks", "changes", "workstreams", "requests", "agent_messages"];

/**
 * Each hot read: its input, its warm call's statement budget (about 1.3 times today's on this seed, so a new statement
 * per order or per agent fails it) and its p50 budget in ms, many times today's few, against a slow machine.
 */
const HOT: { tool: string; input: (s: Fill) => Record<string, unknown>; queries: number; ms: number }[] = [
  { tool: "fleetd_status", input: () => ({}), queries: 100, ms: 40 },
  { tool: "hub_info", input: () => ({}), queries: 140, ms: 40 },
  { tool: "status_get", input: () => ({}), queries: 10, ms: 40 },
  { tool: "agents_list", input: () => ({}), queries: 130, ms: 40 },
  { tool: "orders_board", input: () => ({}), queries: 160, ms: 60 },
  { tool: "order_get", input: (s) => ({ workstreamId: s.order }), queries: 40, ms: 40 },
  { tool: "requests_list", input: () => ({}), queries: 35, ms: 40 },
  { tool: "memory_get", input: (s) => ({ projectRef: s.bot }), queries: 16, ms: 40 },
  { tool: "chat_history", input: (s) => ({ projectRef: s.bot, limit: 50 }), queries: 24, ms: 40 },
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
  for (const hot of HOT) {
    test(hot.tool, async () => {
      const input = hot.input(fill);
      const first = await tools.call(seeded.hub, owner, hot.tool, input);
      expect("output" in first ? "ok" : JSON.stringify(first)).toBe("ok");
      const warm = await countSql(() => tools.call(seeded.hub, owner, hot.tool, input));
      const ms: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        await tools.call(seeded.hub, owner, hot.tool, input);
        ms.push(performance.now() - t0);
      }
      const p50 = ms.sort((a, b) => a - b)[2]!;
      if (process.env.HOT_READS_PRINT) console.log(hot.tool, warm.queries, "queries", p50.toFixed(2), "ms", fullScans(warm.bySql));
      expect(fullScans(warm.bySql)).toEqual([]);
      expect(warm.queries).toBeLessThanOrEqual(hot.queries);
      expect(p50).toBeLessThan(hot.ms);
    });
  }

  test("the outage sweep, every 30 s, reads only the machines' link events", async () => {
    const swept = await countSql(() => sweep(seeded.hub));
    if (process.env.HOT_READS_PRINT) console.log("outage sweep", swept.queries, "queries", fullScans(swept.bySql));
    expect(fullScans(swept.bySql)).toEqual([]);
  });

  test("a lead's chat message is stamped without walking the log", async () => {
    const r = fill.bot;
    const added = await countSql(() => chat(seeded.hub).add(r, { author: "lead", text: "done: the PR is open" } as never));
    if (process.env.HOT_READS_PRINT) console.log("lead add", added.queries, "queries", fullScans(added.bySql));
    expect(fullScans(added.bySql)).toEqual([]);
    expect(added.queries).toBeLessThanOrEqual(20);
  });
});

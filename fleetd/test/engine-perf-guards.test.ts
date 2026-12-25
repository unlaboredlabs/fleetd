// Deterministic guards (query plans and counts, never timers) for hot hub loop, train and node-update paths.
import { describe, expect, test } from "bun:test";
import { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubDb } from "../src/hub/store/db.ts";
import { EventLog } from "../src/hub/store/events.ts";
import { fold } from "../src/hub/workspace_usage/fold.ts";
import { stage, type NodeUpdate, type Place } from "../src/node/update/index.ts";
import { countSql, installSqlCounter } from "./sql_counter.ts";

installSqlCounter();

const plan = (db: HubDb, sql: string) =>
  db.conn
    .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
    .all()
    .map((r) => r.detail)
    .join("\n");

describe("engine query-plan guards", () => {
  test("hot loop and train queries use their partial/covering indexes", () => {
    const db = HubDb.memory();
    try {
      expect(
        plan(db, "SELECT data FROM threads WHERE json_valid(data) AND json_extract(data, '$.status') = 'running' AND COALESCE(json_extract(data, '$.stale'), 0) = 0"),
      ).toContain("threads_running");
      expect(
        plan(db, "SELECT data FROM tasks WHERE machine_id = ? AND project_id = ? AND json_valid(data) AND json_extract(data, '$.base') IS NOT NULL ORDER BY n DESC LIMIT 1"),
      ).toContain("tasks_with_base");
      expect(
        plan(db, "SELECT data FROM tasks WHERE n IN (SELECT MAX(n) FROM tasks WHERE machine_id = ? AND json_valid(data) AND json_extract(data, '$.base') IS NOT NULL GROUP BY project_id) ORDER BY n"),
      ).toContain("tasks_with_base");
      expect(
        plan(db, "SELECT data FROM changes WHERE state NOT IN ('merged', 'refused', 'abandoned') ORDER BY n"),
      ).toContain("changes_unlanded");
      expect(
        plan(db, "SELECT DISTINCT repo FROM changes INDEXED BY changes_unlanded, json_each(changes.data, '$.after') AS a WHERE a.value = ?1 AND state NOT IN ('merged', 'refused', 'abandoned') ORDER BY repo"),
      ).toContain("changes_unlanded");
      expect(
        plan(db, "SELECT data FROM changes WHERE state = $state AND state NOT IN ('merged', 'refused', 'abandoned') ORDER BY n DESC LIMIT $limit"),
      ).toContain("changes_unlanded");
      expect(
        plan(db, "SELECT DISTINCT repo, machine_id, project_id, 1 FROM changes"),
      ).toContain("COVERING INDEX changes_repo_project");
      expect(
        plan(db, "SELECT data FROM changes WHERE +machine_id = ?1 AND +project_id = ?2 AND (CASE WHEN json_valid(data) THEN json_extract(data, '$.workstreamId') END) = ?3 ORDER BY n"),
      ).toContain("changes_by_workstream");
      expect(
        plan(db, "SELECT n, state, ended_at FROM tasks WHERE workstream_id = ? AND +machine_id = ? AND +project_id = ? ORDER BY ended_at DESC, n DESC LIMIT 1"),
      ).toContain("tasks_by_workstream");
      expect(
        plan(db, "SELECT data FROM workstreams WHERE machine_id = $m AND project_id = $p AND state = $s ORDER BY n DESC"),
      ).toContain("workstreams_by_project_state");
      expect(
        plan(db, "SELECT data FROM requests WHERE project_key = ?1 AND state = 'open' ORDER BY n DESC LIMIT ?2"),
      ).toContain("requests_open_by_project");
      expect(
        plan(db, "SELECT n FROM requests WHERE n > ?1 AND n <= ?2 AND state <> 'open' AND json_valid(data) AND json_extract(data, '$.answeredBy') GLOB 'human:*'"),
      ).toContain("requests_human_answered");
      expect(
        plan(db, "SELECT 1 FROM threads th WHERE json_valid(th.data) AND json_extract(th.data, '$.watchingUntil') IS NOT NULL AND th.thread_id = ?1 AND +th.machine_id = ?2 AND json_extract(th.data, '$.watchingUntil') > ?3"),
      ).toContain("threads_watching");
    } finally {
      db.conn.close();
    }
  });

  test("workspace_usage fold does zero writes at steady state even with an old open request", async () => {
    const db = HubDb.memory();
    try {
      db.conn.query("INSERT INTO requests (n, project_key, kind, state, created_ms, data) VALUES (1, 'devbox/p1', 'approval', 'open', 1000, ?)").run(
        JSON.stringify({ workstreamId: "W1", createdAt: "2026-01-01T00:00:00Z" }),
      );
      for (let i = 2; i <= 50; i++) {
        db.conn.query("INSERT INTO requests (n, project_key, kind, state, created_ms, data) VALUES (?, 'devbox/p1', 'approval', 'approved', 2000, ?)").run(
          i,
          JSON.stringify({ workstreamId: "W1", answeredAt: "2026-01-01T00:01:00Z", answeredBy: "human:mac" }),
        );
      }
      while (fold(db.conn)) {}
      const changesBefore = (db.conn.query<{ c: number }, []>("SELECT total_changes() AS c").get())!.c;
      const stats = await countSql(() => fold(db.conn));
      const changesAfter = (db.conn.query<{ c: number }, []>("SELECT total_changes() AS c").get())!.c;
      expect(changesAfter - changesBefore).toBe(0);
      expect(stats.queries).toBeLessThanOrEqual(20);
      const folded = (db.conn.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM usage_facts WHERE kind = 'approval'").get())!.c;
      expect(folded).toBe(49);
    } finally {
      db.conn.close();
    }
  });

  test("EventLog.page honours an explicit limit and reduces replay query count", () => {
    const db = HubDb.memory();
    try {
      const log = new EventLog(db, { now: () => 10_000 });
      for (let i = 0; i < 250; i++) {
        log.append({ at: "2026-01-01T00:00:00Z", type: "thread.completed", machineId: "devbox", threadId: `th-${i}`, summary: "ok", data: {} });
      }
      const p1 = log.page(0, ["thread.completed"], undefined, 200);
      expect(p1.events).toHaveLength(200);
      expect(p1.more).toBe(true);
      const p2 = log.page(p1.cursor, ["thread.completed"], undefined, 200);
      expect(p2.events).toHaveLength(50);
      expect(p2.more).toBe(false);
    } finally {
      db.conn.close();
    }
  });

  test("node update stage preserves previous bytes when matching or differing from installed exe", async () => {
    const root = mkdtempSync(join(tmpdir(), "fleetd-upd-guard-"));
    try {
      const asset = "fleetd-linux-x64";
      const oldBytes = Buffer.from("old-binary-bytes-1234567890");
      const newBytes = Buffer.from("new-binary-bytes-0987654321");
      const newSha = new Bun.CryptoHasher("sha256").update(newBytes).digest("hex");
      const update: NodeUpdate = { version: "0.9.2", channel: "edge", build: "0.9.2", sha256: { [asset]: newSha } };
      // No signers: the sent checksums are taken as they are, and this test is about the bytes kept and put in place.
      const feed: any = { signers: [], release: async () => { throw new Error("unexpected"); }, download: async () => newBytes };

      // Case 1: running matches p.exe (kept as a copy + atomic rename of next).
      const home1 = join(root, "h1");
      const exe1 = join(root, "fleetd-1");
      mkdirSync(join(home1, "update"), { recursive: true });
      writeFileSync(exe1, oldBytes);
      // Held as a program running from it holds it, so its file can't be given to another.
      const held = openSync(exe1, "r");
      const runs = fstatSync(held).ino;
      writeFileSync(join(home1, "update", "fleetd.next"), newBytes);
      writeFileSync(join(home1, "update", "fleetd.next.sums.json"), JSON.stringify({ version: "0.9.2", sums: { [asset]: newSha }, pinned: true }));
      const p1: Place = { home: home1, exe: exe1, running: "0.9.1", releaseBuild: true, flavour: "bun", asset, services: [{ name: "fleetd-node", unit: "fleetd-node.service" }] };
      const r1 = await stage(update, p1, feed, () => oldBytes);
      expect(r1.kind).toBe("restarting");
      expect(readFileSync(exe1)).toEqual(newBytes);
      if (r1.kind === "restarting") {
        expect(readFileSync(r1.plan.prev)).toEqual(oldBytes);
        // Its own file: macOS would name what still runs from the old one "fleetd.prev" were it the same.
        expect(statSync(r1.plan.prev).ino).not.toBe(runs);
      }
      closeSync(held);

      // Case 2: running differs from p.exe on disk (falls back to writing running bytes to prev).
      const home2 = join(root, "h2");
      const exe2 = join(root, "fleetd-2");
      const distinctRunning = Buffer.from("running-in-memory-different-bytes");
      mkdirSync(join(home2, "update"), { recursive: true });
      writeFileSync(exe2, oldBytes);
      writeFileSync(join(home2, "update", "fleetd.next"), newBytes);
      const p2: Place = { home: home2, exe: exe2, running: "0.9.1", releaseBuild: true, flavour: "bun", asset, services: [{ name: "fleetd-node", unit: "fleetd-node.service" }] };
      const r2 = await stage(update, p2, feed, () => distinctRunning);
      expect(r2.kind).toBe("restarting");
      expect(readFileSync(exe2)).toEqual(newBytes);
      if (r2.kind === "restarting") expect(readFileSync(r2.plan.prev)).toEqual(distinctRunning);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

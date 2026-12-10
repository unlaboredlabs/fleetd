// The time area (ingest.rs, store.rs, project.rs and src/tiles.rs tests).
import { expect, test } from "bun:test";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { events } from "../src/hub/store/events.ts";
import { closePrefix, ingestNode, type SpanWire, writeHub } from "../src/hub/time/ingest.ts";
import type { Row } from "../src/hub/time/model.ts";
import { criticalPath } from "../src/hub/time/path.ts";
import { projectSome } from "../src/hub/time/project.ts";
import { answer } from "../src/hub/time/reads.ts";
import { cursor, write } from "../src/hub/time/store.ts";
import { exclusive, tile } from "../src/shared/tiles.ts";
import type { Category, CriticalPath, SpanKind } from "../src/shared/contracts.ts";
import { caller, testHub } from "./hub-helpers.ts";


const row = (id: number, kind: SpanKind, lane: string, start: number, end: number, extra: Partial<Row> = {}): Row => ({
  id,
  kind,
  startMs: start,
  endMs: end,
  exclMs: end - start,
  lane,
  threadId: lane,
  status: "ok",
  extra: {},
  ...extra,
});
const path = (start: number, end: number, rows: Row[], waitsOn = new Map<string, string[]>()) => criticalPath({ startMs: start, endMs: end, rows, waitsOn });
const segs = (p: CriticalPath) => p.segments.map((s) => [s.lane, s.kind, s.startMs, s.endMs]);
const pathLen = (p: CriticalPath) => p.segments.reduce((n, s) => n + s.endMs - s.startMs, 0);
const total = (p: CriticalPath, cat: Category) => p.totals.find((t) => t.cat === cat)?.ms ?? 0;

test("tiles cover the window exactly; the higher rank, then the inner span, owns", () => {
  const claims = [
    { start: 10, end: 50, rank: 1 },
    { start: 20, end: 30, rank: 2 },
    { start: 40, end: 80, rank: 1 },
    { start: 90, end: 95, rank: 1 },
  ];
  expect(tile(claims, 0, 100)).toEqual([
    { start: 0, end: 10 },
    { owner: 0, start: 10, end: 20 },
    { owner: 1, start: 20, end: 30 },
    { owner: 0, start: 30, end: 40 },
    { owner: 2, start: 40, end: 80 },
    { start: 80, end: 90 },
    { owner: 3, start: 90, end: 95 },
    { start: 95, end: 100 },
  ]);
  expect(exclusive(claims, 0, 100)).toEqual({ excl: [20, 10, 40, 5], uncovered: 25 });
});

test("critical paths: serial, parallel, waits, gaps, ties, tiles, determinism", () => {
  let p = path(0, 30, [row(1, "tool.bash", "a", 0, 10), row(2, "model.output", "b", 10, 30)]);
  expect(segs(p)).toEqual([
    ["a", "tool.bash", 0, 10],
    ["b", "model.output", 10, 30],
  ]);
  expect(p.offPathMs).toBe(0);
  p = path(0, 30, [row(1, "tool.bash", "a", 0, 20), row(2, "tool.bash", "b", 0, 30)]);
  expect(segs(p)).toEqual([["b", "tool.bash", 0, 30]]);
  expect(p.offPathMs).toBe(20);
  p = path(0, 20, [row(1, "queue.slot", "a", 0, 10), row(2, "queue.slot", "b", 0, 10), row(3, "tool.bash", "a", 10, 20), row(4, "tool.bash", "b", 10, 20)]);
  expect([total(p, "queue"), pathLen(p), p.offPathMs]).toEqual([10, 20, 20]);
  p = path(0, 40, [row(1, "tool.bash", "a", 0, 10), row(2, "tool.bash", "b", 20, 30)]);
  expect(segs(p)).toEqual([
    ["a", "tool.bash", 0, 10],
    ["none", "gap", 10, 20],
    ["b", "tool.bash", 20, 30],
    ["none", "gap", 30, 40],
  ]);
  expect(p.nothingRunningMs).toBe(20);
  expect(segs(path(0, 10, [row(5, "model.output", "a", 0, 10), row(6, "wait.request", "b", 0, 10)]))[0]?.[1]).toBe("wait.request");
  expect(segs(path(0, 10, [row(8, "tool.bash", "a", 0, 10), row(7, "tool.read", "b", 0, 10)]))[0]?.[0]).toBe("b");
  const causal = path(0, 20, [row(1, "model.output", "lead", 0, 10), row(2, "wait.request", "other", 0, 10), row(3, "tool.bash", "task", 10, 20)], new Map([["task", ["lead"]]]));
  expect(segs(causal)[0]?.[0]).toBe("lead");
  p = path(0, 20, [row(1, "run", "a", 0, 20, { exclMs: 0 }), row(2, "tool.bash", "a", 2, 12), row(3, "wait.permission", "a", 4, 8)]);
  expect(segs(p)).toEqual([
    ["a", "runner.other", 0, 2],
    ["a", "tool.bash", 2, 4],
    ["a", "wait.permission", 4, 8],
    ["a", "tool.bash", 8, 12],
    ["a", "runner.other", 12, 20],
  ]);
  expect(total(p, "human")).toBe(4);
  const rows: Row[] = [];
  for (let i = 0; i < 200; i++) rows.push(row(i, "tool.bash", `l${i % 7}`, (i * 13) % 900, ((i * 13) % 900) + 50 + (i % 11)));
  const a = path(5, 1000, rows);
  expect(path(5, 1000, [...rows].reverse())).toEqual(a);
  expect(pathLen(a)).toBe(995);
  let t = 5;
  for (const s of a.segments) {
    expect(s.startMs).toBe(t);
    t = s.endMs;
  }
  expect(t).toBe(1000);
});


const wire = (key: string, kind: SpanKind, run: string, start: number, end: number, excl: number): SpanWire => ({
  key,
  kind,
  sessionId: "lead-1",
  runId: run,
  startMs: start,
  endMs: end,
  exclMs: excl,
  status: "ok",
});

const rollup = (db: HubDb, scope: string, id: string) =>
  db.all<{ ms: number; n: number }>("SELECT COALESCE(SUM(ms), 0) AS ms, COALESCE(SUM(n), 0) AS n FROM time_rollups WHERE scope = ?1 AND scope_id = ?2", [scope, id])[0];

test("a hub span counts once when it closes, and node stamps move onto the hub clock", () => {
  const db = HubDb.memory();
  db.transaction((c) => {
    writeHub(c, { src: "h", srcKey: "change/X1/reviewing/5", kind: "change.review", startMs: 5_000, ids: {}, lane: "change:acme/storefront#3", status: "ok" });
    expect(rollup(db, "fleet", "")).toEqual({ ms: 0, n: 0 });
    closePrefix(c, "change/X1/", 65_000);
    closePrefix(c, "change/X1/", 99_000);
    expect(rollup(db, "fleet", "")).toEqual({ ms: 60_000, n: 1 });
    ingestNode(c, "buildbox", 250, [wire("lead-1/t9", "tool.read", "r9", 1_000, 2_000, 1_000)]);
  });
  const stored = db.all<{ start_ms: number; extra: string }>("SELECT start_ms, extra FROM time_spans WHERE src_key = 'lead-1/t9'")[0];
  expect(stored?.start_ms).toBe(1_250);
  expect(stored?.extra).toContain('"nodeStartMs":1000');
});

test("thread_window needs read on the machine, and says why it can't reach an offline one", async () => {
  const { hub, done } = testHub();
  const tools = new Registry();
  registerAll(tools);
  const input = { machineId: "lab-a", threadId: "t1", itemId: "i1" };
  const none = { ...caller("read"), grants: [{ role: "read" as const, machines: ["lab-b"] }] };
  const refused = (await tools.call(hub, none, "thread_window", input)) as { error?: { kind: string; error?: { code: string } } };
  expect(refused.error?.error?.code).toBe("forbidden");
  const offline = (await tools.call(hub, caller("read"), "thread_window", input)) as { error?: { kind: string; error?: { code: string } } };
  expect(offline.error?.kind).toBe("tool");
  expect(offline.error?.error?.code).not.toBe("failed");
  done();
});

const queued = (hub: ReturnType<typeof testHub>["hub"], n: number, type = "task.queued") => {
  for (let i = 1; i <= n; i++) {
    events(hub).append({ at: "2026-11-08T10:00:00.000Z", type: type as never, summary: type, data: { taskId: `T${i}` } });
  }
};
const openQueues = (hub: ReturnType<typeof testHub>["hub"]) =>
  (hub.db.conn.query("SELECT count(*) AS n FROM time_spans WHERE src = 'h' AND end_ms IS NULL").get() as { n: number }).n;

test("one projector step is at least one event and at most a page, the cursor at the last event applied", () => {
  const { hub, done } = testHub();
  queued(hub, 150);
  const seqs = (hub.db.conn.query("SELECT seq FROM events ORDER BY seq").all() as { seq: number }[]).map((r) => r.seq);
  // A budget already spent still applies one event.
  expect(projectSome(hub, 0)).toBe(true);
  expect(cursor(hub.db.conn, "events")).toBe(seqs[0]);
  expect(openQueues(hub)).toBe(1);
  expect(projectSome(hub, Number.POSITIVE_INFINITY)).toBe(true);
  expect(cursor(hub.db.conn, "events")).toBe(seqs[100]);
  expect(projectSome(hub, Number.POSITIVE_INFINITY)).toBe(false);
  expect(cursor(hub.db.conn, "events")).toBe(seqs[149]);
  expect(openQueues(hub)).toBe(150);
  expect(projectSome(hub, Number.POSITIVE_INFINITY)).toBe(false);
  done();
});

test("time_breakdown cache invalidates on in-place span closure, order closure, and settings updates within the same minute", () => {
  const c = HubDb.memory().conn;
  const now = Date.UTC(2026, 11, 10, 12, 0, 10);
  const admin = caller("admin");
  c.query("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (1, 'm1', 'p1', 'running', '{}')").run();
  c.query("INSERT INTO time_orders (workstream_id, machine_id, project_id, start_ms) VALUES (?1, ?2, ?3, ?4)").run("W1", "m1", "p1", now - 20_000);
  const ids = { machineId: "m1", projectId: "p1", workstreamId: "W1", taskId: "T1" };
  write(c, { src: "hub", srcKey: "s0", kind: "tool.bash", startMs: now - 15_000, endMs: now - 10_000, status: "ok", lane: "thread:m1:th1", ids });
  write(c, { src: "hub", srcKey: "s1", kind: "tool.bash", startMs: now - 4_000, status: "incomplete", lane: "thread:m1:th1", ids });

  const input = { scope: { kind: "order" as const, workstreamId: "W1" }, since: new Date(now - 60_000).toISOString() };
  const before = answer(c, { tool: "time_breakdown", input, caller: admin, now }) as { wallMs: number; agentMs: number; storedBytes?: number };
  expect([before.wallMs, before.agentMs]).toEqual([20_000, 9_000]);

  // Close the running span and order in-place within the same minute bucket.
  write(c, { src: "hub", srcKey: "s1", kind: "tool.bash", startMs: now - 4_000, endMs: now + 2_000, status: "ok", lane: "thread:m1:th1", ids });
  c.query("UPDATE time_orders SET end_ms = ?2 WHERE workstream_id = ?1").run("W1", now + 2_000);
  const after = answer(c, { tool: "time_breakdown", input, caller: admin, now: now + 5_000 }) as { wallMs: number; agentMs: number };
  expect([after.wallMs, after.agentMs]).toEqual([22_000, 11_000]);

  // Changing time_settings also invalidates the cached answer.
  c.query("INSERT INTO time_settings (key, value) VALUES ('stored_bytes', 12345) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  const afterSettings = answer(c, { tool: "time_breakdown", input, caller: admin, now: now + 5_000 }) as { storedBytes?: number };
  expect(afterSettings.storedBytes).toBe(12345);
});

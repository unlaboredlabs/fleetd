// Deterministic regression guards for CLI startup, hub startup event queries, and dry-run binary resolution.
// Uses static import inspection, SQLite EXPLAIN QUERY PLAN, and exact outputs rather than wall-clock timings.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { resolve, Stop } from "../../src/cli/setup/machine.ts";
import { connectTo } from "../../src/cli/setup/doctor.ts";
import { HubDb } from "../../src/hub/store/db.ts";
import { EventLog, type NewEvent } from "../../src/hub/store/events.ts";
import { failedStarts } from "../../src/hub/leads/start_retry.ts";
import { signedOut } from "../../src/hub/leads/signed_in.ts";
import { Hub } from "../../src/hub/api/hub.ts";
import type { StoredLead } from "../../src/hub/leads/stored.ts";
import type { KnownHubEventType } from "../../src/shared/contracts.ts";

const SRC = resolvePath(import.meta.dir, "../../src");

/** Specifiers of static value `import` / `export ... from` statements (ignores `import type` and dynamic `import()`). */
function staticValueImports(relPath: string): string[] {
  const src = readFileSync(join(SRC, relPath), "utf8");
  const out: string[] = [];
  const re = /^\s*(?:import|export)\s+(?!type\b)(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gm;
  for (let m; (m = re.exec(src)); ) {
    const stmt = m[0];
    if (stmt.includes("{") && stmt.includes("}")) {
      const inner = stmt.slice(stmt.indexOf("{") + 1, stmt.lastIndexOf("}"));
      const specs = inner.split(",").map((s) => s.trim()).filter(Boolean);
      const hasDefault = /^\s*import\s+(?!\{|\*)/.test(stmt);
      if (!hasDefault && specs.length > 0 && specs.every((s) => /^type\s+/.test(s))) continue;
    }
    out.push(m[1]!);
  }
  return out;
}

test("cold-path CLI, hub store, and node entrypoints do not statically import heavy modules", () => {
  expect(staticValueImports("cli/setup/units.ts")).not.toContain("../pair.ts");
  expect(staticValueImports("cli/setup/units.ts")).not.toContain("../store.ts");

  const cliStore = staticValueImports("cli/store.ts");
  expect(cliStore).not.toContain("../hub/backup/index.ts");
  expect(cliStore).not.toContain("../hub/auth/nodes.ts");
  expect(cliStore).not.toContain("../hub/hosted_gone/index.ts");

  const doctor = staticValueImports("cli/setup/doctor.ts");
  expect(doctor).not.toContain("../store.ts");
  expect(doctor).not.toContain("../../hub/backup/index.ts");

  const hubStore = staticValueImports("hub/store/hub_store.ts");
  expect(hubStore).not.toContain("../projects/avatar.ts");
  expect(hubStore).not.toContain("../projects/icon.ts");

  const boxRtc = staticValueImports("node/browser/box_rtc.ts");
  expect(boxRtc).not.toContain("../rtc/index.ts");
  expect(boxRtc).not.toContain("./box_driver.ts");

  const machine = staticValueImports("cli/setup/machine.ts");
  expect(machine).not.toContain("../../hub/auth/nodes.ts");
  expect(machine).not.toContain("../../hub/project_lead/erase.ts");
});

const ev = (type: KnownHubEventType, projectId: string, threadId: string, data: Record<string, unknown> = {}): NewEvent => ({
  at: "2026-12-01T00:00:00.000Z",
  type,
  machineId: "devbox",
  projectId,
  threadId,
  summary: type,
  data,
});

test("EventLog.threadEndsPage uses events_thread_ends index and paginates newest-first for one thread", () => {
  const db = HubDb.memory();
  const log = new EventLog(db, { now: () => Date.UTC(2026, 11, 1) });
  for (let i = 0; i < 5; i++) log.append(ev("thread.failed", "p1", "other", { i }));
  log.append(ev("thread.failed", "p2", "t1", { wrongProject: true }));
  const s1 = log.append(ev("thread.completed", "p1", "t1")).seq;
  log.append(ev("thread.started", "p1", "t1"));
  const s2 = log.append(ev("thread.failed", "p1", "t1", { n: 2 })).seq;
  const s3 = log.append(ev("thread.failed", "p1", "t1", { n: 3 })).seq;

  const p1 = log.threadEndsPage({ machineId: "devbox", projectId: "p1" }, "t1", ["thread.failed", "thread.completed"], undefined, 2);
  expect(p1.events.map((e) => e.seq)).toEqual([s3, s2]);
  expect(p1.more).toBe(true);

  const p2 = log.threadEndsPage({ machineId: "devbox", projectId: "p1" }, "t1", ["thread.failed", "thread.completed"], p1.events.at(-1)!.seq, 2);
  expect(p2.events.map((e) => e.seq)).toEqual([s1]);
  expect(p2.more).toBe(false);

  expect(log.threadEndsPage({ machineId: "devbox", projectId: "p1" }, "t1", [], undefined, 2)).toEqual({ events: [], more: false });

  const plan = db
    .all<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT seq, data FROM events
       WHERE type IN ('thread.completed', 'thread.failed', 'thread.interrupted', 'thread.usage_limited')
         AND machine_id = $machine AND json_extract(data, '$.threadId') = $thread
         AND seq < COALESCE($before, 9223372036854775807)
         AND type IN (SELECT value FROM json_each($types)) AND +json_extract(data, '$.projectId') = $project
       ORDER BY seq DESC LIMIT $limit`,
      {
        machine: "devbox",
        thread: "t1",
        before: null,
        types: JSON.stringify(["thread.failed", "thread.completed"]),
        project: "p1",
        limit: 9,
      },
    )
    .map((r) => r.detail)
    .join(" | ");
  expect(plan).toContain("events_thread_ends");
  expect(plan).not.toContain("events_by_project");
  expect(plan).not.toContain("SCAN events");
  db.conn.close();
});

test("failedStarts and signedOut stop at thread.completed and paginate past the first page", () => {
  const dir = mkdtempSync(join(tmpdir(), "fleetd-guard-hub-"));
  const db = HubDb.memory();
  const hub = new Hub({ home: dir, listen: { host: "127.0.0.1", port: 0 } }, db, { now: () => Date.UTC(2026, 11, 1) });
  try {
    const log = new EventLog(db, hub.clock);
    hub.area("events", () => log);
    const lead = {
      projectRef: { machineId: "devbox", projectId: "p1" },
      threadId: "t1",
    } as StoredLead;

    // 10 consecutive not_started failures after a completed turn (spans FIRST_PAGE = 8).
    log.append(ev("thread.completed", "p1", "t1"));
    for (let i = 0; i < 10; i++) {
      log.append(ev("thread.failed", "p1", "t1", { runId: `r${i}`, error: { class: "sandbox", message: "box failed" } }));
    }
    expect(failedStarts(hub, lead)?.n).toBe(10);

    // A newer completed turn resets failedStarts.
    log.append(ev("thread.completed", "p1", "t1"));
    expect(failedStarts(hub, lead)).toBeUndefined();

    // A signed_out failure flips signedOut to true; another thread does not affect it.
    expect(signedOut(hub, lead)).toBe(false);
    log.append(ev("thread.failed", "p1", "t1", { runId: "auth-1", error: { class: "auth", message: "signed out" } }));
    log.append(ev("thread.completed", "p1", "other"));
    expect(signedOut(hub, lead)).toBe(true);
  } finally {
    db.conn.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("machine add resolve skips reading/hashing the binary on --dry-run", () => {
  const dir = mkdtempSync(join(tmpdir(), "fleetd-guard-bin-"));
  const hubDir = join(dir, "hub");
  const exe = join(dir, "fleetd");
  const payload = Buffer.from("fleetd-test-binary-bytes");
  writeFileSync(exe, payload, { mode: 0o755 });
  mkdirSync(hubDir, { recursive: true });
  writeFileSync(join(hubDir, "setup.json"), JSON.stringify({ listen: "127.0.0.1:4790", url: "http://127.0.0.1:4790", machines: {} }));
  const prevHome = process.env.FLEETD_HOME;
  process.env.FLEETD_HOME = dir;
  try {
    const base = {
      host: undefined,
      machineId: "devbox",
      hubUrl: "http://127.0.0.1:4790",
      enroll: { kind: "hub" as const },
      noService: true,
      mac: false,
    };
    const dry = resolve({ ...base, dryRun: true }, exe);
    expect(dry.binary.length).toBe(0);
    expect(dry.input.binaryDigest).toBe("");
    expect(dry.binarySize).toBe(statSync(exe).size);

    const real = resolve({ ...base, dryRun: false }, exe);
    expect(real.binary.length).toBe(payload.length);
    expect(real.input.binaryDigest).toBe(new Bun.CryptoHasher("sha256").update(payload).digest("hex"));
    expect(real.binarySize).toBe(payload.length);

    expect(() => resolve({ ...base, dryRun: true }, join(dir, "missing"))).toThrow(Stop);
    expect(() => resolve({ ...base, dryRun: true }, join(dir, "missing"))).toThrow(/is unreadable/);
  } finally {
    if (prevHome === undefined) delete process.env.FLEETD_HOME;
    else process.env.FLEETD_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor.connectTo uses a valid cached cli.key without opening hub.sqlite", async () => {
  const home = mkdtempSync(join(tmpdir(), "fleetd-guard-doc-"));
  const key = `fld_${"a".repeat(52)}`;
  writeFileSync(join(home, "hub.sqlite"), "not-a-sqlite-database");
  writeFileSync(join(home, "cli.key"), `${key}\n`, { mode: 0o600 });
  const seenAuth: (string | null)[] = [];
  let reject = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      seenAuth.push(req.headers.get("authorization"));
      if (reject) return new Response("unauthorized", { status: 401 });
      const body = (await req.json()) as { id?: number; method?: string };
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      return Response.json({
        jsonrpc: "2.0",
        id: body.id ?? 0,
        result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "mock", version: "0.0.0" } },
      });
    },
  });
  try {
    writeFileSync(join(home, "setup.json"), JSON.stringify({ listen: `127.0.0.1:${server.port}`, url: `http://127.0.0.1:${server.port}`, machines: {} }));
    const client = await connectTo(home, undefined, "fleetd-test");
    expect(seenAuth[0]).toBe(`Bearer ${key}`);
    expect(client.server).toBe("mock 0.0.0");

    // A 401 falls back to cliKey (which opens hub.sqlite and reports the unreadable file).
    reject = true;
    await expect(connectTo(home, undefined, "fleetd-test")).rejects.toMatchObject({ message: expect.stringMatching(/database|sqlite|file is not a database/i) });
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

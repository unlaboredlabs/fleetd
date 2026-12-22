import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { buildHour, saveHour } from "../src/hub/time/hours.ts";
import { answer } from "../src/hub/time/reads.ts";
import { DAY, HOUR, prune, resetHours, spansRevision, write } from "../src/hub/time/store.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { caller, testHub } from "./hub-helpers.ts";
import { countSql, installSqlCounter } from "./sql_counter.ts";

test("recent machine spans page by id across open and closed intervals", () => {
  const { hub, done } = testHub();
  const now = hub.clock.now();
  const since = now - 60_000;
  try {
    hub.db.transaction((conn) => {
      const add = (lane: string, startMs: number, endMs?: number, machineId = "devbox") => write(conn, {
        src: "h", srcKey: lane, lane, ids: { machineId }, kind: "ci.check", status: "ok", startMs, endMs,
      });
      add("before", since - 10, since - 1);
      add("open", since - 20);
      add("other", since, now, "other");
      add("boundary", since - 10, since);
      add("future", now);
    });
    const page = (afterId?: number) => answer(hub.db.conn, {
      tool: "time_spans", caller: caller("read"), now,
      input: { scope: { kind: "machine", machineId: "devbox" }, since: new Date(since).toISOString(), kinds: ["ci.check"], limit: 1, afterId },
    }) as { nextAfterId?: number; spans: { lane: string }[] };
    const first = page();
    expect(first.spans.map((span) => span.lane)).toEqual(["open"]);
    const last = page(first.nextAfterId);
    expect(last.spans.map((span) => span.lane)).toEqual(["boundary"]);
    expect(last.nextAfterId).toBeUndefined();
  } finally {
    done();
  }
});

test("historical Time lists page across kinds and keep mixed filters and machine boundaries", () => {
  const { hub, done } = testHub();
  const now = hub.clock.now();
  const since = now - 7 * 86_400_000;
  try {
    hub.db.transaction((conn) => {
      const add = (lane: string, kind: "ci.check" | "wait.request" | "tool.bash", machineId = "devbox") => write(conn, {
        src: "h", srcKey: lane, lane, ids: { machineId }, kind, status: "ok", startMs: since - 1,
        endMs: lane === "open" ? undefined : since,
      });
      add("open", "ci.check");
      add("other", "wait.request", "other");
      add("command", "tool.bash");
      add("boundary", "wait.request");
    });
    const page = (kinds: ("ci.check" | "wait.request" | "tool.bash")[], afterId?: number) => answer(hub.db.conn, {
      tool: "time_spans", caller: caller("read"), now,
      input: { scope: { kind: "machine", machineId: "devbox" }, since: new Date(since).toISOString(), kinds, limit: 1, afterId },
    }) as { nextAfterId?: number; spans: { lane: string }[] };
    const first = page(["wait.request", "ci.check"]);
    expect(first.spans.map((span) => span.lane)).toEqual(["open"]);
    expect(page(["wait.request", "ci.check"], first.nextAfterId).spans.map((span) => span.lane)).toEqual(["boundary"]);
    expect(page(["tool.bash", "wait.request"]).spans.map((span) => span.lane)).toEqual(["command"]);
    const mixed = page(["tool.bash", "ci.check"]);
    expect(mixed.spans.map((span) => span.lane)).toEqual(["open"]);
    expect(page(["tool.bash", "ci.check"], mixed.nextAfterId).spans.map((span) => span.lane)).toEqual(["command"]);
  } finally {
    done();
  }
});

test("a thread split between a digest and live commands keeps every machine", () => {
  const { hub, done } = testHub();
  const now = hub.clock.now();
  const hour = Math.floor(now / 3_600_000) - 1;
  const since = hour * 3_600_000;
  try {
    hub.db.transaction((conn) => {
      const add = (machineId: string, offset: number, threadId = "shared") => write(conn, {
        src: `n:${machineId}`, srcKey: `${offset}`, lane: threadId, ids: { machineId, threadId }, kind: "tool.bash",
        label: "bun test", status: "ok", startMs: since + offset, endMs: since + offset + 1,
      });
      add("devbox", 1);
      saveHour(conn, buildHour(conn, hour), now);
      add("other", 2);
      add("other", 3, "unrelated");
      add("third", 4);
    });
    const output = answer(hub.db.conn, {
      tool: "time_breakdown", caller: caller("read"), now, input: { scope: { kind: "fleet" }, since: new Date(since).toISOString() },
    });
    expect(output).toMatchObject({ repeated: [{ threadId: "shared", n: 3, totalMs: 3 }] });
  } finally {
    done();
  }
});

test("cached Time reads see writes on either connection and forget rolled-back changes", () => {
  const { hub, done } = testHub();
  const reader = new Database(hub.db.path!, { readonly: true });
  const writer = hub.db.conn;
  const now = hub.clock.now();
  const read = (conn: Database) => answer(conn, {
    tool: "time_breakdown", caller: caller("read"), now,
    input: { scope: { kind: "fleet" }, since: new Date(now - 60_000).toISOString() },
  });
  const setDays = (days: number) => writer.query("INSERT OR REPLACE INTO time_settings VALUES ('retention_days', ?)").run(days);
  try {
    setDays(30);
    for (const conn of [reader, writer]) expect(read(conn)).toMatchObject({ retentionDays: 30 });
    setDays(60);
    for (const conn of [reader, writer]) expect(read(conn)).toMatchObject({ retentionDays: 60 });
    writer.run("BEGIN");
    setDays(90);
    expect(read(writer)).toMatchObject({ retentionDays: 90 });
    writer.run("ROLLBACK");
    expect(read(writer)).toMatchObject({ retentionDays: 60 });
  } finally {
    reader.close();
    done();
  }
});

test("cached Time totals follow the narrowed scope when a day's work moves between machines", () => {
  const { hub, done } = testHub();
  const reader = new Database(hub.db.path!, { readonly: true });
  const writer = hub.db.conn;
  const now = hub.clock.now();
  const day = Math.floor(now / DAY) - 1;
  const since = new Date(day * DAY).toISOString();
  const read = (machineId: string) => answer(reader, {
    tool: "time_breakdown", caller: caller("read"), now,
    input: { scope: { kind: "fleet" }, filters: { machineId }, since },
  });
  try {
    writer.query("INSERT INTO time_rollups VALUES (?, 'machine', 'devbox', 1, 10, 500, 1)").run(day);
    expect(read("devbox")).toMatchObject({ agentMs: 500 });
    expect(read("other")).toMatchObject({ agentMs: 0 });
    writer.run("UPDATE time_rollups SET scope_id = 'other' WHERE scope = 'machine'");
    expect(read("devbox")).toMatchObject({ agentMs: 0 });
    expect(read("other")).toMatchObject({ agentMs: 500 });
  } finally {
    reader.close();
    done();
  }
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

test("time caches invalidate on span insert, open-span close, resetHours, and shifting until", () => {
  const { hub, done } = testHub();
  const HOUR = 3_600_000;
  const baseHour = Math.floor(hub.clock.now() / HOUR) - 4;
  const h0 = baseHour * HOUR;
  try {
    // Seed 3 built interior hours (baseHour .. baseHour+2) + 1 unbuilt live hour (baseHour+3).
    hub.db.transaction((conn) => {
      for (let i = 0; i < 3; i++) {
        const start = (baseHour + i) * HOUR + 1_000;
        write(conn, {
          src: "n:devbox",
          srcKey: `cmd-${i}`,
          lane: "t1",
          ids: { machineId: "devbox", projectId: "p1", threadId: "t1" },
          kind: "tool.bash",
          label: "bun test",
          status: "ok",
          startMs: start,
          endMs: start + 500,
        });
        saveHour(conn, buildHour(conn, baseHour + i), h0 + 4 * HOUR);
      }
      // Open span in the live hour.
      write(conn, {
        src: "n:devbox",
        srcKey: "live-open",
        lane: "t1",
        ids: { machineId: "devbox", projectId: "p1", threadId: "t1" },
        kind: "tool.bash",
        label: "bun test",
        status: "ok",
        startMs: (baseHour + 3) * HOUR + 1_000,
      });
    });

    const readBreak = (untilMs: number) =>
      answer(hub.db.conn, {
        tool: "time_breakdown",
        caller: caller("read"),
        now: untilMs,
        input: { scope: { kind: "fleet" }, since: new Date(h0).toISOString(), until: new Date(untilMs).toISOString() },
      }) as { topCommands: { label: string; n: number; totalMs: number }[] };

    const t1 = (baseHour + 3) * HOUR + 2_000;
    const t2 = (baseHour + 3) * HOUR + 3_500;
    expect(readBreak(t1).topCommands[0]).toMatchObject({ label: "bun test", n: 4, totalMs: 2_500 });
    // Shifting `until` updates the open span duration without serving stale cached duration.
    expect(readBreak(t2).topCommands[0]).toMatchObject({ label: "bun test", n: 4, totalMs: 4_000 });

    // Closing the open span invalidates the live-hour and command-label caches.
    hub.db.conn.query("UPDATE time_spans SET end_ms = ?1 WHERE src_key = 'live-open'").run((baseHour + 3) * HOUR + 1_200);
    expect(readBreak(t2).topCommands[0]).toMatchObject({ label: "bun test", n: 4, totalMs: 1_700 });

    // Inserting a new span in an interior hour + resetHours invalidates the interior digest cache.
    hub.db.transaction((conn) => {
      const start = (baseHour + 1) * HOUR + 5_000;
      write(conn, {
        src: "n:devbox",
        srcKey: "cmd-new",
        lane: "t1",
        ids: { machineId: "devbox", projectId: "p1", threadId: "t1" },
        kind: "tool.bash",
        label: "bun test",
        status: "ok",
        startMs: start,
        endMs: start + 300,
      });
      resetHours(conn, [baseHour + 1]);
    });
    expect(readBreak(t2).topCommands[0]).toMatchObject({ label: "bun test", n: 5, totalMs: 2_000 });
  } finally {
    done();
  }
});

test("long unbuilt gap in 90-day Time read queries once rather than once per hour", async () => {
  installSqlCounter();
  const { hub, done } = testHub();
  const HOUR = 3_600_000;
  const now = hub.clock.now();
  const recentHour = Math.floor(now / HOUR) - 1;
  try {
    hub.db.transaction((conn) => {
      write(conn, {
        src: "n:devbox",
        srcKey: "recent",
        lane: "t1",
        ids: { machineId: "devbox", projectId: "p1", threadId: "t1" },
        kind: "tool.bash",
        label: "bun test",
        status: "ok",
        startMs: recentHour * HOUR + 1_000,
        endMs: recentHour * HOUR + 1_500,
      });
      saveHour(conn, buildHour(conn, recentHour), now);
    });
    const res = await countSql(() =>
      answer(hub.db.conn, {
        tool: "time_breakdown",
        caller: caller("read"),
        now,
        input: { scope: { kind: "project", projectRef: { machineId: "devbox", projectId: "p1" } }, since: new Date(now - 90 * 86_400_000).toISOString() },
      }),
    );
    expect(res.queries).toBeLessThan(30);
  } finally {
    done();
  }
});

test("pruning out-of-order spans invalidates spansRevision and cached command breakdown", () => {
  const { hub, done } = testHub();
  const now = hub.clock.now();
  const cut = now - 30 * DAY;
  const c = hub.db.conn;
  const iso = (ms: number) => new Date(ms).toISOString();
  try {
    for (const startMs of [cut + 120_000, cut - 60_000, cut + 180_000]) {
      write(c, {
        src: "n:devbox",
        srcKey: String(startMs),
        lane: "a",
        ids: { machineId: "devbox", threadId: "s" },
        kind: "tool.bash",
        label: "bun test",
        status: "ok",
        startMs,
        endMs: startMs + 9_000,
      });
    }
    const cutHour = Math.floor(cut / HOUR);
    for (const h of [cutHour - 1, cutHour]) saveHour(c, buildHour(c, h), now - 1_000);
    const job = {
      tool: "time_breakdown" as const,
      caller: caller("read"),
      now: now - 1_000,
      input: { scope: { kind: "fleet" as const }, since: iso(cut - HOUR), until: iso(cut + HOUR) },
    };
    const revBefore = spansRevision(c);
    const before = answer(c, job) as { topCommands: { label: string; n: number; totalMs: number }[] };
    expect(before.topCommands[0]).toMatchObject({ label: "bun test", n: 3, totalMs: 27_000 });

    prune(c, now);
    job.now = now;
    expect(spansRevision(c)).not.toBe(revBefore);
    const after = answer(c, job) as { topCommands: { label: string; n: number; totalMs: number }[] };
    const uncached = answer(c, job, true) as { topCommands: { label: string; n: number; totalMs: number }[] };
    expect(after.topCommands[0]).toMatchObject({ label: "bun test", n: 2, totalMs: 18_000 });
    expect(after.topCommands).toEqual(uncached.topCommands);
  } finally {
    done();
  }
});

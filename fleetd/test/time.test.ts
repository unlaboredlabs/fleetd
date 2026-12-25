import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { buildHour, saveHour } from "../src/hub/time/hours.ts";
import { kindCode } from "../src/hub/time/kinds.ts";
import { closeLeftParks, projectSome } from "../src/hub/time/project.ts";
import { answer } from "../src/hub/time/reads.ts";
import { DAY, HOUR, prune, resetHours, spansRevision, write } from "../src/hub/time/store.ts";
import { events } from "../src/hub/store/events.ts";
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

test("project-scoped time reads never scan time_spans_by_project and compare uses rollups for interior whole days", async () => {
  installSqlCounter();
  const { hub, done } = testHub();
  const c = hub.db.conn;
  const iso = (ms: number) => new Date(ms).toISOString();
  try {
    // Anchor on a clean UTC day boundary + 4h30m so compare spans 2 interior whole days plus partial edges.
    const day0 = Math.floor(hub.clock.now() / DAY) - 6;
    const now = (day0 + 6) * DAY + 4 * HOUR + 30 * 60_000;
    const curSince = now - 3 * DAY;
    const cmpSince = now - 6 * DAY;
    const cmpUntil = curSince;

    hub.db.transaction((conn) => {
      for (let d = day0; d <= day0 + 6; d++) {
        for (const hOff of [1, 6, 14]) {
          const start = d * DAY + hOff * HOUR + 1_000;
          if (start >= now - 10_000) continue;
          write(conn, {
            src: "n:devbox",
            srcKey: `cmd-${d}-${hOff}`,
            lane: `t-${d}`,
            ids: { machineId: "devbox", projectId: "p1", threadId: `t-${d}`, role: "implementer" },
            kind: "tool.bash",
            label: "bun test",
            status: "ok",
            startMs: start,
            endMs: start + 2_000,
          });
          write(conn, {
            src: "n:devbox",
            srcKey: `gap-${d}-${hOff}`,
            lane: `t-${d}`,
            ids: { machineId: "devbox", projectId: "p1", threadId: `t-${d}` },
            kind: "gap",
            status: "ok",
            startMs: start + 5_000,
            endMs: start + 6_000,
          });
        }
      }
      // Build all closed hours before the live hour (write() maintains time_rollups automatically).
      const liveHour = Math.floor(now / HOUR);
      for (let h = Math.floor(cmpSince / HOUR); h < liveHour; h++) {
        saveHour(conn, buildHour(conn, h), now);
      }
      // One span in the live unbuilt hour.
      write(conn, {
        src: "n:devbox",
        srcKey: "live-cmd",
        lane: "t-live",
        ids: { machineId: "devbox", projectId: "p1", threadId: "t-live", role: "implementer" },
        kind: "tool.bash",
        label: "bun test",
        status: "ok",
        startMs: liveHour * HOUR + 1_000,
        endMs: liveHour * HOUR + 3_000,
      });
    });

    const input = {
      scope: { kind: "project" as const, projectRef: { machineId: "devbox", projectId: "p1" } },
      since: iso(curSince),
      compare: { since: iso(cmpSince), until: iso(cmpUntil) },
    };
    const counted = await countSql(() => {
      answer(c, { tool: "time_breakdown", caller: caller("read"), now, input });
      answer(c, { tool: "time_insights", caller: caller("read"), now, input });
    });

    const spanSqls = [...counted.bySql.keys()].filter((sql) => /\bFROM\s+time_spans\b/iu.test(sql));
    expect(spanSqls.length).toBeGreaterThan(0);
    for (const sql of spanSqls) {
      const plan = c.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
      const details = plan.map((r) => r.detail).join("\n");
      expect(details, `SQL should not scan time_spans_by_project:\n${sql}\n${details}`).not.toContain("time_spans_by_project");
    }
  } finally {
    done();
  }
});

test("fast time_breakdown and time_insights match spansOnly identically across scopes with compare", () => {
  const { hub, done } = testHub();
  const c = hub.db.conn;
  const iso = (ms: number) => new Date(ms).toISOString();
  try {
    const day0 = Math.floor(hub.clock.now() / DAY) - 4;
    const now = (day0 + 4) * DAY + 3 * HOUR + 20 * 60_000;
    const curSince = now - 2 * DAY;
    const cmpSince = now - 4 * DAY;
    const cmpUntil = curSince;

    hub.db.transaction((conn) => {
      const projects = [
        { machineId: "devbox", projectId: "bot-a", role: "implementer" as const },
        { machineId: "devbox", projectId: "bot-b", role: "reviewer" as const },
        { machineId: "other", projectId: "bot-c", role: "implementer" as const },
      ];
      let seq = 0;
      for (let d = day0; d <= day0 + 4; d++) {
        for (const hOff of [1, 10]) {
          const base = d * DAY + hOff * HOUR + 5_000;
          if (base >= now - 60_000) continue;
          for (const p of projects) {
            const tid = `${p.projectId}-${d}`;
            // Two repeated runs of the same command with no edit between, then an edit, then another run.
            for (let r = 0; r < 2; r++) {
              write(conn, {
                src: `n:${p.machineId}`,
                srcKey: `cmd-${++seq}`,
                lane: tid,
                ids: { machineId: p.machineId, projectId: p.projectId, threadId: tid, role: p.role },
                kind: "tool.bash",
                label: "bun test",
                status: r === 1 ? "failed" : "ok",
                startMs: base + r * 4_000,
                endMs: base + r * 4_000 + 2_500,
              });
            }
            write(conn, {
              src: `n:${p.machineId}`,
              srcKey: `edit-${++seq}`,
              lane: tid,
              ids: { machineId: p.machineId, projectId: p.projectId, threadId: tid, role: p.role },
              kind: "tool.edit",
              label: "src/app.ts",
              status: "ok",
              startMs: base + 9_000,
              endMs: base + 9_200,
            });
            write(conn, {
              src: `n:${p.machineId}`,
              srcKey: `cmd-${++seq}`,
              lane: tid,
              ids: { machineId: p.machineId, projectId: p.projectId, threadId: tid, role: p.role },
              kind: "tool.bash",
              label: "bun test",
              status: "ok",
              startMs: base + 10_000,
              endMs: base + 12_000,
            });
            write(conn, {
              src: `n:${p.machineId}`,
              srcKey: `model-${++seq}`,
              lane: tid,
              ids: { machineId: p.machineId, projectId: p.projectId, threadId: tid, role: p.role },
              kind: "model.output",
              status: "ok",
              startMs: base + 13_000,
              endMs: base + 16_000,
            });
            write(conn, {
              src: `n:${p.machineId}`,
              srcKey: `wait-${++seq}`,
              lane: tid,
              ids: { machineId: p.machineId, projectId: p.projectId, threadId: tid, role: p.role },
              kind: "wait.request",
              status: "ok",
              startMs: base + 17_000,
              endMs: base + 25_000,
            });
          }
        }
      }
      const liveHour = Math.floor(now / HOUR);
      for (let h = Math.floor(cmpSince / HOUR); h < liveHour; h++) {
        saveHour(conn, buildHour(conn, h), now);
      }
      // Live unbuilt hour + one open span.
      write(conn, {
        src: "n:devbox",
        srcKey: "live-closed",
        lane: "bot-a-live",
        ids: { machineId: "devbox", projectId: "bot-a", threadId: "bot-a-live", role: "implementer" },
        kind: "tool.bash",
        label: "bun test",
        status: "ok",
        startMs: liveHour * HOUR + 1_000,
        endMs: liveHour * HOUR + 4_000,
      });
      write(conn, {
        src: "n:devbox",
        srcKey: "live-open",
        lane: "bot-a-live",
        ids: { machineId: "devbox", projectId: "bot-a", threadId: "bot-a-live", role: "implementer" },
        kind: "model.thinking",
        status: "ok",
        startMs: now - 5_000,
      });
    });

    const cases = [
      { name: "fleet", input: { scope: { kind: "fleet" as const }, since: iso(curSince), compare: { since: iso(cmpSince), until: iso(cmpUntil) } } },
      { name: "project", input: { scope: { kind: "project" as const, projectRef: { machineId: "devbox", projectId: "bot-a" } }, since: iso(curSince), compare: { since: iso(cmpSince), until: iso(cmpUntil) } } },
      { name: "role", input: { scope: { kind: "fleet" as const }, filters: { role: "implementer" as const }, since: iso(curSince), compare: { since: iso(cmpSince), until: iso(cmpUntil) } } },
      { name: "machine", input: { scope: { kind: "machine" as const, machineId: "devbox" }, since: iso(curSince), compare: { since: iso(cmpSince), until: iso(cmpUntil) } } },
      { name: "project+role", input: { scope: { kind: "project" as const, projectRef: { machineId: "devbox", projectId: "bot-b" } }, filters: { role: "reviewer" as const }, since: iso(curSince), compare: { since: iso(cmpSince), until: iso(cmpUntil) } } },
    ];

    for (const tc of cases) {
      for (const tool of ["time_breakdown", "time_insights"] as const) {
        const fast = answer(c, { tool, caller: caller("read"), now, input: tc.input }, false);
        const slow = answer(c, { tool, caller: caller("read"), now, input: tc.input }, true);
        expect(fast, `${tc.name} ${tool}`).toEqual(slow);
      }
    }
  } finally {
    done();
  }
});

test("compare totals clip open and inverted edge spans to the full compare period", () => {
  const { hub, done } = testHub();
  try {
    const c = hub.db.conn;
    const iso = (ms: number) => new Date(ms).toISOString();
    const day0 = Math.floor(hub.clock.now() / DAY) - 14;
    const now = (day0 + 14) * DAY + 12 * HOUR;
    const curSince = now - 7 * DAY;
    const cmpSince = now - 14 * DAY;
    const cmpUntil = curSince;

    hub.db.transaction((conn) => {
      // Open span in a built hour of the left partial UTC day of the compare period.
      write(conn, {
        src: "n:devbox",
        srcKey: "cmp-left-open-built",
        lane: "t-open-built",
        ids: { machineId: "devbox", projectId: "bot-a", threadId: "t-open-built", role: "implementer" },
        kind: "wait.request",
        status: "ok",
        startMs: cmpSince + HOUR,
      });
      // Open span in an unbuilt hour of the left partial UTC day of the compare period.
      write(conn, {
        src: "n:devbox",
        srcKey: "cmp-left-open-unbuilt",
        lane: "t-open-unbuilt",
        ids: { machineId: "devbox", projectId: "bot-a", threadId: "t-open-unbuilt", role: "implementer" },
        kind: "wait.request",
        status: "ok",
        startMs: cmpSince + 2 * HOUR,
      });
      // Inverted span (endMs < startMs) in the right partial UTC day whose endMs is inside [cmpSince, whole[1]).
      write(conn, {
        src: "n:devbox",
        srcKey: "cmp-right-inverted",
        lane: "t-inverted",
        ids: { machineId: "devbox", projectId: "bot-a", threadId: "t-inverted", role: "implementer" },
        kind: "wait.request",
        status: "ok",
        startMs: cmpUntil - 2 * HOUR,
        endMs: cmpSince + 3 * HOUR,
      });
      const unbuiltHour = Math.floor((cmpSince + 2 * HOUR) / HOUR);
      for (let h = Math.floor(cmpSince / HOUR); h < Math.floor(now / HOUR); h++) {
        if (h === unbuiltHour) continue;
        saveHour(conn, buildHour(conn, h), now);
      }
      // Open span written after hour build (dirty built hour) in the left partial UTC day.
      write(conn, {
        src: "n:devbox",
        srcKey: "cmp-left-open-dirty",
        lane: "t-open-dirty",
        ids: { machineId: "devbox", projectId: "bot-a", threadId: "t-open-dirty", role: "implementer" },
        kind: "wait.request",
        status: "ok",
        startMs: cmpSince + 3 * HOUR,
      });
    });

    const input = { scope: { kind: "fleet" as const }, since: iso(curSince), compare: { since: iso(cmpSince), until: iso(cmpUntil) } };
    const fast = answer(c, { tool: "time_breakdown", caller: caller("read"), now, input }, false);
    const slow = answer(c, { tool: "time_breakdown", caller: caller("read"), now, input }, true);
    expect(fast).toEqual(slow);
    // All three left-edge open spans run through cmpUntil (not clipped to UTC midnight).
    const expectedOpenMs = (cmpUntil - (cmpSince + HOUR)) + (cmpUntil - (cmpSince + 2 * HOUR)) + (cmpUntil - (cmpSince + 3 * HOUR));
    expect((fast as { compare?: { agentMs: number } }).compare?.agentMs).toBe(expectedOpenMs);
  } finally {
    done();
  }
});

test("findings and step lists keep to the role picked, and say which role they cover", () => {
  const { hub, done } = testHub();
  const now = (Math.floor(hub.clock.now() / DAY)) * DAY + 5 * HOUR;
  const since = new Date(now - 4 * HOUR).toISOString();
  try {
    hub.db.transaction((conn) => {
      let n = 0;
      const run = (role: "implementer" | "reviewer", label: string, at: number, ms: number) => write(conn, {
        src: "n:devbox", srcKey: `run-${++n}`, lane: role, kind: "tool.bash", label, status: "ok",
        ids: { machineId: "devbox", projectId: "p1", threadId: role, role },
        startMs: now - 3 * HOUR + at * 60_000, endMs: now - 3 * HOUR + at * 60_000 + ms,
      });
      for (let i = 0; i < 4; i++) run("implementer", "bun run build", i * 10, 300_000);
      for (let i = 0; i < 4; i++) run("reviewer", "bun run lint", i * 10, 300_000);
    });
    const scope = { kind: "fleet" as const };
    const ask = <T>(tool: "time_insights" | "time_spans", input: object, spansOnly = false) =>
      answer(hub.db.conn, { tool, caller: caller("read"), now, input: { scope, since, ...input } } as never, spansOnly) as T;
    type Found = { role?: string; insights: { message: string }[] };
    type Listed = { role?: string; spans: { label?: string }[] };

    const every = ask<Found>("time_insights", {});
    expect(every.role).toBeUndefined();
    expect(JSON.stringify(every.insights)).toContain("bun run lint");
    for (const spansOnly of [false, true]) {
      const one = ask<Found>("time_insights", { filters: { role: "implementer" } }, spansOnly);
      expect(one.role).toBe("implementer");
      expect(JSON.stringify(one.insights)).toContain("bun run build");
      expect(JSON.stringify(one.insights)).not.toContain("bun run lint");
    }
    const labels = (l: Listed) => [...new Set(l.spans.map((s) => s.label))];
    expect(labels(ask("time_spans", { kinds: ["tool.bash"] }))).toEqual(["bun run build", "bun run lint"]);
    const kinds = ask<Listed>("time_spans", { kinds: ["tool.bash"], filters: { role: "reviewer" } });
    expect([kinds.role, labels(kinds)]).toEqual(["reviewer", ["bun run lint"]]);
    expect(labels(ask("time_spans", { rule: "slow_commands", filters: { role: "reviewer" } }))).toEqual(["bun run lint"]);
  } finally {
    done();
  }
});

test("one command's, one check's or a finding's own steps are found past the first page", () => {
  const { hub, done } = testHub();
  const now = hub.clock.now();
  const start = now - 3 * HOUR;
  const since = new Date(start).toISOString();
  try {
    hub.db.transaction((conn) => {
      let n = 0;
      const add = (kind: "tool.bash" | "git" | "ci.check", from: number, ms: number, more: object) => write(conn, {
        src: "n:devbox", srcKey: `s-${++n}`, lane: "t", kind, status: "ok",
        ids: { machineId: "devbox", projectId: "p1", threadId: "t", role: "implementer" }, startMs: start + from, endMs: start + from + ms, ...more,
      });
      // Eleven slower commands, so the last is past the findings' top ten; and more than a page of quick ones.
      for (let i = 0; i < 11; i++) add("tool.bash", i * 60_000, 50_000 - i * 1_000, { label: `make part-${i}` });
      for (let i = 0; i < 600; i++) add("tool.bash", 800_000 + i * 1_000, 10, { label: "ls" });
      for (let i = 0; i < 600; i++) add("ci.check", 800_000 + i * 1_000, 10, { extra: { check: "lint" } });
      add("tool.bash", 1_500_000, 500, { label: "git push" });
      add("git", 1_600_000, 700, { label: "git push" });
      // It began before the period, so the breakdown doesn't count it either.
      add("tool.bash", -1_000, 2_000, { label: "git push" });
      add("ci.check", 1_700_000, 900, { extra: { check: "phone build" } });
    });
    for (const scope of [
      { kind: "fleet" as const },
      { kind: "machine" as const, machineId: "devbox" },
      { kind: "project" as const, projectRef: { machineId: "devbox", projectId: "p1" } },
    ]) {
      const list = (input: object) =>
        (answer(hub.db.conn, { tool: "time_spans", caller: caller("read"), now, input: { scope, since, limit: 500, ...input } } as never) as
          { spans: { id: number; label?: string; startAt: string }[]; nextAfterId?: number });
      expect(list({ rule: "slow_commands" }).spans.some((s) => s.label === "make part-10")).toBe(false);
      expect(list({ rule: "slow_commands", label: "make part-10" }).spans.map((s) => s.label)).toEqual(["make part-10"]);
      expect(list({ rule: "slow_commands", label: "git push" }).spans.length).toBe(2);
      expect(list({ rule: "slow_commands", label: "no such command" }).spans).toEqual([]);
      const first = list({ rule: "slow_commands", label: "ls" });
      expect(first.spans.length).toBe(500);
      const rest = list({ rule: "slow_commands", label: "ls", afterId: first.nextAfterId });
      expect([rest.spans.length, rest.nextAfterId]).toEqual([100, undefined]);
      const phone = list({ kinds: ["ci.check"], check: "phone build" }).spans;
      expect(phone.length).toBe(1);
      const ids = [first.spans[3]!.id, phone[0]!.id];
      expect(list({ rule: "slow_commands", ids }).spans.map((s) => s.id)).toEqual(ids);
    }
    expect(() => answer(hub.db.conn, {
      tool: "time_spans", caller: { ...caller("read", true), grants: [{ role: "read", machines: ["other"] }] }, now,
      input: { scope: { kind: "fleet" }, filters: { machineId: "devbox" }, since },
    } as never)).toThrow();
  } finally {
    done();
  }
});

test("open spans in whole UTC days count in agentMs, byCategory, compare, and every table without exceeding the total", () => {
  const { hub, done } = testHub();
  const c = hub.db.conn;
  const iso = (ms: number) => new Date(ms).toISOString();
  try {
    const day0 = Math.floor(hub.clock.now() / DAY) - 14;
    const now = (day0 + 14) * DAY + 12 * HOUR;
    const curSince = now - 7 * DAY;
    const cmpSince = now - 14 * DAY;
    const cmpUntil = curSince;
    const openParkStart = (day0 + 11) * DAY + 6 * HOUR; // inside whole UTC days of current period
    const openWaitStart = (day0 + 11) * DAY + 8 * HOUR;
    const cmpOpenStart = (day0 + 3) * DAY + 5 * HOUR; // inside whole UTC days of compare period

    hub.db.transaction((conn) => {
      conn
        .query("INSERT INTO workstreams (machine_id, project_id, state, data) VALUES ('devbox', 'bot-a', 'active', '{}')")
        .run();
      write(conn, {
        src: "n:devbox",
        srcKey: "closed-model",
        lane: "t-closed",
        ids: { machineId: "devbox", projectId: "bot-a", workstreamId: "W1", threadId: "t-closed", role: "implementer", profile: "opus" },
        kind: "model.message",
        status: "ok",
        startMs: (day0 + 10) * DAY + HOUR,
        endMs: (day0 + 10) * DAY + HOUR + 10_000,
      });
      write(conn, {
        src: "h",
        srcKey: "open-park",
        lane: "thread:devbox/th-park",
        ids: { machineId: "devbox", projectId: "bot-a", workstreamId: "W1", threadId: "th-park", role: "implementer", profile: "gemini-4-neon-low" },
        kind: "park.usage",
        status: "ok",
        startMs: openParkStart,
      });
      write(conn, {
        src: "h",
        srcKey: "open-wait",
        lane: "requests:W1",
        ids: { machineId: "devbox", projectId: "bot-a", workstreamId: "W1", role: "lead", profile: "opus" },
        kind: "wait.request",
        status: "ok",
        startMs: openWaitStart,
        extra: { key: "API_KEY" },
      });
      write(conn, {
        src: "h",
        srcKey: "cmp-open-park",
        lane: "thread:devbox/th-cmp",
        ids: { machineId: "devbox", projectId: "bot-a", workstreamId: "W1", threadId: "th-cmp", role: "implementer", profile: "gemini-4-neon-low" },
        kind: "park.usage",
        status: "ok",
        startMs: cmpOpenStart,
      });
      const liveHour = Math.floor(now / HOUR);
      for (let h = Math.floor(cmpSince / HOUR); h < liveHour; h++) saveHour(conn, buildHour(conn, h), now);
    });

    type BreakdownOut = {
      agentMs: number;
      byCategory: { cat: string; ms: number }[];
      byProfile?: { profile: string; agentMs: number }[];
      humanWait: { totalMs: number };
      compare?: { agentMs: number; byCategory: { cat: string; ms: number }[] };
    };
    const check = (out: BreakdownOut, label: string) => {
      expect(out.byCategory.reduce((s, x) => s + x.ms, 0), `${label} byCategory`).toBe(out.agentMs);
      expect((out.byProfile ?? []).reduce((s, x) => s + x.agentMs, 0), `${label} byProfile`).toBeLessThanOrEqual(out.agentMs);
      const humanMs = out.byCategory.find((x) => x.cat === "human")?.ms ?? 0;
      expect(out.humanWait.totalMs, `${label} humanWait`).toBeLessThanOrEqual(humanMs);
      if (out.compare) {
        expect(out.compare.byCategory.reduce((s, x) => s + x.ms, 0), `${label} compare`).toBe(out.compare.agentMs);
      }
    };

    const expectedOpenPark = now - openParkStart;
    const expectedOpenWait = now - openWaitStart;
    const expectedTotal = 10_000 + expectedOpenPark + expectedOpenWait;
    const expectedCmp = cmpUntil - cmpOpenStart;

    const scopes = [
      { name: "fleet", input: { scope: { kind: "fleet" as const }, since: iso(curSince), compare: { since: iso(cmpSince), until: iso(cmpUntil) } } },
      { name: "project", input: { scope: { kind: "project" as const, projectRef: { machineId: "devbox", projectId: "bot-a" } }, since: iso(curSince), compare: { since: iso(cmpSince), until: iso(cmpUntil) } } },
      { name: "machine", input: { scope: { kind: "machine" as const, machineId: "devbox" }, since: iso(curSince), compare: { since: iso(cmpSince), until: iso(cmpUntil) } } },
      { name: "lead", input: { scope: { kind: "lead" as const, projectRef: { machineId: "devbox", projectId: "bot-a" } }, since: iso(curSince), compare: { since: iso(cmpSince), until: iso(cmpUntil) } } },
      { name: "role", input: { scope: { kind: "fleet" as const }, filters: { role: "implementer" as const }, since: iso(curSince), compare: { since: iso(cmpSince), until: iso(cmpUntil) } } },
      { name: "order", input: { scope: { kind: "order" as const, workstreamId: "W1" }, since: iso(curSince), compare: { since: iso(cmpSince), until: iso(cmpUntil) } } },
    ];

    for (const tc of scopes) {
      const fast = answer(c, { tool: "time_breakdown", caller: caller("read"), now, input: tc.input }, false) as BreakdownOut;
      const slow = answer(c, { tool: "time_breakdown", caller: caller("read"), now, input: tc.input }, true) as BreakdownOut;
      expect(fast, tc.name).toEqual(slow);
      check(fast, tc.name);
      if (tc.name === "fleet" || tc.name === "project" || tc.name === "machine" || tc.name === "order") {
        expect(fast.agentMs, `${tc.name} total`).toBe(expectedTotal);
        expect(fast.compare?.agentMs, `${tc.name} compare`).toBe(expectedCmp);
      } else if (tc.name === "lead") {
        expect(fast.agentMs, "lead total").toBe(expectedOpenWait);
      } else if (tc.name === "role") {
        expect(fast.agentMs, "role total").toBe(10_000 + expectedOpenPark);
        expect(fast.agentMs).toBeLessThanOrEqual(expectedTotal);
      }
    }
  } finally {
    done();
  }
});

test("park.usage closes on task end/restart, order close, repeated usage_limited, and lead restart", () => {
  const { hub, done } = testHub();
  const c = hub.db.conn;
  const now = hub.clock.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  try {
    hub.db.transaction((conn) => {
      conn.query("INSERT INTO workstreams (machine_id, project_id, state, data) VALUES ('devbox', 'bot-a', 'active', '{}')").run();
      conn.query("INSERT INTO workstreams (machine_id, project_id, state, data) VALUES ('devbox', 'bot-b', 'active', '{}')").run();
      conn
        .query("INSERT INTO tasks (machine_id, project_id, workstream_id, state, thread_id, data) VALUES ('devbox', 'bot-a', 'W1', 'running', 'th-cancel', '{}')")
        .run();
      conn
        .query("INSERT INTO tasks (machine_id, project_id, workstream_id, state, thread_id, data) VALUES ('devbox', 'bot-a', 'W1', 'running', 'th-restart-1', '{}')")
        .run();
      conn
        .query("INSERT INTO tasks (machine_id, project_id, workstream_id, state, thread_id, data) VALUES ('devbox', 'bot-b', 'W2', 'running', 'th-order-done', '{}')")
        .run();
      conn
        .query("INSERT INTO tasks (machine_id, project_id, workstream_id, state, thread_id, data) VALUES ('devbox', 'bot-a', 'W1', 'running', 'th-still-parked', '{}')")
        .run();
      conn
        .query("INSERT INTO leads (machine_id, project_id, thread_id, started_at, session_generation) VALUES ('devbox', 'bot-a', 'th-lead-1', ?1, 1)")
        .run(iso(now));
    });

    const log = (
      offset: number,
      type: Parameters<ReturnType<typeof events>["append"]>[0]["type"],
      extra: { machineId?: string; projectId?: string; threadId?: string } = {},
      data: Record<string, unknown> = {},
    ) => {
      events(hub).append({
        at: iso(now + offset),
        type,
        summary: type,
        machineId: extra.machineId ?? "devbox",
        ...(extra.projectId ? { projectId: extra.projectId } : {}),
        ...(extra.threadId ? { threadId: extra.threadId } : {}),
        data,
      });
    };

    log(1, "workstream.created", { projectId: "bot-b" }, { workstreamId: "W2" });
    log(10, "thread.usage_limited", { threadId: "th-cancel" });
    log(20, "thread.usage_limited", { threadId: "th-cancel" });
    log(30, "task.cancelled", {}, { taskId: "T1" });
    log(40, "thread.usage_limited", { threadId: "th-restart-1" });
    log(50, "task.started", { threadId: "th-restart-2" }, { taskId: "T2" });
    log(60, "thread.usage_limited", { threadId: "th-order-done" });
    log(70, "workstream.done", { projectId: "bot-b" }, { workstreamId: "W2" });
    log(80, "thread.usage_limited", { threadId: "th-lead-1" });
    log(90, "lead.started", { projectId: "bot-a", threadId: "th-lead-2" }, { sessionGeneration: 2 });
    log(100, "thread.usage_limited", { threadId: "th-still-parked" });

    while (projectSome(hub, 10_000)) {}

    const rows = c
      .query<{ thread_id: string | null; start_ms: number; end_ms: number | null }, [number]>(
        "SELECT thread_id, start_ms, end_ms FROM time_spans WHERE kind = ?1 ORDER BY start_ms, id",
      )
      .all(kindCode("park.usage"));
    expect(rows).toEqual([
      { thread_id: "th-cancel", start_ms: now + 10, end_ms: now + 20 },
      { thread_id: "th-cancel", start_ms: now + 20, end_ms: now + 30 },
      { thread_id: "th-restart-1", start_ms: now + 40, end_ms: now + 50 },
      { thread_id: "th-order-done", start_ms: now + 60, end_ms: now + 70 },
      { thread_id: "th-lead-1", start_ms: now + 80, end_ms: now + 90 },
      { thread_id: "th-still-parked", start_ms: now + 100, end_ms: null },
    ]);

    // Simulate pre-fix orphaned open park.usage spans and verify closeLeftParks repairs them without closing the still-parked one.
    hub.db.transaction((conn) => {
      conn
        .query("INSERT INTO tasks (machine_id, project_id, workstream_id, state, thread_id, ended_at, data) VALUES ('devbox', 'bot-a', 'W1', 'cancelled', 'th-ended-orphan', ?1, '{}')")
        .run(iso(now + 250));
      conn
        .query("INSERT INTO tasks (machine_id, project_id, workstream_id, state, thread_id, data) VALUES ('devbox', 'bot-a', 'W1', 'running', 'th-moved-new', ?1)")
        .run(JSON.stringify({ startedAt: iso(now + 260) }));
      conn.query("UPDATE leads SET thread_id = 'th-lead-2', started_at = ?1 WHERE machine_id = 'devbox' AND project_id = 'bot-a'").run(iso(now + 280));
      write(conn, {
        src: "h",
        srcKey: "park/devbox/th-ended-orphan/9001",
        kind: "park.usage",
        startMs: now + 200,
        ids: { machineId: "devbox", projectId: "bot-a", workstreamId: "W1", taskId: "T5", threadId: "th-ended-orphan", role: "implementer" },
        lane: "thread:devbox/th-ended-orphan",
        status: "ok",
      });
      write(conn, {
        src: "h",
        srcKey: "park/devbox/th-moved-old/9002",
        kind: "park.usage",
        startMs: now + 210,
        ids: { machineId: "devbox", projectId: "bot-a", workstreamId: "W1", taskId: "T6", threadId: "th-moved-old", role: "implementer" },
        lane: "thread:devbox/th-moved-old",
        status: "ok",
      });
      write(conn, {
        src: "h",
        srcKey: "park/devbox/th-closed-order-orphan/9003",
        kind: "park.usage",
        startMs: now + 65,
        ids: { machineId: "devbox", projectId: "bot-b", workstreamId: "W2", threadId: "th-closed-order-orphan", role: "implementer" },
        lane: "thread:devbox/th-closed-order-orphan",
        status: "ok",
      });
      write(conn, {
        src: "h",
        srcKey: "park/devbox/th-lead-old/9004",
        kind: "park.usage",
        startMs: now + 220,
        ids: { machineId: "devbox", projectId: "bot-a", threadId: "th-lead-old", role: "lead" },
        lane: "thread:devbox/th-lead-old",
        status: "ok",
      });
      closeLeftParks(conn);
    });

    const repaired = c
      .query<{ thread_id: string | null; end_ms: number | null }, [number, number]>(
        "SELECT thread_id, end_ms FROM time_spans WHERE kind = ?1 AND start_ms >= ?2 ORDER BY start_ms, id",
      )
      .all(kindCode("park.usage"), now + 65);
    expect(repaired).toEqual([
      { thread_id: "th-closed-order-orphan", end_ms: now + 70 },
      { thread_id: "th-lead-1", end_ms: now + 90 },
      { thread_id: "th-still-parked", end_ms: null },
      { thread_id: "th-ended-orphan", end_ms: now + 250 },
      { thread_id: "th-moved-old", end_ms: now + 260 },
      { thread_id: "th-lead-old", end_ms: now + 280 },
    ]);
  } finally {
    done();
  }
});

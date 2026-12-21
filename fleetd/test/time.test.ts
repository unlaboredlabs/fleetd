import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { answer } from "../src/hub/time/reads.ts";
import { write } from "../src/hub/time/store.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { caller, testHub } from "./hub-helpers.ts";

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

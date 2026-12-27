// sessions.sqlite's growth (node/store.rs): steps older than 30 days pruned in batches, never the chat nor the steps of
// a session at work; the span outbox held to its bounds while the hub is away, with a `gap` span saying what went.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { SCHEMA, type Write } from "../../src/node/sessions/disk-ops.ts";
import type { DiskReply, DiskRequest } from "../../src/node/sessions/disk-worker.ts";
import { NodeStore } from "../../src/node/sessions/store.ts";
import { ending, settle } from "../../src/node/sessions/state.ts";
import type { RunInfo, SessionSummary, ThreadItem } from "../../src/node/sessions/types.ts";
import { tempHome } from "../helpers.ts";

const open = async () => {
  const home = tempHome();
  return { store: await NodeStore.open(join(home.dir, "sessions.sqlite")), home };
};

test("new node databases support incremental space reclamation", async () => {
  const { store, home } = await open();
  try {
    await store.close();
    const file = new Database(store.path, { readonly: true });
    // A read still under way as it closed isn't waited for, and holds the file for a moment as it ends.
    file.run("PRAGMA busy_timeout = 5000");
    expect(file.query("PRAGMA auto_vacuum").values()).toEqual([[2]]);
    file.close();
  } finally {
    await store.close();
    home.done();
  }
});

for (const checkouts of ["missing", "empty", "populated"]) {
  test(`node startup removes the checkout table and keeps every other row when the table is ${checkouts}`, async () => {
    const home = tempHome();
    const path = join(home.dir, "sessions.sqlite");
    const file = new Database(path);
    const snapshot = () => Object.fromEntries(
      file.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all()
        .map(({ name }) => [name, file.query(`SELECT * FROM ${name}`).values()]),
    );
    try {
      file.run(SCHEMA);
      file.run(`
        PRAGMA busy_timeout = 5000;
        DROP TABLE IF EXISTS bench_checkouts;
        INSERT INTO projects VALUES ('p','{}');
        INSERT INTO sessions VALUES ('s','p','{"sessionId":"s","projectId":"p"}','{}');
        INSERT INTO runs VALUES ('s','r',1,'{}');
        INSERT INTO messages VALUES (1,'s','m','{}');
        INSERT INTO items VALUES (1,'s','i','{}');
        INSERT INTO machine_events VALUES (1,'at','{}');
        INSERT INTO spans VALUES (1,'s',1,'{}');
        INSERT INTO storage_paths VALUES ('path','owner','kind','identity',NULL);
        INSERT INTO storage_leases VALUES ('owner','holder');
        INSERT INTO storage_ended VALUES ('ended','[]');
        INSERT INTO storage_deferred VALUES ('deferred',1);
        INSERT INTO storage_freed VALUES ('owner','kind','path',1);
        INSERT INTO storage_pending VALUES ('trash','[]');
        INSERT INTO storage_outputs VALUES ('root',X'00');
        INSERT INTO storage_ignored VALUES ('ignored',1);
      `);
      const before = snapshot();
      if (checkouts !== "missing") file.run("CREATE TABLE bench_checkouts (session TEXT PRIMARY KEY, project TEXT NOT NULL, checkout TEXT NOT NULL)");
      if (checkouts === "populated") file.run("INSERT INTO bench_checkouts VALUES ('s','p','checkout')");
      const store = await NodeStore.open(path);
      try {
        expect(store.db.query("SELECT name FROM sqlite_master WHERE name = 'bench_checkouts'").get()).toBeNull();
        await store.load("s");
        expect(snapshot()).toEqual(before);
      } finally {
        await store.close();
      }
    } finally {
      file.close();
      home.done();
    }
  });
}

test("both threads ask a Mac's disk to keep what it was given, not just to take it", async () => {
  const home = tempHome();
  const path = join(home.dir, "sessions.sqlite");
  const threads: Worker[] = [];
  const say = (worker: Worker, message: DiskRequest) =>
    new Promise<DiskReply>((resolve) => {
      worker.onmessage = ({ data }) => resolve(data);
      worker.postMessage(message);
    });
  try {
    for (const writes of [true, false]) {
      const thread = new Worker(new URL("../../src/node/sessions/disk-worker.ts", import.meta.url).href);
      threads.push(thread);
      expect(await say(thread, { open: path, writes })).toEqual({ opened: true });
      const batch: Write[] = [["CREATE TABLE IF NOT EXISTS asked (said)", []], ["INSERT INTO asked SELECT fullfsync FROM pragma_fullfsync", []]];
      expect(await say(thread, { seq: 1, batch })).toEqual({ stored: 1 });
    }
    for (const thread of threads) await say(thread, { close: true });
    const file = new Database(path, { readonly: true });
    expect(file.query("SELECT said FROM asked").values()).toEqual([[1], [1]]);
    file.close();
  } finally {
    for (const thread of threads) thread.terminate();
    home.done();
  }
});

test("turn updates skip old completions without losing replays, ordering or input attribution", async () => {
  const { store, home } = await open();
  try {
    const put = store.db.query("INSERT INTO runs (session_id, id, ordinal, json) VALUES ('thread', ?, ?, ?)");
    const add = (run: RunInfo) => put.run(run.id, run.ordinal, JSON.stringify(run));
    store.tx(() => {
      for (let ordinal = 1; ordinal <= 500; ordinal++) add({ id: `old${ordinal}`, status: "completed", ordinal, carriedRunIds: [] });
      add({ id: "withdrawn", ordinal: 501, status: "interrupted" });
    });
    const summary = (runs: RunInfo[]) => {
      const current = { model: "gpt-6.3-astra" } as SessionSummary;
      settle(current, runs, "now");
      return current;
    };
    const check = () => {
      const turns = store.turnRuns("thread", "old42");
      expect(summary(turns)).toEqual(summary(store.runs("thread")));
      expect(ending(turns, "old42")).toBeUndefined();
      return turns;
    };
    expect(check().map(run => run.id)).toEqual(["old42", "old500", "withdrawn"]);
    expect(store.nextOrdinal("thread")).toBe(502);
    add({ id: "previous", ordinal: 502, status: "interrupted", supersededBy: "live", carriedRunIds: ["old1"] });
    add({ id: "live", ordinal: 503, status: "running", carriedRunIds: [] });
    expect(summary(check()).turnRunIds).toEqual(["old1", "previous", "live"]);
    store.db.query("DELETE FROM runs WHERE id = 'live'").run();
    add({ id: "joined", ordinal: 503, status: "completed", joinedTo: "live", carriedRunIds: ["old2"] });
    add({ id: "other", ordinal: 504, status: "completed" });
    add({ id: "live", ordinal: 505, status: "failed", failure: { class: "usage_limit", message: "limit", retries: 0 } });
    expect(summary(check()).turnRunIds).toContain("old2");
  } finally {
    await store.close();
    home.done();
  }
});

test("transcript windows seek by session in insertion order without sorting the thread", async () => {
  const { store, home } = await open();
  try {
    for (const table of ["messages", "items"]) {
      const plan = store.db.query(`EXPLAIN QUERY PLAN SELECT json FROM ${table} WHERE session_id = ? ORDER BY rid DESC LIMIT ?`).values("thread", 201);
      expect(plan.flat().join(" ")).toContain(`SEARCH ${table} USING INDEX ${table}_by_session`);
      expect(plan.flat().join(" ")).not.toContain("TEMP B-TREE");
    }
  } finally {
    await store.close();
    home.done();
  }
});

test("the items prune takes old steps in batches, but no chat nor a working session's", async () => {
  const { store, home } = await open();
  try {
    const item = (id: string, at: string) =>
      ({ id, runId: "r1", status: "completed", title: "", startedAt: at, completedAt: at, updatedAt: at, kind: { type: "command", command: "npm test", output: "ok", exitCode: 0 } }) as ThreadItem;
    const [old, fresh] = ["2026-09-01T10:00:00.000Z", "2026-10-30T10:00:00.000Z"];
    // More old steps than one batch, then a run that is still at work in s2.
    store.tx(() => {
      for (let n = 0; n < 1_500; n++) store.putItem("s1", item(`i${n}`, old));
    });
    store.putItem("s2", item("i0", old));
    for (let n = 0; n < 3; n++) store.putItem("s1", item(`new${n}`, fresh));
    store.commit({ summary: { sessionId: "s2", projectId: "p1", activeRunId: "r1" }, local: {} } as never, [], false);
    store.putMessage("s1", { id: "m1", role: "user", text: "hi", createdAt: old });
    const before = "2026-10-04T10:00:00.000Z";
    let [gone, batches, after]: [number, number, number | undefined] = [0, 0, 0];
    while (after !== undefined) {
      const [n, next] = await store.pruneItems(after, before);
      [gone, batches, after] = [gone + n, batches + 1, next];
    }
    expect([gone, batches]).toEqual([1_500, 5]);
    expect(store.newestItems("s1", 10)[0].map((i) => i.id)).toEqual(["new0", "new1", "new2"]);
    expect(store.item("s2", "i0")).toBeDefined();
    expect(store.message("s1", "m1")).toBeDefined();
  } finally {
    await store.close();
    home.done();
  }
});

test("the newest events are kept by count, those from before a restart among them", async () => {
  const home = tempHome();
  const path = join(home.dir, "sessions.sqlite");
  let store = await NodeStore.open(path, 20);
  const say = (from: number, to: number) => {
    const seqs: number[] = [];
    for (let i = from; i <= to; i++) seqs.push(store.appendEvent({ type: "project_removed", projectId: `p${i}` }).seq);
    return seqs;
  };
  const told = async (after: number) => (await store.eventsAfter(after))?.map(({ event }) => (event as { projectId: string }).projectId);
  try {
    const seqs = say(1, 14);
    for (const from of [15, 19]) {
      await store.close();
      store = await NodeStore.open(path, 20);
      seqs.push(...say(from, from + 3));
    }
    expect(await told(seqs[4]!)).toEqual(Array.from({ length: 17 }, (_, i) => `p${i + 6}`));
    seqs.push(...say(23, 60));
    expect(await told(seqs[4]!)).toBeUndefined();
    expect(await told(seqs[39]!)).toEqual(Array.from({ length: 20 }, (_, i) => `p${i + 41}`));
    await store.close();
    const file = new Database(path, { readonly: true });
    file.run("PRAGMA busy_timeout = 5000");
    expect(file.query("SELECT COUNT(*) FROM machine_events").values()[0]![0]).toBeLessThanOrEqual(22);
    file.close();
  } finally {
    await store.close();
    home.done();
  }
});

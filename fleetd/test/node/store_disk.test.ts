// The node's sessions while their file is slow, held or not read yet: the node's own thread works in memory, a worker
// stores what it changed, and nothing that rests on a change leaves before the file has it. Another connection holding
// the file stands for a disk that never answers.
import { Database } from "bun:sqlite";
import { expect, jest, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LeadRelay } from "../../src/node/lead/index.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { NodeStore } from "../../src/node/sessions/store.ts";
import type { RunInfo, SessionSummary, ThreadItem, ThreadMessage } from "../../src/node/sessions/types.ts";
import { refusal, tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, procAlive, sessionConfig, until } from "./session-kit.ts";

const at = "2026-12-25T06:30:00.000Z";
const message = (id: string) => ({ id, role: "user", text: `said ${id}`, createdAt: at }) as ThreadMessage;
const item = (id: string, output = "ok") => ({ id, runId: "r1", status: "completed", title: "", startedAt: at, completedAt: at, updatedAt: at, kind: { type: "command", command: "npm test", output, exitCode: 0 } }) as ThreadItem;
const run = (id: string, ordinal: number, status = "completed") => ({ id, ordinal, status, carriedRunIds: [] }) as unknown as RunInfo;
const row = (sessionId: string, more: Partial<SessionSummary> = {}) => ({ summary: { sessionId, projectId: "p1", ...more } as SessionSummary, local: { cwd: "/w" } as never });
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
const numbered = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

const turns = async (n = 50) => {
  while (n--) await new Promise((next) => setImmediate(next));
};
const holdFile = (path: string) => {
  const db = new Database(path);
  db.run("PRAGMA busy_timeout = 5000");
  db.run("BEGIN IMMEDIATE");
  return () => {
    db.run("ROLLBACK");
    db.close();
  };
};

/** A store in a home of its own, the file as another program sees it, and the node started again on it. */
async function node() {
  const home = tempHome();
  const path = join(home.dir, "sessions.sqlite");
  let store = await NodeStore.open(path);
  await store.sessionIds();
  const outside = <T>(read: (db: Database) => T): T => {
    const db = new Database(path);
    db.run("PRAGMA busy_timeout = 5000");
    try {
      return read(db);
    } finally {
      db.close();
    }
  };
  return {
    path,
    get store() {
      return store;
    },
    outside,
    /** Nothing can be stored until the function it gives is called. */
    hold: () => holdFile(path),
    async restart() {
      await store.close();
      return (store = await NodeStore.open(path));
    },
    async done() {
      await store.close();
      home.done();
    },
  };
}

test("while nothing can be stored a session goes on, and nothing that rests on it leaves until it is", async () => {
  const n = await node();
  const free = n.hold();
  try {
    const { store } = n;
    const left: string[] = [];
    store.commit(row("s1", { activeRunId: "r1" }), [run("r1", 1, "running")], true);
    store.saved(() => left.push("the start"));
    store.putMessage("s1", message("r1"));
    store.putItem("s1", item("i1"));
    store.saved(() => left.push("the step"));
    expect(store.session("s1")?.summary.activeRunId).toBe("r1");
    expect(ids(store.runs("s1"))).toEqual(["r1"]);
    expect(ids(store.newestItems("s1", 10)[0])).toEqual(["i1"]);
    await turns();
    expect(left).toEqual([]);
    expect(n.outside((db) => db.query("SELECT id FROM sessions").all())).toEqual([]);
    free();
    await store.flushed();
    expect(left).toEqual(["the start", "the step"]);
    expect(n.outside((db) => db.query("SELECT id FROM items").all())).toEqual([{ id: "i1" }]);
    expect(store.misses).toBe(0);
  } finally {
    await n.done();
  }
});

test("a change that fails half way leaves nothing, here or in the file", async () => {
  const n = await node();
  try {
    const { store } = n;
    store.commit(row("s1"), [], true);
    const seq = store.latestSeq();
    expect(() =>
      store.tx(() => {
        store.putMessage("s1", message("m1"));
        store.commit(row("s1", { activeRunId: "r1" }), [run("r1", 1, "running")], true);
        throw new Error("no");
      }),
    ).toThrow("no");
    store.putMessage("s1", message("m2"));
    await store.flushed();
    expect(store.latestSeq()).toBe(seq);
    expect([store.message("s1", "m1"), store.runs("s1")]).toEqual([undefined, []]);
    expect(n.outside((db) => [db.query("SELECT id FROM messages").values(), db.query("SELECT id FROM runs").values(), db.query("SELECT max(seq) FROM machine_events").values()])).toEqual([[["m2"]], [], [[seq]]]);
  } finally {
    await n.done();
  }
});

test("a long session comes into memory with its newest part, keeps its order when an old step changes, and goes again once idle", async () => {
  const n = await node();
  try {
    n.store.tx(() => {
      n.store.commit(row("s1"), [run("m1", 1), run("m2", 2)], false);
      for (const id of numbered(450, "m")) n.store.putMessage("s1", message(id));
      for (const id of numbered(450, "i")) n.store.putItem("s1", item(id));
    });
    const store = await n.restart();
    /** Rows here under another number than in the file, or with other content. */
    const differ = () => {
      const all = (db: Database) => ["messages", "items"].flatMap((table) => db.query(`SELECT '${table}' AS t, rid, id, json FROM ${table}`).all().map((r) => JSON.stringify(r)));
      const file = new Set(n.outside(all));
      return all(store.db).filter((r) => !file.has(r));
    };
    const inMemory = () => store.db.query("SELECT (SELECT count(*) FROM sessions), (SELECT count(*) FROM messages), (SELECT count(*) FROM items)").values()[0];
    expect([store.loaded("s1"), inMemory()]).toEqual([false, [0, 0, 0]]);
    await store.load("s1");
    // The newest 200 of each, and what the session was first asked.
    expect(inMemory()).toEqual([1, 201, 200]);
    expect(store.message("s1", "m1")?.text).toBe("said m1");
    expect([ids(store.newestMessages("s1", 200)[0]), store.newestMessages("s1", 200)[1]]).toEqual([numbered(450, "m").slice(250), true]);
    expect(ids(await store.lastMessages("s1"))).toEqual(numbered(450, "m"));
    expect((await store.readItem("s1", "i3"))?.id).toBe("i3");
    expect(store.misses).toBe(0);

    // One no `load` brings is read all the same, and said.
    store.putItem("s1", item("i7", "changed"));
    expect(store.misses).toBe(1);
    store.putItem("s1", item("i451"));
    store.putMessage("s1", message("m451"));
    await store.flushed();
    expect(differ()).toEqual([]);
    expect(n.outside((db) => db.query("SELECT id FROM items ORDER BY rid").values().flat())).toEqual(numbered(451, "i"));

    // In use, it keeps no more than the newest; idle, nothing.
    store.unload(() => true, Infinity);
    expect(inMemory()).toEqual([1, 201, 200]);
    expect(store.newestItems("s1", 200)[1]).toBe(true);
    store.unload(() => false, Infinity);
    expect([store.away("s1"), inMemory()]).toEqual([true, [0, 0, 0]]);
    await store.load("s1");
    expect(ids(store.newestItems("s1", 3)[0])).toEqual(["i449", "i450", "i451"]);
    expect(store.item("s1", "i451")).toEqual(item("i451"));
    expect(differ()).toEqual([]);
    expect(store.misses).toBe(1);
  } finally {
    await n.done();
  }
});

test("a chat's messages past what anything shows go from the file after 30 days, and what each run was asked stays", async () => {
  const n = await node();
  try {
    const { store } = n;
    const asked = ["m1", "m40"];
    store.tx(() => {
      store.commit(row("long", { updatedAt: at }), asked.map((id, i) => run(id, i + 1)), false);
      store.commit(row("short", { updatedAt: at }), [], false);
      // m1 to m50 are from before the day the prune is given, m51 to m60 only past the newest 500.
      for (const [i, id] of numbered(560, "m").entries()) store.putMessage("long", { ...message(id), createdAt: i < 50 ? "2026-11-20T06:30:00.000Z" : at });
      for (const id of numbered(500, "m")) store.putMessage("short", message(id));
    });
    const shown = await store.lastMessages("long");
    expect(await store.pruneMessages("2026-11-25T06:30:00.000Z", turns)).toBe(48);
    await store.flushed();
    const left = (id: string) => n.outside((db) => db.query("SELECT id FROM messages WHERE session_id = ? ORDER BY rid").values(id).flat());
    expect([left("long"), left("short")]).toEqual([[...asked, ...numbered(560, "m").slice(50)], numbered(500, "m")]);
    expect(await store.lastMessages("long")).toEqual(shown);
    expect([store.message("long", "m40")?.text, store.message("long", "m41")]).toEqual(["said m40", undefined]);
    // Agent time opens a message by its id, as long as its span is kept.
    expect((await store.window("long", "m51", 10, 10))[0].map((e) => e.id)).toEqual(["m51"]);
    expect(await store.pruneMessages("2026-11-25T06:30:00.000Z", turns)).toBe(0);
  } finally {
    await n.done();
  }
});

test("an older build a machine is put back on finds every session's prompt after the clean-up, and a prompt kept once for many is read too", async () => {
  const n = await node();
  try {
    const at = "2026-10-01T06:00:00.000Z";
    n.store.tx(() => {
      for (const id of numbered(120, "s")) n.store.commit({ summary: { sessionId: id, projectId: "p1", updatedAt: at } as SessionSummary, local: { cwd: `/${id}`, systemPrompt: "Work in small steps." } as never }, [], false);
      for (const id of numbered(560, "m")) n.store.putMessage("s7", message(id));
    });
    await n.store.flushed();
    expect(await n.store.pruneItems(0, at)).toEqual([0, undefined]);
    expect(await n.store.pruneMessages("2026-12-26T00:00:00.000Z", turns)).toBe(60);
    let store = await n.restart();
    // As the builds before this one read a session: its row, and nothing beside it.
    const older = (id: string) => n.outside((db) => JSON.parse(db.query<{ local: string }, [string]>("SELECT project_id, summary, local FROM sessions WHERE id = ?").get(id)!.local));
    for (const id of numbered(120, "s")) expect(older(id)).toEqual({ cwd: `/${id}`, systemPrompt: "Work in small steps." });

    // The form a later build may write.
    n.outside((db) => {
      db.run("CREATE TABLE prompts (hash TEXT PRIMARY KEY, text TEXT NOT NULL)");
      db.run("INSERT INTO prompts VALUES ('h1', 'Work in small steps.')");
      db.run(`UPDATE sessions SET local = json_set(json_remove(local, '$.systemPrompt'), '$.promptHash', 'h1')`);
    });
    store = await n.restart();
    const all: Record<string, unknown> = {};
    for await (const { summary, local } of store.sessions()) all[summary.sessionId] = local;
    expect(all).toEqual(Object.fromEntries(numbered(120, "s").map((id) => [id, { cwd: `/${id}`, systemPrompt: "Work in small steps." }])));
    await store.load("s7");
    // One that changes has its own in its row again.
    store.commit(store.session("s7")!, [], false);
    await store.flushed();
    expect(older("s7")).toEqual({ cwd: "/s7", systemPrompt: "Work in small steps." });
    expect(store.misses).toBe(0);
  } finally {
    await n.done();
  }
});

test("a session with something under way is never let go, nor one the file lacks a change of", async () => {
  const n = await node();
  try {
    const { store } = n;
    store.commit(row("busy", { activeRunId: "r1" }), [run("r1", 1, "running")], false);
    store.commit(row("idle"), [], false);
    store.unload(() => false, Infinity);
    expect([store.loaded("busy"), store.loaded("idle")]).toEqual([true, true]);
    await store.flushed();
    store.unload(() => false, Infinity);
    expect([store.loaded("busy"), store.loaded("idle")]).toEqual([true, false]);
  } finally {
    await n.done();
  }
});

test("a node starts with what is under way, and finds every other session before it has listed them", async () => {
  const n = await node();
  try {
    n.store.tx(() => {
      for (const id of numbered(1_200, "s")) n.store.commit(row(id, id === "s700" ? { activeRunId: "r1" } : id === "s5" ? { projectId: "p2" } : {}), [], false);
    });
    const store = await n.restart();
    expect(store.unsettled().map((r) => r.summary.sessionId)).toEqual(["s700"]);
    expect(await store.known(["s700", "s9", "nobody"])).toEqual(new Set(["s700", "s9"]));
    // The first reads of a hub that is back: a session there is, one there never was, and one it deletes.
    const loads = Promise.all([store.load("s999"), store.load("nobody"), store.load("s5")]);
    store.forgetSessions("p2", ["s5"]);
    await loads;
    expect([store.loaded("s999"), store.loaded("nobody"), store.loaded("s5")]).toEqual([true, false, false]);
    expect([store.session("s999")?.summary.sessionId, store.session("nobody")]).toEqual(["s999", undefined]);
    store.commit(row("new"), [], false);
    expect((await store.sessionIds()).sort()).toEqual([...numbered(1_200, "s").filter((id) => id !== "s5"), "new"].sort());
    expect(store.misses).toBe(0);
  } finally {
    await n.done();
  }
});

test("a session deleted while the node still lists what its file has doesn't come back from the file", async () => {
  const n = await node();
  try {
    for (const id of ["s1", "s2"]) n.store.commit(row(id), [], false);
    const store = await n.restart();
    const free = n.hold();
    store.forgetSessions("p1", ["s1", "s2"]);
    expect([store.session("s1"), store.misses]).toEqual([undefined, 0]);
    const listed = store.sessionIds();
    free();
    expect(await listed).toEqual([]);
    expect(await store.known(["s1", "s2"])).toEqual(new Set());
    expect(store.session("s2")).toBeUndefined();
  } finally {
    await n.done();
  }
});

test("a session that grew long since the node started keeps its older messages and steps alike", async () => {
  const n = await node();
  try {
    const { store } = n;
    store.commit(row("s1", { activeRunId: "r1" }), [run("r1", 1, "running")], false);
    store.tx(() => {
      for (const id of numbered(205, "m")) store.putMessage("s1", message(id));
      for (const id of numbered(205, "i")) store.putItem("s1", item(id));
    });
    await store.flushed();
    store.unload(() => false, 0);
    expect([store.newestMessages("s1", 200)[1], store.newestItems("s1", 200)[1]]).toEqual([true, true]);
    expect([store.message("s1", "m1")?.id, store.item("s1", "i1")?.id]).toEqual(["m1", "i1"]);
    expect(store.misses).toBe(2);
  } finally {
    await n.done();
  }
});

/** The file can't grow, so what `max_page_count` refuses is refused as on a full disk, until the function it gives is
 * called. */
async function fill(n: Awaited<ReturnType<typeof node>>) {
  n.store.ledger.run("INSERT INTO projects VALUES ('large', ?)", [JSON.stringify("x".repeat(2_000_000))]);
  await n.store.flushed();
  n.store.disk.write([[`PRAGMA max_page_count = ${n.outside((db) => db.query("PRAGMA page_count").values()[0]![0])}`, []]]);
  return () => n.outside((db) => db.run("DELETE FROM projects WHERE id = 'large'"));
}

test("what is read for the workspace or a next model while the disk is full has the changes still to be stored", async () => {
  const n = await node();
  try {
    const { store } = n;
    store.commit(row("s1", { title: "before" }), [], true);
    const free = await fill(n);
    const after = store.latestSeq();
    store.putItem("s1", item("big", "x".repeat(1_000_000)));
    store.putMessage("s1", message("m1"));
    store.commit(row("s1", { title: "after" }), [], true);
    while (!store.disk.refused) await turns(1);
    const events = store.eventsAfter(after);
    const snapshot = store.snapshot(() => true);
    const last = store.lastMessages("s1", 1);
    await turns();
    free();
    expect((await events)?.map(({ event }) => (event as { title?: string }).title)).toEqual(["after"]);
    expect((await snapshot)?.sessions.map((s) => s.title)).toEqual(["after"]);
    expect((await last).map((m) => m.id)).toEqual(["m1"]);
  } finally {
    await n.done();
  }
});

test("a node that stops with something it could not store leaves none of it for later, and says so", async () => {
  const n = await node();
  const free = n.hold();
  jest.useFakeTimers();
  try {
    const { store } = n;
    store.commit(row("s1"), [], false);
    let sent = false;
    store.saved(() => (sent = true));
    const waiting = refusal(store.flushed());
    const settled = store.disk.settle();
    jest.advanceTimersByTime(10_000);
    expect(await settled).toBe(false);
    expect(await waiting).toThrow("stopped before");
    store.commit(row("s2"), [], false);
    jest.useRealTimers();
    free();
    expect(await (await n.restart()).sessionIds()).toEqual([]);
    expect(sent).toBe(false);
  } finally {
    jest.useRealTimers();
    await n.done();
  }
});

test("a full disk refuses a change whole, and takes the next once there is room", async () => {
  const n = await node();
  try {
    const { store } = n;
    store.commit(row("s1"), [], false);
    const free = await fill(n);
    const told: string[] = [];
    store.putItem("s1", item("big", "x".repeat(1_000_000)));
    store.saved(() => told.push("big"));
    while (!store.disk.refused) await turns(1);
    expect(() => store.putItem("s1", item("i2"))).toThrow("full");
    expect(store.item("s1", "i2")).toBeUndefined();
    expect(told).toEqual([]);
    // Reading goes on.
    expect(await store.disk.read("known", ["s1", "s2"])).toEqual(["s1"]);
    free();
    await store.flushed();
    expect(told).toEqual(["big"]);
    store.putItem("s1", item("i2"));
    await store.flushed();
    expect(n.outside((db) => db.query("SELECT id FROM items ORDER BY rid").values().flat())).toEqual(["big", "i2"]);
  } finally {
    await n.done();
  }
});

test("a node answers for a session only its file has, and says nothing of a message before it is stored", async () => {
  const home = tempHome();
  const project = join(home.dir, "project");
  const path = join(home.dir, "node", "sessions.sqlite");
  mkdirSync(join(home.dir, "node"));
  gitRepo(project);
  const kept = await NodeStore.open(path);
  kept.upsertProject({ projectId: "p1", title: "Demo", workspaceRoot: project, updatedAt: at });
  kept.tx(() => {
    const summary = { title: "Task", status: "idle", model: "claude-opus-5-5", effort: "high", runtimeMode: "full-access", createdAt: at, updatedAt: at } as unknown as SessionSummary;
    const local = { cwd: project, addDirs: [], configDir: join(home.dir, "claude"), workspaceRoot: project, started: true } as never;
    kept.commit({ summary: { ...summary, sessionId: "s1", projectId: "p1" }, local }, [{ ...run("m1", 1), queuedAt: at }], false);
    for (const id of numbered(300, "m")) kept.putMessage("s1", message(id));
    for (const id of numbered(300, "i")) kept.putItem("s1", item(id));
  });
  await kept.close();
  const service = await SessionService.start(sessionConfig(home.dir));
  const sent: string[] = [];
  service.attach((frame) => void sent.push(JSON.stringify(frame)));
  const { call, ok } = hubCalls(() => service);
  try {
    expect(service.store.loaded("s1")).toBe(false);
    await ok("follow", { sessionId: "s1" });
    await service.store.flushed();
    const snapshot = sent.map((frame) => JSON.parse(frame)).find((frame) => frame.event?.type === "snapshot" || frame.events?.some?.((e: { event: { type: string } }) => e.event.type === "snapshot"));
    expect(JSON.stringify(snapshot)).toContain("said m300");
    const { entries, focus } = await ok("window", { sessionId: "s1", itemId: "i5", before: 2, after: 2 });
    expect([ids(entries.filter((e: { kind: unknown }) => e.kind !== "message")), entries[focus].id]).toEqual([["i3", "i4", "i5", "i6", "i7"], "i5"]);

    await service.store.flushed();
    service.store.unload(() => false, Infinity);
    expect(service.store.loaded("s1")).toBe(false);
    // It is read before the file is held, as it would be on a disk that only writes slowly.
    await service.store.load("s1");
    const free = holdFile(path);
    sent.length = 0;
    let answered = false;
    const reply = call("send", { sessionId: "s1", runId: "m301", text: "one more" }).then((r) => ((answered = true), r));
    await turns();
    expect(service.store.message("s1", "m301")?.text).toBe("one more");
    expect([answered, sent.filter((frame) => frame.includes("m301"))]).toEqual([false, []]);
    free();
    expect(await reply).toMatchObject({ result: { ok: {} } });
    await service.store.flushed();
    expect(sent.some((frame) => frame.includes("m301"))).toBe(true);
    expect(service.store.misses).toBe(0);
  } finally {
    await service.shutdown();
    home.done();
  }
});

test("an agent's call goes behind the start of the turn it is made in while the disk is busy", async () => {
  const home = tempHome();
  const path = join(home.dir, "node", "sessions.sqlite");
  const service = await SessionService.start(sessionConfig(home.dir));
  const sent: string[] = [];
  const send = (frame: { t: string; event?: unknown }) => void sent.push(frame.t === "machine_event" ? (frame.event as { type: string }).type : frame.t);
  const relay = new LeadRelay();
  relay.attach(service.behind((frame) => (send(frame), relay.resolve({ id: String(frame.id), result: "taken" }))), []);
  service.attach(send);
  const { ok } = hubCalls(() => service);
  try {
    await ok("subscribe");
    while (!sent.includes("snapshot")) await turns(1);
    sent.length = 0;
    const free = holdFile(path);
    service.store.commit(row("s1", { model: "claude-opus-5-5" }), [], false);
    service.update("s1", (c) => void (c.runs.push({ ...run("r1", 1, "running"), queuedAt: at }), (c.announce = true)));
    const answer = relay.call({ id: "c1", cwd: "/w", threadId: "s1", call: { op: "brief_create" } });
    await turns();
    const early = [...sent];
    free();
    expect(early).toEqual([]);
    expect(await answer).toEqual({ id: "c1", result: "taken" });
    expect(sent.slice(0, 2)).toEqual(["session_updated", "lead_call"]);
  } finally {
    await service.shutdown();
    home.done();
  }
});

test("claude_login_code answers behind the runner_info event its reprobe queued while the disk is busy", async () => {
  const home = tempHome();
  const nodeDir = join(home.dir, "node");
  const binDir = join(home.dir, "bin");
  mkdirSync(nodeDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const putBin = (name: string, body: string) => {
    const file = join(binDir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  };
  putBin(
    "claude",
    `case "$*" in
  "auth login") echo "Open https://claude.ai/oauth/authorize?code=true&client_id=x&state=s"; printf "Paste code here if prompted > "; read -r code; : > "$HOME/signed-in"; echo "Login successful" ;;
  *--input-format*) read -r _; [ -e "$HOME/signed-in" ] && account='"tokenSource":"claude.ai","subscriptionType":"max"'
    echo '{"type":"control_response","response":{"subtype":"success","request_id":"fleetd-probe-1","response":{"account":{'"$account"'}}}}'; cat >/dev/null ;;
  *) echo "2.1.358 (Claude Code)" ;;
esac`,
  );
  putBin("npm", "exit 1");

  type InFrame = { t: string; id?: string; ok?: boolean; event?: { type?: string; login?: string } };
  const frames: InFrame[] = [];
  let peer: { send(text: string): void } | undefined;
  const server = Bun.serve({
    port: 0,
    fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("no", { status: 400 })),
    websocket: {
      open: (ws) => void ws.send(JSON.stringify({ t: "challenge", nonce: "nonce-1" })),
      message(ws, data) {
        if (typeof data !== "string") return;
        const frame = JSON.parse(data) as InFrame;
        if (frame.t === "hello") {
          peer = ws;
          ws.send(JSON.stringify({ t: "welcome", hubId: "fleetd-team", protocol: 1, capabilities: [] }));
          ws.send(JSON.stringify({ t: "session_call", id: "sub", call: { op: "subscribe", after: 0 } }));
          return;
        }
        frames.push(frame);
      },
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  const src = join(import.meta.dir, "../../src/node/index.ts");
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    globalThis.fetch = async () => { throw new Error("no downloads in tests"); };
    const { startNode } = await import(${JSON.stringify(src)});
    const running = await startNode(${JSON.stringify(nodeDir)}, ${JSON.stringify({ hub: url, machineId: "devbox", name: "devbox", enrolled: true })});
    process.on("SIGTERM", async () => { await running.stop(); process.exit(0); });
    process.exit(await running.done);
  `,
    ],
    { env: { HOME: home.dir, TMPDIR: home.dir, PATH: `${binDir}:/usr/bin:/bin` }, stdout: "ignore", stderr: "pipe" },
  );
  let free: (() => void) | undefined;
  try {
    await until("initial runner_info", () => frames.some((f) => f.t === "machine_event" && f.event?.type === "runner_info" && f.event.login === "logged_out") || undefined, 15_000);
    peer!.send(JSON.stringify({ t: "node_action", id: "start", action: "claude_login" }));
    await until("claude_login started", () => frames.find((f) => f.t === "node_action_result" && f.id === "start" && f.ok === true), 10_000);

    frames.length = 0;
    free = holdFile(join(nodeDir, "sessions.sqlite"));
    peer!.send(JSON.stringify({ t: "node_action", id: "finish", action: "claude_login_code", code: "ok-code" }));
    await until("claude auth login finished", () => existsSync(join(home.dir, "signed-in")) || undefined, 10_000);
    // Give reprobe() time to finish and queue both runner_info and node_action_result.
    await Bun.sleep(400);
    const relevant = () => frames.filter((f) => (f.t === "node_action_result" && f.id === "finish") || (f.t === "machine_event" && f.event?.type === "runner_info"));
    const whileHeld = relevant();
    free();
    free = undefined;

    await until("both frames after disk frees", () => (relevant().length >= 2 ? true : undefined), 10_000);
    expect(whileHeld).toEqual([]);
    expect(relevant().map((f) => (f.t === "machine_event" ? `runner_info:${f.event?.login}` : f.t))).toEqual(["runner_info:logged_in", "node_action_result"]);
  } finally {
    free?.();
    if (procAlive(child.pid)) process.kill(child.pid, "SIGTERM");
    await Promise.race([child.exited, Bun.sleep(2_000)]).then(() => {
      if (procAlive(child.pid)) process.kill(child.pid, "SIGKILL");
    });
    await child.exited;
    server.stop(true);
    home.done();
  }
}, 30_000);

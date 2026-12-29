// Move to the cloud (src/hub/transfer/move.ts) against a stand-in for fleetd cloud's owner routes, in memory: the
// pause and its undo, the upload in pieces with a cut waited out and a dropped upload sent again, each way it stops
// (a cut too long, a team with data, too big, an older cloud, the sign-in gone, the cloud's import failing, a restart)
// leaving the hub as it was and its pause lifted, and the machines' hand-off: a code over each linked node's link, a
// machine offline handed over once it links, a node too old updated first; and the connected tools' sign-ins, which
// rest from the pause on. Never the real cloud.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import { start as startMove } from "../src/hub/transfer/loops.ts";
import { FAILED_FILE, MOVE_FILE, mover, type MoveDeps } from "../src/hub/transfer/move.ts";
import { checkExport, exportKey } from "../src/hub/transfer/import.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { CAP_REJOIN } from "../src/shared/node_link.ts";
import type { HubMove, Machine } from "../src/shared/contracts.ts";
import { importInto, open, place, stateOf, type Opened, type Place } from "./transfer-kit.ts";
import { getRow, openOwn, putRow, renewDue, renewNow, sealOwn } from "../src/hub/mcp_oauth/index.ts";
import { start as startSignIns } from "../src/hub/mcp_oauth/loops.ts";
import { mcpServers } from "../src/hub/mcp_servers/index.ts";
import { MOVE_HISTORY, SPLIT_BEFORE_LIST } from "../src/hub/transfer/tables.ts";
import { tempHome } from "./helpers.ts";
import { loadOrCreateBoxKey } from "../src/shared/sealed_box.ts";

const TEAM = "https://acme.fleetd.test";
const KEY = "fld_ownerkeyofthetestteam0000";
const RUN = "11111111-2222-4333-8444-555555555555";
/** A move's older history's run, after the move's own (`historyOf`). */
const HIST = "66666666-7777-4888-8999-aaaaaaaaaaaa";
/** The cloud's store, where a `direct` piece is PUT by the address the team signed. */
const STORE = "https://store.fleetd.test";

type Reply = { status: number; body?: unknown };

/** fleetd cloud's transfer routes for one empty team, and the knobs a test turns. */
function fakeCloud() {
  const dir = tempHome().dir;
  const c = {
    pieces: new Map<number, Uint8Array>(),
    runs: 0,
    runState: "none" as "none" | "uploading" | "queued" | "done" | "failed",
    passphrase: undefined as string | undefined,
    dropped: [] as string[],
    calls: [] as string[],
    /** Answers before the route's own: by "METHOD path" prefix, used once each. */
    once: [] as [string, Reply | "cut"][],
    /** Every call to a route starting so is cut (no answer) while this is set. */
    cut: undefined as string | undefined,
    /** The answer to the check before the pack; undefined: a cloud too old to have the route. */
    check: { empty: true } as Record<string, unknown> | undefined,
    /** Called as each piece arrives, before it is answered. */
    onPut: undefined as (() => void) | undefined,
    /** Each DELETE's body: why the upload was given up. */
    dropBodies: [] as unknown[],
    begin: { pieceBytes: 4096 } as { pieceBytes: number; maxBytes?: number; migrations?: string[]; direct?: boolean; piecesAhead?: number },
    /** Awaited by the store as each piece arrives, before it is kept: a store that takes its time. */
    storeWait: undefined as (() => Promise<void>) | undefined,
    /** Pieces in the store, put there by a signed address and not yet said `done`. */
    stored: new Map<number, Uint8Array>(),
    /** Each request to the store: its route and whether it carried the team's key (it must not). */
    storeCalls: [] as string[],
    /** The store's answers to give first, one per PUT: a status, a cut, or a 200 that holds one byte of it. */
    storeOnce: [] as (number | "cut" | "short")[],
    /** Where the import is, one per poll of its run once started, before it says its outcome. */
    loading: [] as Record<string, unknown>[],
    /** Called as each poll of a started run is answered, before it is. */
    onRun: undefined as (() => void) | undefined,
    outcome: { state: "done", summary: { machines: [] as { machineId: string; name: string }[], skipped: [] as string[] } } as Record<string, unknown>,
    joined: new Set<string>(),
    minted: 0,
    auth: [] as string[],
    secretsOpened: false,
    /** The start lands, then its answer is cut off. */
    startLost: false,
    /** The older history's upload, once begun with `historyOf`: its pieces, and each file a start loaded (its tables' rows). */
    history: { of: [] as string[], starting: false, pieces: new Map<number, Uint8Array>(), state: "none" as "none" | "uploading" | "done" | "failed", passphrase: [] as (string | undefined)[] },
    /** Awaited by the history's start before it loads: a cloud slow to take it. */
    historyWait: undefined as (() => Promise<void>) | undefined,
    /** How each history load ends, one per start: absent, done. */
    historyOutcomes: [] as ("done" | "failed")[],
    /** Each started file's tables, with their rows, and its attachments' files: the move's, then its history's. */
    loaded: [] as { runId: string; rows: Record<string, number>; attachments: number }[],
  };
  const json = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const method = init.method ?? "GET";
    if (url.startsWith(STORE)) {
      const n = Number(/\/piece\/(\d+)\?/.exec(url)?.[1]);
      c.storeCalls.push(`${method} ${n}${(init.headers as Record<string, string> | undefined)?.authorization ? " with the key" : ""}`);
      const reply = c.storeOnce.shift();
      if (reply === "cut") throw new TypeError("fetch failed: connection reset");
      if (reply === "short") {
        c.stored.set(n, new Uint8Array(1));
        return new Response(null, { status: 200 });
      }
      if (reply !== undefined) return new Response("<Error/>", { status: reply });
      await c.storeWait?.();
      c.onPut?.();
      c.stored.set(n, new Uint8Array(init.body as Uint8Array));
      return new Response(null, { status: 200 });
    }
    const path = url.slice(TEAM.length);
    const route = `${method} ${path}`;
    c.calls.push(route);
    c.auth.push(String((init.headers as Record<string, string>).authorization));
    if (c.cut !== undefined && route.startsWith(c.cut)) throw new TypeError("fetch failed: connection reset");
    const at = c.once.findIndex(([p]) => route.startsWith(p));
    if (at >= 0) {
      const [, reply] = c.once.splice(at, 1)[0]!;
      if (reply === "cut") throw new TypeError("fetch failed: connection reset");
      return json(reply.status, reply.body);
    }
    if (path.includes(HIST)) return history(route, init);
    if (route === "GET /transfer/v1/imports/check") return c.check ? json(200, c.check) : json(404, { code: "not_found", message: `no route ${route}` });
    if (route === "POST /transfer/v1/imports") {
      const of = typeof init.body === "string" ? (JSON.parse(init.body) as { historyOf?: string }).historyOf : undefined;
      if (of !== undefined) {
        c.history.of.push(of);
        c.history.pieces.clear();
        c.history.state = "uploading";
        return json(201, { runId: HIST, ...c.begin });
      }
      c.runs++;
      c.pieces.clear();
      c.runState = "uploading";
      return json(201, { runId: RUN, ...c.begin });
    }
    const piece = /^PUT \/transfer\/v1\/imports\/[^/]+\/(\d+)$/.exec(route);
    if (piece) {
      if (c.runState !== "uploading") return json(409, { code: "conflict", message: "This import takes no more pieces: it was started or it ended.", fix: "Read it." });
      c.onPut?.();
      c.pieces.set(Number(piece[1]), new Uint8Array(init.body as Uint8Array));
      return json(200, { runId: RUN, pieces: c.pieces.size });
    }
    const signing = /^POST \/transfer\/v1\/imports\/[^/]+\/(\d+)\/(url|done)$/.exec(route);
    if (signing) {
      if (c.runState !== "uploading") return json(409, { code: "conflict", message: "This import takes no more pieces: it was started or it ended.", fix: "Read it." });
      const n = Number(signing[1]);
      const bytes = (JSON.parse(String(init.body)) as { bytes: number }).bytes;
      if (signing[2] === "url") return json(200, { url: `${STORE}/piece/${n}?X-Amz-Signature=abc`, expiresAt: "2026-10-17T10:10:00Z" });
      const held = c.stored.get(n);
      if (held?.length !== bytes) return json(409, { code: "conflict", reason: "damaged", message: `Piece ${n} isn't in the store as ${bytes} bytes.`, fix: "PUT it again." });
      c.pieces.set(n, held);
      c.stored.delete(n);
      return json(200, { runId: RUN, pieces: c.pieces.size });
    }
    if (route.endsWith("/start") && method === "POST") {
      c.passphrase = (init.headers as Record<string, string>)["fleetd-export-passphrase"];
      const parts = [...c.pieces.entries()].sort(([a], [b]) => a - b).map(([, b]) => b);
      const file = join(dir, "uploaded.tar");
      writeFileSync(file, Buffer.concat(parts));
      const checked = await checkExport(file);
      c.loaded.push(loadedOf(RUN, checked));
      c.secretsOpened = c.passphrase !== undefined && exportKey(checked, c.passphrase) !== null;
      c.runState = c.outcome.state === "done" ? "done" : "failed";
      if (c.startLost) {
        c.startLost = false;
        throw new TypeError("fetch failed: connection reset");
      }
      return json(202, { runId: RUN, state: "queued", secrets: c.secretsOpened });
    }
    if (method === "DELETE") {
      c.dropped.push(path);
      c.dropBodies.push(typeof init.body === "string" ? JSON.parse(init.body) : undefined);
      c.runState = "failed";
      return json(204);
    }
    if (route.startsWith("GET /transfer/v1/runs/")) {
      if (c.runState === "uploading") return json(200, { runId: RUN, state: "uploading" });
      c.onRun?.();
      const progress = c.loading.shift();
      return json(200, progress ? { runId: RUN, state: "running", progress } : { runId: RUN, ...c.outcome });
    }
    if (route.endsWith("/rejoin")) {
      const machines = ((c.outcome.summary as { machines?: { machineId: string; name: string }[] })?.machines ?? []).map((m) => ({
        ...m,
        joined: c.joined.has(m.machineId),
        ...(method === "POST" && !c.joined.has(m.machineId) ? { code: `fle_code${++c.minted}` } : {}),
      }));
      return json(200, { hubUrl: TEAM, machines });
    }
    return json(404, { code: "not_found", message: `no route ${route}` });
  };
  const loadedOf = (runId: string, checked: Awaited<ReturnType<typeof checkExport>>) => ({
    runId,
    rows: Object.fromEntries(checked.manifest.tables.filter((t) => t.rows > 0).map((t) => [t.name, t.rows])),
    attachments: checked.manifest.files.find((a) => a.area === "attachments")?.files.length ?? 0,
  });
  /** The history run's routes: pieces as the move's, its start loading the file. */
  const history = async (route: string, init: RequestInit): Promise<Response> => {
    const h = c.history;
    const piece = /^PUT \/transfer\/v1\/imports\/[^/]+\/(\d+)$/.exec(route);
    if (piece) {
      if (h.state !== "uploading") return json(409, { code: "conflict", message: "This import takes no more pieces.", fix: "Read it." });
      h.pieces.set(Number(piece[1]), new Uint8Array(init.body as Uint8Array));
      return json(200, { runId: HIST, pieces: h.pieces.size });
    }
    if (route.endsWith("/start")) {
      h.starting = true;
      await c.historyWait?.();
      h.passphrase.push((init.headers as Record<string, string> | undefined)?.["fleetd-export-passphrase"]);
      const file = join(dir, "history.tar");
      writeFileSync(file, Buffer.concat([...h.pieces.entries()].sort(([a], [b]) => a - b).map(([, b]) => b)));
      c.loaded.push(loadedOf(HIST, await checkExport(file)));
      h.state = c.historyOutcomes.shift() ?? "done";
      return json(202, { runId: HIST, state: "queued" });
    }
    if (route.startsWith("DELETE")) {
      h.state = "failed";
      return json(204);
    }
    if (route.startsWith("GET /transfer/v1/runs/")) {
      return json(200, h.state === "failed" ? { runId: HIST, state: "failed", error: { code: "failed", message: "The history's rows didn't load." } } : { runId: HIST, state: h.state });
    }
    return json(404, { code: "not_found", message: `no route ${route}` });
  };
  return { c, fetch };
}

const machine = (machineId: string): Machine => ({ machineId, name: machineId, nodeVersion: "1", status: "online", lastSeenAt: "2026-10-17T10:00:00Z" });

type Kit = { p: Place; o: Opened; cloud: ReturnType<typeof fakeCloud>; sent: { machineId: string; frame: Record<string, unknown> }[]; linked: Set<string>; caps: Map<string, string[]>; nodeAnswer: (id: string) => Record<string, unknown> };
let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) {
    k.o.close();
    k.p.done();
  }
  kits = [];
});

async function kit(opts: { machines?: string[] } = {}): Promise<Kit> {
  const p = place();
  const o = await open(p);
  // A hub has its box key from its first start.
  loadOrCreateBoxKey(p.home);
  const cloud = fakeCloud();
  const sent: Kit["sent"] = [];
  const linked = new Set<string>(opts.machines ?? []);
  const caps = new Map<string, string[]>((opts.machines ?? []).map((m) => [m, [CAP_REJOIN]]));
  for (const m of opts.machines ?? []) store(o.hub).machineUpsert(machine(m));
  const k: Kit = { p, o, cloud, sent, linked, caps, nodeAnswer: () => ({ ok: true, message: "enrolled" }) };
  // The machines' links, as the link server answers for them.
  o.hub.area("node_port", () => ({
    linked: (m: string) => linked.has(m),
    onLink: (m: string) => linked.has(m),
    can: (m: string, cap: string) => linked.has(m) && (caps.get(m) ?? []).includes(cap),
    request: async (m: string, frame: Record<string, unknown>) => {
      sent.push({ machineId: m, frame });
      return k.nodeAnswer(m);
    },
    call: async () => ({}),
    pending: () => undefined,
  }));
  const deps: MoveDeps = {
    fetch: cloud.fetch,
    // A wait moves the test's clock: a cut "lasts" as long as the waits it took.
    sleep: async (ms) => {
      o.clock.ms += ms;
      await Bun.sleep(0);
    },
    passphrase: () => "a-passphrase-the-hub-made-itself-000000000",
    version: "1.2.3",
    cutMs: 60_000,
    pollMs: 1_000,
    kdfN: 1024,
  };
  o.hub.area("hub_move_deps", () => deps);
  kits.push(k);
  return k;
}

const start = (k: Kit) => mover(k.o.hub).start({ url: TEAM, key: KEY, team: "acme" });

/** Waits until the move's status passes `ok`. */
async function until(k: Kit, ok: (m: HubMove) => boolean, what = "the move"): Promise<HubMove> {
  for (let i = 0; i < 2000; i++) {
    const m = mover(k.o.hub).status();
    if (ok(m)) return m;
    await Bun.sleep(1);
  }
  throw new Error(`timed out waiting for ${what}: ${JSON.stringify(mover(k.o.hub).status())}`);
}

const ended = (m: HubMove) => m.phase === "done" || m.phase === "failed";

test("a move pauses the workspace at once, uploads its export in pieces under a passphrase it made, and stays paused once done", async () => {
  const k = await kit();
  await k.o.call(k.o.device().caller, "vault_item_create", { kind: "login", label: "Shop", sites: ["shop.example"], fields: { username: "a", password: "b" } }).catch(() => undefined);
  const first = start(k);
  expect(first.phase).toBe("packing");
  expect(first.paused?.team).toBe("acme");
  expect(mover(k.o.hub).hold()).toBe("this workspace is moving to fleetd cloud (acme)");
  const done = await until(k, ended);
  expect(done.phase).toBe("done");
  expect(done.paused).toBeDefined();
  expect(mover(k.o.hub).hold()).toBe("this workspace moved to fleetd cloud (acme)");
  // Every call carried the owner's key; the passphrase went in the start's header only, and opens the export's secrets.
  expect(k.cloud.c.auth.every((a) => a === `Bearer ${KEY}`)).toBe(true);
  expect(k.cloud.c.secretsOpened).toBe(true);
  expect(k.cloud.c.calls.some((c) => c.includes("passphrase"))).toBe(false);
  expect(k.cloud.c.pieces.size).toBeGreaterThan(1);
  // The pause is kept across a restart, the key in it sealed.
  const kept = await Bun.file(join(k.p.home, MOVE_FILE)).text();
  expect(kept).not.toContain(KEY);
  expect(kept).toContain('"done": true');
});

test("Undo lifts the pause: leads, agents and automations run here again", async () => {
  const k = await kit();
  startMove(k.o.hub);
  start(k);
  await until(k, ended);
  const hooks = leadWiring(k.o.hub).hooks;
  expect(hooks.moved?.()).toBe("this workspace moved to fleetd cloud (acme)");
  expect(hooks.usageHold?.({ machineId: "devbox", threadId: "t" })).toBe("this workspace moved to fleetd cloud (acme)");
  let cleared = false;
  void hooks.whenClear?.({ machineId: "devbox", threadId: "t" }).then(() => (cleared = true));
  await Bun.sleep(5);
  expect(cleared).toBe(false);
  const after = await k.o.call(k.o.device().caller, "hub_move_resume");
  expect(after.move.phase).toBe("idle");
  expect(after.move.paused).toBeUndefined();
  await Bun.sleep(5);
  expect(cleared).toBe(true);
  expect(hooks.moved?.()).toBeUndefined();
  expect(new HubHost(k.o.hub).moved()).toBeUndefined();
});

test("a cut mid-upload is waited out and the same piece is sent again", async () => {
  const k = await kit();
  k.cloud.c.once.push(["PUT /transfer/v1/imports/", "cut"], ["PUT /transfer/v1/imports/", "cut"]);
  start(k);
  const done = await until(k, ended);
  expect(done.phase).toBe("done");
  expect(k.cloud.c.runs).toBe(1);
  const puts = k.cloud.c.calls.filter((c) => c.startsWith("PUT"));
  expect(puts[0]).toBe(puts[1]);
  expect(puts[1]).toBe(puts[2]);
});

/** A move that stops: the line and way forward it says, and the hub as it was with its pause lifted. */
async function stops(setup: (k: Kit) => void, reason: string) {
  const k = await kit();
  setup(k);
  const before = stateOf(k.p);
  start(k);
  const m = await until(k, ended);
  expect(m.phase).toBe("failed");
  expect(m.failure?.reason).toBe(reason);
  expect(m.failure?.message.length).toBeGreaterThan(10);
  expect(m.failure?.fix.length).toBeGreaterThan(5);
  expect(m.paused).toBeUndefined();
  expect(mover(k.o.hub).hold()).toBeUndefined();
  // As it was, but for the failure it keeps to say until the next Move or Undo.
  const after = stateOf(k.p);
  expect(after.files.some((f) => f.startsWith(`hub/${FAILED_FILE} `))).toBe(true);
  expect({ ...after, files: after.files.filter((f) => !f.startsWith(`hub/${FAILED_FILE} `)) }).toEqual(before);
  return { k, m };
}

test("a cut longer than the move waits out stops it, the upload given up and the workspace as it was", async () => {
  const { k, m } = await stops((k) => (k.cloud.c.cut = "PUT"), "offline");
  expect(m.failure?.fix).toContain("internet connection");
  k.cloud.c.cut = undefined;
  await Bun.sleep(5);
  expect(k.cloud.c.dropped).toEqual([`/transfer/v1/imports/${RUN}`]);
});

test("a team that already has data refuses the move: it says to move into a new team", async () => {
  const { k, m } = await stops(
    (k) => k.cloud.c.once.push(["POST /transfer/v1/imports", { status: 409, body: { code: "conflict", reason: "not_empty", message: "This team already has data.", fix: "Import into a new team." } }]),
    "not_empty",
  );
  expect(m.failure?.message).toBe("acme already has bots or data, and a workspace moves only into an empty team.");
  expect(k.cloud.c.pieces.size).toBe(0);
});

test("a restart mid-upload ends the move plainly at the next start, its upload given up, the pause lifted", async () => {
  const k = await kit();
  // As a restart finds it: the pause kept, the upload begun, the cloud not yet started.
  mover(k.o.hub).start({ url: TEAM, key: KEY, team: "acme" });
  mover(k.o.hub).cancel();
  await until(k, ended);
  const m = mover(k.o.hub);
  (m as unknown as { kept: unknown }).kept = { team: "acme", url: TEAM, since: "2026-10-17T10:00:00.000Z", key: (await sealedKeyOf(k)) ?? "", runId: RUN };
  (m as unknown as { phase: string }).phase = "idle";
  // The cloud still holds the upload the restart cut off.
  k.cloud.c.runState = "uploading";
  k.cloud.c.dropped = [];
  m.recover();
  await until(k, (x) => x.phase === "failed", "the restart's end");
  const s = m.status();
  expect(s.phase).toBe("failed");
  expect(s.failure?.reason).toBe("restarted");
  expect(s.paused).toBeUndefined();
  expect(k.cloud.c.dropped).toContain(`/transfer/v1/imports/${RUN}`);
});

async function sealedKeyOf(k: Kit): Promise<string | undefined> {
  const m = mover(k.o.hub) as unknown as { sealKey(key: string): string };
  return m.sealKey(KEY);
}

test("only a person with Admin everywhere moves the workspace", async () => {
  const k = await kit();
  const member = k.o.device(k.o.owner.personId, "phone", [{ role: "operate", machines: "*" }]);
  await expect(k.o.call(member.caller, "hub_move_start", { url: TEAM, key: KEY, team: "acme" })).rejects.toThrow("forbidden");
  expect((await k.o.call(member.caller, "hub_move_status")).move.phase).toBe("idle");
});

test("a start that landed but whose answer was cut off is followed to its end", async () => {
  const k = await kit();
  k.cloud.c.startLost = true;
  start(k);
  const m = await until(k, ended);
  expect(m.phase).toBe("done");
  expect(m.paused).toBeDefined();
  expect(k.cloud.c.dropped).toEqual([]);
});

/** The tables a cloud of today takes in a history: all those the hub splits. */
const MOVED_LATER = Object.keys(MOVE_HISTORY);

/** A workspace with a day's work and older history: events and attachments from three days ago and from ten minutes ago. */
function withHistory(k: Kit): void {
  const now = k.o.clock.ms;
  const old = now - 3 * 24 * 3_600_000;
  const recent = now - 600_000;
  const db = k.o.hub.db.conn;
  for (let i = 0; i < 5; i++) db.query("INSERT INTO events (created_ms, type, data) VALUES (?, 'task.step', '{}')").run(old + i);
  // A machine's state is read from its events, however old: it opens the team.
  db.query("INSERT INTO events (created_ms, type, data) VALUES (?, 'machine.online', '{}')").run(old);
  for (let i = 0; i < 2; i++) db.query("INSERT INTO events (created_ms, type, data) VALUES (?, 'task.step', '{}')").run(recent + i);
  mkdirSync(join(k.p.home, "attachments"), { recursive: true });
  for (const [sha, at] of [["a".repeat(64), old], ["b".repeat(64), recent]] as const) {
    writeFileSync(join(k.p.home, "attachments", sha), `bytes of ${sha[0]}`);
    db.query("INSERT INTO attachments (sha256, name, mime, bytes, by, created_ms) VALUES (?, 'x.png', 'image/png', 10, 'p', ?)").run(sha, at);
  }
}

test("a row that stops being settled while the move goes is still in one of its files: both are cut from one state", async () => {
  const k = await kit();
  k.cloud.c.check = { empty: true, historyTables: [...MOVED_LATER] };
  withHistory(k);
  const db = k.o.hub.db.conn;
  // A done order's agent, ended long ago: settled, so the history's.
  db.query("INSERT INTO workstreams (n, machine_id, project_id, state, data) VALUES (900, 'devbox', 'p1', 'done', '{}')").run();
  db.query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, ended_at, data) VALUES (900, 'devbox', 'p1', 'W900', 'done', 'th900', ?, '{}')").run(
    new Date(k.o.clock.ms - 3 * 24 * 3_600_000).toISOString(),
  );
  // The order opens again once the move file is packed, while the cloud loads it: its agent is the core's now.
  k.cloud.c.onRun = () => void db.query("UPDATE workstreams SET state = 'open' WHERE n = 900").run();
  start(k);
  expect((await until(k, ended)).phase).toBe("done");
  for (let i = 0; i < 2000 && k.cloud.c.loaded.length < 2; i++) await Bun.sleep(1);
  const [move, history] = k.cloud.c.loaded;
  expect(move?.rows.tasks).toBeUndefined();
  expect(history?.rows.tasks).toBe(1);
  await until(k, () => (JSON.parse(readFileSync(join(k.p.home, MOVE_FILE), "utf8")) as { history?: { state: string } }).history?.state === "done", "the history");
  expect(existsSync(join(k.p.home, "move", "history.tar"))).toBe(false);
});

test("a history load that keeps failing is tried again, then said under Not moved, and stays on this workspace", async () => {
  const k = await kit();
  k.cloud.c.check = { empty: true, historyTables: [...MOVED_LATER] };
  k.cloud.c.historyOutcomes = ["failed", "failed", "failed"];
  withHistory(k);
  start(k);
  await until(k, (m) => (m.skipped ?? []).some((l) => l.startsWith("Older history")), "the history to be given up");
  expect(k.cloud.c.history.of).toEqual([RUN, RUN, RUN]);
  expect(mover(k.o.hub).status().skipped?.[0]).toMatch(/^Older history \(older chat, done orders, events, time, artifact versions and attachments from before \d{4}-\d\d-\d\d\) stays on this workspace: The history's rows didn't load\.$/);
  expect(k.o.hub.db.conn.query<{ n: number }, []>("SELECT count(*) AS n FROM events").get()?.n).toBe(8);
});

test("a move begun on a build that kept no table list, taken up here, still sends the older rows that build left out", async () => {
  const k = await kit();
  // That build split these, and its kept move names none.
  k.cloud.c.check = { empty: true, historyTables: [...SPLIT_BEFORE_LIST] };
  withHistory(k);
  let release = () => {};
  k.cloud.c.historyWait = () => new Promise<void>((r) => (release = r));
  start(k);
  await until(k, ended);
  await until(k, () => k.cloud.c.history.starting, "the history's start");
  const m = mover(k.o.hub) as unknown as { kept: Record<string, unknown>; recover(): void };
  const { historyTables: _, ...older } = m.kept;
  release();
  await until(k, () => (JSON.parse(readFileSync(join(k.p.home, MOVE_FILE), "utf8")) as { history?: { state: string } }).history?.state === "done", "the history");
  // As a restart on this build finds that build's move: done, its history not yet sent.
  const sent = k.cloud.c.loaded.length;
  k.cloud.c.historyWait = () => Promise.resolve();
  m.kept = { ...older, history: { state: "sending" } };
  m.recover();
  await until(k, () => (m.kept.history as { state: string }).state === "done", "the history again");
  expect(k.cloud.c.loaded.length).toBe(sent + 1);
  expect(k.cloud.c.loaded.at(-1)?.rows).toEqual({ events: 5 });
});

// ---- The connected tools' sign-ins rest while the workspace moves and once it has moved (mcp_oauth) ----

/** A service a tool is signed in to: its token endpoint only. Each renewal it grants replaces the refresh token. */
function signInService() {
  const s = {
    renewals: [] as string[],
    /** Awaited before each answer: a service slow to answer. */
    wait: undefined as Promise<void> | undefined,
    /** Refresh tokens the service has ended. */
    ended: new Set<string>(),
    n: 0,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const form = new URLSearchParams(await req.text());
      const refresh = form.get("refresh_token") ?? "";
      s.renewals.push(refresh);
      await s.wait;
      if (s.ended.has(refresh)) return Response.json({ error: "invalid_grant", error_description: "revoked" }, { status: 400 });
      s.ended.add(refresh);
      s.n++;
      return Response.json({ access_token: `at-${s.n}`, refresh_token: `rt-${s.n}`, token_type: "Bearer", expires_in: 3600 });
    },
  });
  return { s, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

const TEAM_TOOL = { kind: "global" } as const;
let service: ReturnType<typeof signInService> | undefined;
afterEach(() => {
  service?.stop();
  service = undefined;
});

/** The workspace's tool "tracker", signed in to a service of the test's, its token due for renewal. */
function signedIn(k: Kit) {
  service = signInService();
  const { url } = service;
  const hub = k.o.hub;
  const server = { scope: TEAM_TOOL, name: "tracker", enabled: true, roles: { lead: true, writers: true, reviewers: true }, transport: { type: "http", url: `${url}/mcp` }, env: [], headers: [], oauth: { status: "connected", issuer: url, signingIn: false } };
  hub.db.conn.query("INSERT INTO mcp_servers (machine_id, project_id, name, data) VALUES ('', '', 'tracker', ?)").run(JSON.stringify(server));
  const client = { resource: `${url}/mcp`, issuer: url, authorizationEndpoint: `${url}/authorize`, tokenEndpoint: `${url}/token`, clientId: "fleetd-client", registered: true, redirectUri: "http://127.0.0.1/oauth/mcp" };
  putRow(hub, { scope: TEAM_TOOL, name: "tracker", record: { client, expiresMs: k.o.clock.ms - 1000, lifetimeMs: 3_600_000, pushed: true } as never, access: sealOwn(hub, "at-0"), refresh: sealOwn(hub, "rt-0") });
  return service.s;
}

/** The refresh token the workspace keeps for the tool. */
const refreshOf = (hub: Opened["hub"]) => openOwn(hub, getRow(hub, TEAM_TOOL, "tracker")!.refresh!);
/** Later than the token lasts: its renewal is due again. */
const later = (k: Kit) => (k.o.clock.ms += 2 * 3_600_000);
const signIn = (k: Kit) => mcpServers(k.o.hub).get(TEAM_TOOL, "tracker")?.oauth;

test("a renewal under way when the move begins is saved before the file is packed, and from the pause on nothing is renewed here", async () => {
  const k = await kit();
  const s = signedIn(k);
  let answer!: () => void;
  s.wait = new Promise<void>((r) => (answer = r));
  const round = renewDue(k.o.hub);
  for (let i = 0; s.renewals.length === 0; i++) {
    if (i > 2000) throw new Error("the renewal never reached the service");
    await Bun.sleep(1);
  }
  try {
    start(k);
    // The move waits for the service's answer: nothing is packed or sent with the old sign-in.
    await until(k, () => k.cloud.c.calls.includes("GET /transfer/v1/imports/check"), "the check before the pack");
    await Bun.sleep(30);
    expect(mover(k.o.hub).status().phase).toBe("packing");
    expect(k.cloud.c.calls.some((c) => c.startsWith("POST /transfer/v1/imports"))).toBe(false);
    expect(existsSync(join(k.p.home, "move"))).toBe(false);
  } finally {
    s.wait = undefined;
    answer();
    await round;
  }
  expect((await until(k, ended)).phase).toBe("done");
  expect(refreshOf(k.o.hub)).toBe("rt-1");
  // What went up carries the sign-in the renewal left, the one the service still takes.
  const there = place();
  try {
    const file = join(there.dir, "moved.tar");
    writeFileSync(file, Buffer.concat([...k.cloud.c.pieces.entries()].sort(([a], [b]) => a - b).map(([, piece]) => piece)));
    await importInto(there, file, { passphrase: "a-passphrase-the-hub-made-itself-000000000" });
    const o = await open(there);
    try {
      expect(refreshOf(o.hub)).toBe("rt-1");
    } finally {
      o.close();
    }
  } finally {
    there.done();
  }
  // Moved: the loop's round and an agent's turned-away token both leave the sign-in to the cloud.
  later(k);
  await renewDue(k.o.hub);
  expect(await renewNow(k.o.hub, TEAM_TOOL, "tracker")).toBe("later");
  expect(s.renewals).toEqual(["rt-0"]);
  expect(refreshOf(k.o.hub)).toBe("rt-1");
});

/** The cloud answers nothing until the returned function is called: a move kept under way. */
function cloudHeld(k: Kit): () => void {
  const deps = k.o.hub.peek<MoveDeps>("hub_move_deps")!;
  const answer = deps.fetch!;
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  deps.fetch = async (url, init) => {
    await gate;
    return answer(url, init);
  };
  return go;
}

test("while the move is under way nothing is renewed, and a move that fails, is stopped or is undone lets the sign-ins be renewed here again", async () => {
  // Refused by the team: the pause lifts with the failure.
  const failed = await kit();
  const f = signedIn(failed);
  failed.cloud.c.check = { empty: false, why: "bots" };
  let go = cloudHeld(failed);
  start(failed);
  expect(await renewNow(failed.o.hub, TEAM_TOOL, "tracker")).toBe("later");
  await renewDue(failed.o.hub);
  expect(f.renewals).toEqual([]);
  go();
  expect((await until(failed, ended)).paused).toBeUndefined();
  await renewDue(failed.o.hub);
  expect(f.renewals).toEqual(["rt-0"]);
  service?.stop();

  // Stopped by the person.
  const stopped = await kit();
  const c = signedIn(stopped);
  go = cloudHeld(stopped);
  start(stopped);
  await renewDue(stopped.o.hub);
  expect(c.renewals).toEqual([]);
  mover(stopped.o.hub).cancel();
  go();
  expect((await until(stopped, ended)).paused).toBeUndefined();
  await renewDue(stopped.o.hub);
  expect(c.renewals).toEqual(["rt-0"]);
  service?.stop();

  // Moved, then undone.
  const undone = await kit();
  const u = signedIn(undone);
  start(undone);
  await until(undone, ended);
  await renewDue(undone.o.hub);
  expect(u.renewals).toEqual([]);
  await undone.o.call(undone.o.device().caller, "hub_move_resume");
  await renewDue(undone.o.hub);
  expect(u.renewals).toEqual(["rt-0"]);
  expect(refreshOf(undone.o.hub)).toBe("rt-1");
});

test("a workspace restarted halfway through its move renews again once the move has ended, and one restarted after it moved still rests", async () => {
  // Halfway: the pause is kept until the start has ended the move (`recover`), and lifts with it.
  const k = await kit();
  const s = signedIn(k);
  mover(k.o.hub).start({ url: TEAM, key: KEY, team: "acme" });
  mover(k.o.hub).cancel();
  await until(k, ended);
  const m = mover(k.o.hub);
  (m as unknown as { kept: unknown }).kept = { team: "acme", url: TEAM, since: "2026-10-17T10:00:00.000Z", key: (await sealedKeyOf(k)) ?? "", runId: RUN };
  (m as unknown as { phase: string }).phase = "idle";
  k.cloud.c.runState = "uploading";
  await renewDue(k.o.hub);
  expect(s.renewals).toEqual([]);
  m.recover();
  await until(k, (x) => x.phase === "failed", "the restart's end");
  await renewDue(k.o.hub);
  expect(s.renewals).toEqual(["rt-0"]);
  service?.stop();

  // Moved, then started again: the renewal loop's first round runs before the move's own start, and still rests.
  const moved = await kit();
  const t = signedIn(moved);
  start(moved);
  expect((await until(moved, ended)).phase).toBe("done");
  moved.o.close();
  moved.o = await open(moved.p);
  moved.o.hub.area("hub_move_deps", () => ({ fetch: moved.cloud.fetch, sleep: async () => Bun.sleep(0), passphrase: () => "unused", version: "1.2.3", cutMs: 60_000, pollMs: 1_000, kdfN: 1024 }) satisfies MoveDeps);
  later(moved);
  startSignIns(moved.o.hub);
  await Bun.sleep(50);
  expect(await renewNow(moved.o.hub, TEAM_TOOL, "tracker")).toBe("later");
  expect(t.renewals).toEqual([]);
  expect(refreshOf(moved.o.hub)).toBe("rt-0");
});

test("after an Undo, a sign-in the cloud renewed in between is refused here and reads signed out by the service's name", async () => {
  const k = await kit();
  const s = signedIn(k);
  start(k);
  await until(k, ended);
  // The cloud workspace renewed it meanwhile: the service has ended the token this copy keeps.
  s.ended.add("rt-0");
  await k.o.call(k.o.device().caller, "hub_move_resume");
  await renewDue(k.o.hub);
  expect(s.renewals).toEqual(["rt-0"]);
  expect(signIn(k)).toMatchObject({ status: "signed_out", problem: "`127.0.0.1` ended the sign-in (revoked), so you need to sign in again." });
});

test("a move stopped during the check before the pack ends at once: it doesn't wait for a renewal under way", async () => {
  const k = await kit();
  const s = signedIn(k);
  let answer!: () => void;
  s.wait = new Promise<void>((r) => (answer = r));
  const round = renewDue(k.o.hub);
  for (let i = 0; s.renewals.length === 0; i++) {
    if (i > 2000) throw new Error("the renewal never reached the service");
    await Bun.sleep(1);
  }
  try {
    const go = cloudHeld(k);
    start(k);
    mover(k.o.hub).cancel();
    go();
    // The check is answered after the Stop: the service still holds the renewal's answer, and the pause is lifted.
    const stopped = await until(k, ended, "the stopped move's end");
    expect(s.renewals).toEqual(["rt-0"]);
    expect(refreshOf(k.o.hub)).toBe("rt-0");
    expect(stopped.paused).toBeUndefined();
    expect(mover(k.o.hub).hold()).toBeUndefined();
  } finally {
    s.wait = undefined;
    answer();
    await round;
  }
  expect(refreshOf(k.o.hub)).toBe("rt-1");
});

// Move to the cloud (src/hub/transfer/move.ts) against a stand-in for fleetd cloud's owner routes, in memory: the
// pause and its undo, the upload in pieces with a cut waited out and a dropped upload sent again, each way it stops
// (a cut too long, a team with data, too big, an older cloud, the sign-in gone, the cloud's import failing, a restart)
// leaving the hub as it was and its pause lifted, and the machines' hand-off: a code over each linked node's link, a
// machine offline handed over once it links, a node too old updated first. Never the real cloud.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { leadWiring } from "../src/hub/leads/ports.ts";
import { HubHost } from "../src/hub/train/hub_host.ts";
import { start as startMove } from "../src/hub/transfer/loops.ts";
import { FAILED_FILE, MOVE_FILE, Mover, mover, type MoveDeps } from "../src/hub/transfer/move.ts";
import { checkExport, exportKey } from "../src/hub/transfer/import.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { automations } from "../src/hub/automations/index.ts";
import { CAP_REJOIN } from "../src/shared/node_link.ts";
import type { HubMove, Machine } from "../src/shared/contracts.ts";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { open, place, stateOf, type Opened, type Place } from "./transfer-kit.ts";
import { PROJECT } from "./hub-helpers.ts";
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

test("a moved workspace's merge train holds: its host says why, and runs again once the move is undone", async () => {
  const k = await kit();
  const host = new HubHost(k.o.hub);
  expect(host.moved()).toBeUndefined();
  start(k);
  await until(k, ended);
  expect(host.moved()).toBe("this workspace moved to fleetd cloud (acme)");
  await k.o.call(k.o.device().caller, "hub_move_resume");
  expect(host.moved()).toBeUndefined();
});

test("a moved workspace's automations skip their runs, saying why", async () => {
  const k = await kit();
  store(k.o.hub).projectsUpsertMany(PROJECT.machineId, [{ projectId: PROJECT.projectId, title: "Shop", workspaceRoot: "/w/shop", lastActivityAt: "2026-10-17T10:00:00Z", repos: [] } as never]);
  const [a] = automations(k.o.hub).create({ projectRef: PROJECT, name: "nightly", prompt: "check", webhook: true, by: "human" } as never);
  start(k);
  await until(k, ended);
  const run = await automations(k.o.hub).run(a.automationId, { kind: "webhook", payload: "x" });
  expect(run.state).toBe("skipped");
  expect(run.why).toBe("this workspace moved to fleetd cloud (acme)");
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

test("an upload the cloud dropped goes up again from its first piece", async () => {
  const k = await kit();
  k.cloud.c.once.push(["PUT /transfer/v1/imports/11111111-2222-4333-8444-555555555555/2", { status: 404, body: { code: "not_found", message: "No such run of this team.", fix: "Start the import again." } }]);
  start(k);
  expect((await until(k, ended)).phase).toBe("done");
  expect(k.cloud.c.runs).toBe(2);
});

test("a cloud that offers `direct` takes each piece straight into its store, by an address it signs, without the team's key", async () => {
  const k = await kit();
  k.cloud.c.begin = { pieceBytes: 4096, direct: true };
  start(k);
  expect((await until(k, ended)).phase).toBe("done");
  const n = k.cloud.c.pieces.size;
  expect(n).toBeGreaterThan(1);
  // Never through the service: each piece is an address, a PUT to the store, then done.
  expect(k.cloud.c.calls.some((c) => /^PUT \/transfer/.test(c))).toBe(false);
  expect(k.cloud.c.storeCalls).toEqual(Array.from({ length: n }, (_, i) => `PUT ${i + 1}`));
  expect(k.cloud.c.calls.filter((c) => c.endsWith("/done")).length).toBe(n);
  // The cloud read what was sent: the whole export, its secrets open under the passphrase.
  expect(k.cloud.c.secretsOpened).toBe(true);
});

test("a cloud that takes pieces in any order gets several at once, and the whole export arrives", async () => {
  const k = await kit();
  k.cloud.c.begin = { pieceBytes: 4096, direct: true, piecesAhead: 16 };
  let now = 0;
  let most = 0;
  k.cloud.c.storeWait = async () => {
    most = Math.max(most, ++now);
    await Bun.sleep(2);
    now--;
  };
  start(k);
  expect((await until(k, ended)).phase).toBe("done");
  const n = k.cloud.c.pieces.size;
  expect(n).toBeGreaterThan(8);
  // Eight at once, never more, each piece once.
  expect(most).toBe(8);
  expect(k.cloud.c.storeCalls.toSorted()).toEqual(Array.from({ length: n }, (_, i) => `PUT ${i + 1}`).toSorted());
  expect(k.cloud.c.secretsOpened).toBe(true);
  expect(mover(k.o.hub).status().progress).toBeUndefined();
});

test("a run the cloud ended while pieces go up at once stops the others, and the upload goes again from its first piece", async () => {
  const k = await kit();
  k.cloud.c.begin = { pieceBytes: 4096, direct: true, piecesAhead: 16 };
  k.cloud.c.once.push([`POST /transfer/v1/imports/${RUN}/3/url`, { status: 404, body: { code: "not_found", message: "No such run of this team.", fix: "Start the import again." } }]);
  start(k);
  expect((await until(k, ended)).phase).toBe("done");
  expect(k.cloud.c.runs).toBe(2);
  expect(k.cloud.c.secretsOpened).toBe(true);
});

test("a piece the store missed, or didn't take whole, goes again with a fresh address", async () => {
  const k = await kit();
  k.cloud.c.begin = { pieceBytes: 4096, direct: true };
  // A cut, an address the store refused, then one that lands short (done finds it isn't whole): the fourth lands.
  k.cloud.c.storeOnce.push("cut", 403, "short");
  start(k);
  expect((await until(k, ended)).phase).toBe("done");
  expect(k.cloud.c.runs).toBe(1);
  expect(k.cloud.c.storeCalls.slice(0, 4)).toEqual(["PUT 1", "PUT 1", "PUT 1", "PUT 1"]);
  expect(k.cloud.c.calls.filter((c) => c === `POST /transfer/v1/imports/${RUN}/1/url`).length).toBe(4);
  expect(k.cloud.c.secretsOpened).toBe(true);
});

test("a run the cloud ended answers the piece's address, and the upload goes again from its first piece", async () => {
  const k = await kit();
  k.cloud.c.begin = { pieceBytes: 4096, direct: true };
  k.cloud.c.once.push([`POST /transfer/v1/imports/${RUN}/2/url`, { status: 404, body: { code: "not_found", message: "No such run of this team.", fix: "Start the import again." } }]);
  start(k);
  expect((await until(k, ended)).phase).toBe("done");
  expect(k.cloud.c.runs).toBe(2);
});

test("while the cloud loads, the move says the cloud's own step and how far it is, not a full upload bar", async () => {
  const k = await kit();
  k.cloud.c.loading.push({ step: "staging", done: 2, total: 9 }, { step: "loading", done: 4100, total: 12000 });
  const seen: HubMove[] = [];
  k.cloud.c.onRun = () => seen.push(mover(k.o.hub).status());
  start(k);
  expect((await until(k, ended)).phase).toBe("done");
  // The first poll: the upload's bar is gone and the cloud hasn't said yet; then each step as the cloud said it.
  expect(seen.slice(0, 3).map((m) => [m.phase, m.progress])).toEqual([
    ["loading", undefined],
    ["loading", { step: "staging", done: 2, total: 9 }],
    ["loading", { step: "loading", done: 4100, total: 12000 }],
  ]);
  expect(mover(k.o.hub).status().progress).toBeUndefined();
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

test("a workspace too big for the team is refused before a piece goes up", async () => {
  const { k } = await stops((k) => (k.cloud.c.begin = { pieceBytes: 4096, maxBytes: 1000 }), "too_large");
  expect(k.cloud.c.calls.some((c) => c.startsWith("PUT"))).toBe(false);
  expect(k.cloud.c.dropped.length).toBe(1);
});

test("a cloud on an older fleetd than the workspace is said before the upload", async () => {
  const { m, k } = await stops((k) => (k.cloud.c.begin = { pieceBytes: 4096, migrations: MIGRATIONS.slice(0, 3).map((x) => x.name) }), "newer");
  expect(m.failure?.fix).toContain("Try again later");
  expect(k.cloud.c.calls.some((c) => c.startsWith("PUT"))).toBe(false);
});

test("a sign-in that lapses mid-way stops the move and says to sign in again", async () => {
  const { m } = await stops((k) => k.cloud.c.once.push(["PUT /transfer/v1/imports/", { status: 401, body: { code: "unauthorized", message: "This key isn't valid any more." } }]), "signed_out");
  expect(m.failure?.message).toBe("Your sign-in to fleetd cloud ended during the move.");
  expect(m.failure?.fix).toBe("Sign in again, then press Move.");
});

test("an import the cloud couldn't load lifts the pause and says why", async () => {
  const { m } = await stops(
    (k) => (k.cloud.c.outcome = { state: "failed", error: { code: "invalid", reason: "newer", message: "That export is at a migration this fleetd doesn't know.", fix: "Export it again." } }),
    "newer",
  );
  expect(m.failure?.message).toContain("older fleetd");
});

test("a cloud that refuses for its own reason is said in its words with its way forward", async () => {
  const { m } = await stops((k) => k.cloud.c.once.push(["POST /transfer/v1/imports", { status: 409, body: { code: "conflict", reason: "busy", message: "Another export or import of this team is running.", fix: "Wait." } }]), "refused");
  expect(m.failure?.message).toBe("Another move into acme is running.");
});

test("a team the check before the pack says isn't empty is said in seconds: nothing packed, no upload opened", async () => {
  const { k, m } = await stops((k) => (k.cloud.c.check = { empty: false, why: "not_empty", maxBytes: 1 << 30, migrations: [] }), "not_empty");
  expect(m.failure?.message).toBe("acme already has bots or data, and a workspace moves only into an empty team.");
  expect(k.cloud.c.calls).toEqual(["GET /transfer/v1/imports/check"]);
});

test("the check's other refusals: another move running, and a person who isn't the team's owner", async () => {
  const busy = await stops((k) => (k.cloud.c.check = { empty: false, why: "busy" }), "refused");
  expect(busy.m.failure?.message).toBe("Another move into acme is running.");
  const forbidden = await stops((k) => (k.cloud.c.check = { empty: false, why: "forbidden" }), "signed_out");
  expect(forbidden.m.failure?.message).toBe("Only an owner of acme can move a workspace into it.");
  for (const { k } of [busy, forbidden]) expect(k.cloud.c.calls).toEqual(["GET /transfer/v1/imports/check"]);
});

test("a cloud older than this workspace is said by the check, before the pack", async () => {
  const { k } = await stops((k) => (k.cloud.c.check = { empty: true, migrations: MIGRATIONS.slice(0, 3).map((x) => x.name) }), "newer");
  expect(k.cloud.c.calls).toEqual(["GET /transfer/v1/imports/check"]);
});

test("a packed workspace bigger than the room the check said is refused without opening an upload", async () => {
  const { k, m } = await stops((k) => (k.cloud.c.check = { empty: true, maxBytes: 1000 }), "too_large");
  expect(m.failure?.message).toMatch(/^This workspace's data is [\d.]+ kB, and acme has room for 1\.0 kB\.$/);
  expect(k.cloud.c.calls).toEqual(["GET /transfer/v1/imports/check"]);
  expect(k.cloud.c.runs).toBe(0);
});

test("a cloud without the check still moves, sizing the workspace at the upload's start", async () => {
  const k = await kit();
  k.cloud.c.check = undefined;
  start(k);
  expect((await until(k, ended)).phase).toBe("done");
  expect(k.cloud.c.calls[0]).toBe("GET /transfer/v1/imports/check");
});

test("an upload given up tells the cloud why, so its record says too", async () => {
  const { k } = await stops((k) => (k.cloud.c.begin = { pieceBytes: 4096, maxBytes: 1000 }), "too_large");
  expect(k.cloud.c.dropBodies).toEqual([{ reason: "too_large", message: expect.stringContaining("has room for 1.0 kB") }]);
});

test("the upload says how far it is, piece by piece, out of the whole file", async () => {
  const k = await kit();
  const seen: HubMove[] = [];
  k.cloud.c.onPut = () => seen.push(mover(k.o.hub).status());
  start(k);
  expect((await until(k, ended)).phase).toBe("done");
  expect(seen.length).toBe(k.cloud.c.pieces.size);
  const total = seen[0]!.progress!.total;
  expect(seen.map((m) => [m.phase, m.progress?.step, m.progress?.total, m.totalBytes])).toEqual(seen.map(() => ["uploading", "upload", total, total]));
  expect(seen.map((m) => m.progress!.done)).toEqual(seen.map((_, i) => i * 4096));
  // Once it ends there is nothing in progress to say.
  expect(mover(k.o.hub).status().progress).toBeUndefined();
});

test("a failure is kept across a restart until the next Move or Undo", async () => {
  const { k, m } = await stops((k) => (k.cloud.c.check = { empty: false, why: "not_empty" }), "not_empty");
  const deps = k.o.hub.peek<MoveDeps>("hub_move_deps")!;
  // A new hub process reads it back: the app shows it whenever it looks.
  const again = new Mover(k.o.hub, deps).status();
  expect(again.phase).toBe("failed");
  expect(again.failure).toEqual(m.failure);
  // Undo clears it.
  const undone = new Mover(k.o.hub, deps);
  expect(undone.resume().phase).toBe("idle");
  expect(new Mover(k.o.hub, deps).status().failure).toBeUndefined();
  // So does the next Move.
  k.cloud.c.check = { empty: false, why: "not_empty" };
  const fresh = new Mover(k.o.hub, deps);
  fresh.start({ url: TEAM, key: KEY, team: "acme" });
  for (let i = 0; i < 2000 && fresh.status().phase !== "failed"; i++) await Bun.sleep(1);
  k.cloud.c.check = { empty: true };
  const third = new Mover(k.o.hub, deps);
  expect(third.status().phase).toBe("failed");
  third.start({ url: TEAM, key: KEY, team: "acme" });
  expect(third.status().failure).toBeUndefined();
  for (let i = 0; i < 2000 && !ended(third.status()); i++) await Bun.sleep(1);
  expect(third.status().phase).toBe("done");
  expect(new Mover(k.o.hub, deps).status().failure).toBeUndefined();
});

test("the screen recordings stay on this workspace, and the done move says so under Not moved", async () => {
  const k = await kit();
  const id = "B0123456789abcdef0123456789abcdef";
  k.o.hub.db.conn
    .query("INSERT INTO browser_sessions (session_id, machine_id, project_id, started_ms, state, bytes, data) VALUES (?, 'devbox', 'p1', 1, 'recorded', 11, ?)")
    .run(id, JSON.stringify({ sessionId: id, state: "recorded" }));
  mkdirSync(join(k.p.home, "browser", id), { recursive: true });
  writeFileSync(join(k.p.home, "browser", id, "video.webm"), "video bytes");
  writeFileSync(join(k.p.home, "browser", id, "steps.jsonl"), '{"step":1}\n');
  start(k);
  const done = await until(k, ended);
  expect(done.phase).toBe("done");
  expect(done.skipped).toContain("Screen recordings (2 files, 22 B) stay on this workspace for now.");
  // They're still here, untouched.
  expect(readFileSync(join(k.p.home, "browser", id, "video.webm"), "utf8")).toBe("video bytes");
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

test("Stop before the cloud loads it ends the upload: nothing changed on either side", async () => {
  const k = await kit();
  k.cloud.c.cut = "PUT";
  start(k);
  await Bun.sleep(2);
  const stopped = await k.o.call(k.o.device().caller, "hub_move_cancel");
  expect(["packing", "uploading", "failed"]).toContain(stopped.move.phase);
  const m = await until(k, ended);
  expect(m.failure?.reason).toBe("cancelled");
  expect(m.paused).toBeUndefined();
});

test("only a person with Admin everywhere moves the workspace", async () => {
  const k = await kit();
  const member = k.o.device(k.o.owner.personId, "phone", [{ role: "operate", machines: "*" }]);
  await expect(k.o.call(member.caller, "hub_move_start", { url: TEAM, key: KEY, team: "acme" })).rejects.toThrow("forbidden");
  expect((await k.o.call(member.caller, "hub_move_status")).move.phase).toBe("idle");
});

test("once moved, each linked machine gets the team's address and its own code over its link, and ticks over as it joins", async () => {
  const k = await kit({ machines: ["devbox", "laptop"] });
  k.cloud.c.outcome = { state: "done", summary: { machines: [{ machineId: "devbox", name: "devbox" }, { machineId: "laptop", name: "laptop" }] } };
  start(k);
  await until(k, (m) => m.machines.length === 2 && m.machines.every((x) => x.state === "rejoining"), "both handed over");
  expect(k.sent.map((s) => s.machineId).sort()).toEqual(["devbox", "laptop"]);
  for (const s of k.sent) {
    expect(s.frame).toMatchObject({ t: "node_action", action: "rejoin", rejoin: { hub: TEAM } });
    expect(String((s.frame.rejoin as { code: string }).code)).toStartWith("fle_code");
  }
  // They enrol there and leave this hub's links.
  k.cloud.c.joined.add("devbox").add("laptop");
  k.linked.clear();
  await until(k, (m) => m.machines.every((x) => x.state === "joined"), "both joined");
  // Every machine joined: the key goes.
  await Bun.sleep(5);
  expect(JSON.parse(await Bun.file(join(k.p.home, MOVE_FILE)).text()).key).toBeUndefined();
});

test("a machine offline during the move rejoins once it links again", async () => {
  const k = await kit({ machines: ["devbox"] });
  k.linked.clear();
  k.cloud.c.outcome = { state: "done", summary: { machines: [{ machineId: "devbox", name: "devbox" }] } };
  start(k);
  const m = await until(k, (m) => m.machines[0]?.state === "offline", "offline");
  expect(m.machines[0]?.why).toBeUndefined();
  expect(k.sent).toEqual([]);
  k.linked.add("devbox");
  await until(k, (m) => m.machines[0]?.state === "rejoining", "handed over");
  expect(k.sent.length).toBe(1);
});

test("a node too old to rejoin by itself is updated first, and says so plainly", async () => {
  const k = await kit({ machines: ["devbox"] });
  k.caps.set("devbox", []);
  k.cloud.c.outcome = { state: "done", summary: { machines: [{ machineId: "devbox", name: "devbox" }] } };
  start(k);
  const m = await until(k, (m) => m.machines[0]?.state === "updating", "updating");
  expect(m.machines[0]?.why).toContain("older fleetd");
  expect(k.sent).toEqual([]);
  // Updated, it links again listing the capability, and is handed over.
  k.caps.set("devbox", [CAP_REJOIN]);
  await until(k, (m) => m.machines[0]?.state === "rejoining", "handed over");
});

test("a hand-off the node refuses is said and tried again with a fresh code", async () => {
  const k = await kit({ machines: ["devbox"] });
  let n = 0;
  k.nodeAnswer = () => (++n === 1 ? { ok: false, message: "the new workspace refused it: that code ran out" } : { ok: true, message: "enrolled" });
  k.cloud.c.outcome = { state: "done", summary: { machines: [{ machineId: "devbox", name: "devbox" }] } };
  start(k);
  await until(k, (m) => m.machines[0]?.state === "rejoining" && k.sent.length === 2, "the second hand-off");
  const codes = k.sent.map((s) => (s.frame.rejoin as { code: string }).code);
  expect(codes[0]).not.toBe(codes[1]);
});

test("a start the cloud refuses never started: the upload goes and the pause lifts, saying why", async () => {
  const { k, m } = await stops(
    (k) => k.cloud.c.once.push(["POST /transfer/v1/imports/11111111-2222-4333-8444-555555555555/start", { status: 403, body: { code: "invalid", reason: "passphrase", message: "That passphrase doesn't open the export's secrets.", fix: "Start again." } }]),
    "refused",
  );
  expect(m.failure?.message).toContain("That passphrase doesn't open the export's secrets.");
  expect(k.cloud.c.dropped).toEqual([`/transfer/v1/imports/${RUN}`]);
});

test("a start cut off before it landed is found never started: the upload goes and the pause lifts", async () => {
  const { k, m } = await stops((k) => (k.cloud.c.cut = "POST /transfer/v1/imports/11111111-2222-4333-8444-555555555555/start"), "offline");
  expect(m.failure?.message).toBe("fleetd cloud never got the start of the move. Nothing changed on either side.");
  expect(k.cloud.c.dropped).toEqual([`/transfer/v1/imports/${RUN}`]);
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

test("a restart after the start finds the cloud took it, and follows the move to its end", async () => {
  const k = await kit();
  start(k);
  await until(k, ended);
  const m = mover(k.o.hub) as unknown as { kept: Record<string, unknown>; phase: string; recover(): void; status(): HubMove };
  // As a restart finds it: the start sent, its answer never kept, the cloud loading.
  m.kept = { team: "acme", url: TEAM, since: "2026-10-17T10:00:00.000Z", key: (await sealedKeyOf(k)) ?? "", runId: RUN };
  m.phase = "idle";
  m.recover();
  const s = await until(k, (x) => x.phase === "done", "done again");
  expect(s.paused).toBeDefined();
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

test("a cloud that takes the older history after opens the team without it, then that history follows into the open team", async () => {
  const k = await kit();
  k.cloud.c.check = { empty: true, historyTables: [...MOVED_LATER] };
  withHistory(k);
  start(k);
  const done = await until(k, ended);
  expect(done.phase).toBe("done");
  // The move: every table, the day's events and the machine's state; the recent attachment's file alone.
  const [move, history] = await (async () => {
    for (let i = 0; i < 2000 && k.cloud.c.loaded.length < 2; i++) await Bun.sleep(1);
    return k.cloud.c.loaded;
  })();
  expect(move?.runId).toBe(RUN);
  expect(move?.rows.events).toBe(3);
  expect(move?.rows.attachments).toBe(2);
  expect(move?.attachments).toBe(1);
  // Then the rest, into the team the move opened: the older events and the older attachment's file, nothing else.
  expect(k.cloud.c.history.of).toEqual([RUN]);
  expect(history?.runId).toBe(HIST);
  expect(history?.rows).toEqual({ events: 5 });
  expect(history?.attachments).toBe(1);
  // It carries no secrets, so it goes with no passphrase.
  expect(k.cloud.c.history.passphrase).toEqual([undefined]);
  await until(k, () => (JSON.parse(readFileSync(join(k.p.home, MOVE_FILE), "utf8")) as { history?: { state: string } }).history?.state === "done", "the history");
  expect(mover(k.o.hub).status().skipped).toBeUndefined();
});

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

test("a cloud that names no history tables takes the move in one file", async () => {
  const k = await kit();
  k.cloud.c.check = { empty: true };
  withHistory(k);
  start(k);
  expect((await until(k, ended)).phase).toBe("done");
  const [move, ...rest] = k.cloud.c.loaded;
  expect(move?.rows.events).toBe(8);
  expect(move?.attachments).toBe(2);
  expect(rest).toEqual([]);
  expect(k.cloud.c.history.of).toEqual([]);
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

test("a history load that fails once goes again and arrives", async () => {
  const k = await kit();
  k.cloud.c.check = { empty: true, historyTables: [...MOVED_LATER] };
  k.cloud.c.historyOutcomes = ["failed"];
  withHistory(k);
  start(k);
  await until(k, ended);
  await until(k, () => (JSON.parse(readFileSync(join(k.p.home, MOVE_FILE), "utf8")) as { history?: { state: string } }).history?.state === "done", "the history");
  expect(k.cloud.c.history.of).toEqual([RUN, RUN]);
});

test("a cloud without the history route gets the whole workspace in the move, and nothing follows", async () => {
  const k = await kit();
  withHistory(k);
  start(k);
  expect((await until(k, ended)).phase).toBe("done");
  expect(k.cloud.c.loaded).toHaveLength(1);
  expect(k.cloud.c.loaded[0]?.rows.events).toBe(8);
  expect(k.cloud.c.loaded[0]?.attachments).toBe(2);
  expect(k.cloud.c.history.of).toEqual([]);
});

test("Undo while the history goes ends it: the pause lifts and nothing more is sent", async () => {
  const k = await kit();
  k.cloud.c.check = { empty: true, historyTables: [...MOVED_LATER] };
  withHistory(k);
  // The cloud is slow to take the history's start: the person presses Undo meanwhile.
  let release = () => {};
  k.cloud.c.historyWait = () => new Promise<void>((r) => (release = r));
  start(k);
  await until(k, ended);
  await until(k, () => k.cloud.c.history.starting, "the history's start");
  mover(k.o.hub).resume();
  release();
  await Bun.sleep(20);
  expect(mover(k.o.hub).status().phase).toBe("idle");
  expect(existsSync(join(k.p.home, MOVE_FILE))).toBe(false);
  expect(existsSync(join(k.p.home, "move", "history.tar"))).toBe(false);
  expect(k.cloud.c.history.of).toEqual([RUN]);
  expect(k.cloud.c.calls.filter((c) => c.startsWith(`GET /transfer/v1/runs/${HIST}`))).toEqual([]);
});

test("a restart while the history loads follows that load to its end, without sending it again", async () => {
  const k = await kit();
  k.cloud.c.check = { empty: true, historyTables: [...MOVED_LATER] };
  withHistory(k);
  let release = () => {};
  k.cloud.c.historyWait = () => new Promise<void>((r) => (release = r));
  start(k);
  await until(k, ended);
  await until(k, () => k.cloud.c.history.starting, "the history's start");
  const m = mover(k.o.hub) as unknown as { kept: Record<string, unknown>; recover(): void };
  // The key, as it was kept while the history went (it is forgotten once that ends, every machine joined).
  const kept = { ...m.kept };
  release();
  await until(k, () => (JSON.parse(readFileSync(join(k.p.home, MOVE_FILE), "utf8")) as { history?: { state: string } }).history?.state === "done", "the history");
  expect(m.kept.key).toBeUndefined();
  // As a restart finds it: the history's load started, its end not yet seen.
  m.kept = { ...kept, history: { state: "sending", runId: HIST, started: true } };
  m.recover();
  await until(k, () => (m.kept.history as { state: string }).state === "done", "the history again");
  expect(k.cloud.c.history.of).toEqual([RUN]);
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

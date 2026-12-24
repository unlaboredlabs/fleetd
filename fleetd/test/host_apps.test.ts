// A self-hosted workspace's own app on GitCafe and on Origin (hub/host_apps), against a stand-in for each host that
// checks every JWT's signature and claims as the host does: the guide, the key through the sealed field and kept
// sealed, an installation id that counts only once that key has read it, tokens limited to named repos and scopes
// (never to none of either), the hub's own client with a token of its own, the repos to add, the rules that stand in
// a merge's way, disconnecting with a machine offline, a restart in the middle of each, and an admin-only surface.
// No key, JWT or token is in any answer, refusal or log line.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync, type KeyObject, verify } from "node:crypto";
import { Hub } from "../src/hub/api/hub.ts";
import { Registry, type Caller } from "../src/hub/api/registry.ts";
import { appHosts } from "../src/hub/host_apps/clients.ts";
import { type AppHost, type HostApps, hostApps } from "../src/hub/host_apps/index.ts";
import { start } from "../src/hub/host_apps/loops.ts";
import { NEVER, ON_GITHUB } from "../src/hub/host_apps/rules.ts";
import { deliverAtLaunch, hostTokens, kept, renew } from "../src/hub/host_tokens/index.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { trainArea } from "../src/hub/train/index.ts";
import { isoMs } from "../src/hub/train/seams.ts";
import { watchers } from "../src/hub/watchers/index.ts";
import { hubLandingPorts } from "../src/hub/work/landings.ts";
import type { Automation, Grant } from "../src/shared/contracts.ts";
import { LOGINS } from "../src/shared/git_login.ts";
import { CAP_GIT_HOSTS } from "../src/shared/node_link.ts";
import { openSealed, publicKeyOf, seal } from "../src/shared/sealed_box.ts";
import { noSync, openHubDb, tempHome } from "./helpers.ts";

const BOTH: readonly AppHost[] = ["gitcafe", "origin"];
const MIN = 60_000;

/** A key pair as the admin makes it with the guide's commands. */
function pair(host: AppHost): { pem: string; publicKey: KeyObject } {
  if (host === "gitcafe") {
    const k = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    return { pem: String(k.privateKey.export({ type: "sec1", format: "pem" })), publicKey: k.publicKey };
  }
  const k = generateKeyPairSync("ed25519");
  return { pem: String(k.privateKey.export({ type: "pkcs8", format: "pem" })), publicKey: k.publicKey };
}
/** The pair whose public half is registered at each stand-in, and one that is registered nowhere. */
const KEYS = { gitcafe: pair("gitcafe"), origin: pair("origin") };
const STRANGER = { gitcafe: pair("gitcafe"), origin: pair("origin") };

const FACTS = {
  gitcafe: { name: "GitCafe", key: "git.cafe", appId: "app_cafe1", keyId: "fleetd-1", slug: "fleetd-acme", installation: "inst_cafe1", prefix: "gct_" },
  origin: { name: "Origin", key: "origin.cursor.com", appId: "app_origin1", keyId: undefined, slug: undefined, installation: "inst_origin1", prefix: "oit_" },
} as const;
const shop = (host: AppHost) => `${FACTS[host].key}/acme/shop`;
const api = (host: AppHost) => `${FACTS[host].key}/acme/api`;
const site = (host: AppHost) => `${FACTS[host].key}/acme/site`;

/** Every scope fleetd's app asks each host for: what an installation that approved all of it holds. */
const ALL = {
  gitcafe: ["repo:metadata:write", "repo:contents:write", "repo:checks:write", "repo:rulesets:read", "pr:contents:write", "pr:review:write", "pr:merge:write", "comment:contents:write"],
  origin: [
    "repository:metadata:read",
    "repository:contents:write",
    "repository:pull_requests:write",
    "repository:pull_requests:reviews:write",
    "repository:checks:write",
    "repository:labels:write",
    "repository:rulesets:read",
    "repository:members:read",
    "repository:mirror:read",
  ],
};

class ManualClock {
  constructor(public ms: number) {}
  now() {
    return this.ms;
  }
  advance(ms: number) {
    this.ms += ms;
  }
}

type Inst = { id: string; appId: string; account: string; scopes: string[]; uninstalled?: boolean };
type FakeRepo = { id: string; owner: string; name: string; mirror?: boolean };
type Mint = { token: string; installation: string; repoIds?: string[]; scopes: string[]; jwtLifeS: number };

/** A stand-in for one host: what it holds, and what it saw. */
type Fake = {
  host: AppHost;
  base: string;
  stop(): void;
  installations: Map<string, Inst>;
  repos: FakeRepo[];
  /** Every token made, in order, with what it was asked to reach. */
  mints: Mint[];
  /** The tokens it still takes, to when each ends. */
  live: Map<string, { ends: number; mint: Mint }>;
  revoked: string[];
  deleted: string[];
  badJwts: number;
  /** The life of each JWT it took that asked for no token. */
  readJwtLives: number[];
  calls: string[];
  /** While set, every call is answered with this status. */
  down?: number;
  /** Answers for an installation whoever asks: a host that got it wrong. */
  lies?: boolean;
  /** Refuses to revoke a token, which goes on working. */
  keepsTokens?: boolean;
  /** Called as GitCafe is asked for a token, which it makes only once this is over. */
  beforeMint?: () => Promise<void>;
  /** The repo names GitCafe says a new token reaches, where it isn't what was asked. */
  reaches?: string[];
  /** What the read of a branch's rules answers. */
  rules: unknown;
  jtis: Set<string>;
};

/** The claims of an app's JWT the host takes for a call to `url`, or undefined. */
function claimsOf(fake: Fake, clock: ManualClock, jwt: string, url: string): { iss: string; lifeS: number; exp: number } | undefined {
  try {
    const [h, c, s] = jwt.split(".");
    if (!h || !c || !s) return undefined;
    const header = JSON.parse(Buffer.from(h, "base64url").toString()) as Record<string, unknown>;
    const claims = JSON.parse(Buffer.from(c, "base64url").toString()) as Record<string, any>;
    const signed = Buffer.from(`${h}.${c}`);
    const signature = Buffer.from(s, "base64url");
    const nowS = clock.ms / 1000;
    if (claims.iss !== FACTS[fake.host].appId || !(claims.exp > nowS) || claims.iat > nowS + 60) return undefined;
    if (fake.host === "gitcafe") {
      if (header.alg !== "ES256" || header.kid !== FACTS.gitcafe.keyId) return undefined;
      if (claims.sub !== claims.iss || claims.aud !== url || typeof claims.jti !== "string" || fake.jtis.has(claims.jti) || claims.exp - claims.iat > 300) return undefined;
      if (!verify("sha256", signed, { key: KEYS.gitcafe.publicKey, dsaEncoding: "ieee-p1363" }, signature)) return undefined;
      fake.jtis.add(claims.jti);
    } else {
      if (header.alg !== "EdDSA" || header.kid !== claims.iss || claims.aud !== "origin-apps" || claims.exp - claims.iat > 900) return undefined;
      if (!verify(null, signed, KEYS.origin.publicKey, signature)) return undefined;
    }
    return { iss: claims.iss, lifeS: claims.exp - claims.iat, exp: claims.exp };
  } catch {
    return undefined;
  }
}

const cleanups: (() => void)[] = [];
afterAll(() => cleanups.forEach((c) => c()));

function standIn(host: AppHost, clock: ManualClock): Fake {
  const f = FACTS[host];
  // Each host's own shape for a refusal: GitCafe's application/problem+json, Origin's `message`.
  const refused = (status: number, message: string) =>
    host === "gitcafe"
      ? new Response(JSON.stringify({ type: "https://cafe.sh/errors/refused", title: "Refused", detail: message, status }), { status, headers: { "content-type": "application/problem+json" } })
      : Response.json({ message }, { status });
  const fake: Fake = {
    host,
    base: "",
    stop: () => {},
    installations: new Map([
      [f.installation, { id: f.installation, appId: f.appId, account: "acme", scopes: [...ALL[host]] }],
      // Another app's, on another account.
      ["inst_other", { id: "inst_other", appId: "app_other", account: "rival", scopes: [...ALL[host]] }],
    ]),
    repos: [
      { id: "r_shop", owner: "acme", name: "shop" },
      { id: "r_api", owner: "acme", name: "api" },
      { id: "r_site", owner: "acme", name: "site", mirror: true },
      { id: "r_next", owner: "acme2", name: "next" },
      { id: "r_secret", owner: "rival", name: "secret" },
    ],
    mints: [],
    live: new Map(),
    revoked: [],
    deleted: [],
    badJwts: 0,
    readJwtLives: [],
    calls: [],
    rules: host === "gitcafe" ? { branch: "main", context: "pull_request", config: 1, bypassed: false, rules: [] } : { rulesets: [] },
    jtis: new Set(),
  };
  const at = () => isoMs(clock.ms);
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const p = url.pathname;
      fake.calls.push(`${req.method} ${p}${url.search}`);
      if (fake.down !== undefined) return refused(fake.down, "down for maintenance");
      const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
      const body = (req.method === "POST" ? await req.json().catch(() => ({})) : {}) as Record<string, any>;
      const app = (jwt: string, mint = false) => {
        const c = claimsOf(fake, clock, jwt, `${fake.base}${p}`);
        if (!c) fake.badJwts++;
        else if (!mint) fake.readJwtLives.push(c.lifeS);
        return c;
      };
      const mine = (id: string, iss: string) => {
        const i = fake.installations.get(id);
        return i && (i.appId === iss || fake.lies) ? i : undefined;
      };
      const make = (i: Inst, repoIds: string[] | undefined, scopes: string[], jwt: { lifeS: number; exp: number }) => {
        const mint: Mint = { token: `${f.prefix}standin${String(fake.mints.length + 1).padStart(6, "0")}`, installation: i.id, scopes, jwtLifeS: jwt.lifeS };
        if (repoIds !== undefined) mint.repoIds = repoIds;
        // Origin's never outlives the JWT that asked for it.
        const ends = host === "origin" ? Math.min(clock.ms + 15 * MIN, jwt.exp * 1000) : clock.ms + 15 * MIN;
        fake.mints.push(mint);
        fake.live.set(mint.token, { ends, mint });
        return { mint, expiresAt: isoMs(ends) };
      };
      /** The token the call came with, while the host takes it. */
      const token = () => {
        const t = fake.live.get(bearer);
        const i = t && fake.installations.get(t.mint.installation);
        return t && t.ends > clock.ms && i && !i.uninstalled ? t.mint : undefined;
      };
      const reach = (mint: Mint) => {
        const account = fake.installations.get(mint.installation)!.account;
        return fake.repos.filter((r) => r.owner === account && (mint.repoIds === undefined || mint.repoIds.includes(r.id)));
      };

      if (host === "gitcafe") {
        // As the real one answers: one 403 for an installation uninstalled, another app's, an unknown Key ID and a bad
        // signature, and never which.
        const forbidden = () =>
          new Response(JSON.stringify({ type: "https://cafe.sh/errors/forbidden", title: "Forbidden", status: 403, detail: "The authenticated principal cannot perform this operation." }), {
            status: 403,
            headers: { "content-type": "application/problem+json" },
          });
        const inst = /^\/api\/apps\/installations\/([^/]+)$/.exec(p);
        if (inst && req.method === "GET") {
          const c = app(bearer);
          if (!c) return forbidden();
          const i = mine(inst[1]!, c.iss);
          if (!i || i.uninstalled) return forbidden();
          return Response.json({
            id: i.id,
            appId: i.appId,
            org: i.account,
            bot: { actorId: `bot_${i.id}` },
            permissions: i.scopes.map((s) => ({ kind: s.split(":")[0], family: s.split(":")[1], level: s.split(":")[2] })),
            uninstalledAt: null,
            pausedAt: null,
            suspendedAt: null,
          });
        }
        const mint = /^\/api\/apps\/installations\/([^/]+)\/access_tokens$/.exec(p);
        if (mint && req.method === "POST") {
          await fake.beforeMint?.();
          if (body.client_assertion_type !== "urn:ietf:params:oauth:client-assertion-type:jwt-bearer") return refused(400, "unknown assertion type");
          const c = app(String(body.client_assertion), true);
          if (!c) return forbidden();
          const i = mine(mint[1]!, c.iss);
          if (!i || i.uninstalled) return forbidden();
          const scopes = (body.permissions as { kind: string; family: string; level: string }[]).map((x) => `${x.kind}:${x.family}:${x.level}`);
          const made = make(i, body.repositoryIds, scopes, c);
          return Response.json(
            {
              token: made.mint.token,
              expiresAt: made.expiresAt,
              installationId: i.id,
              actor: `bot_${i.id}`,
              // As the real one answers: bare names, never ids, and those of an app installed on chosen repos when none was asked for.
              repositorySelection: "selected",
              repositories: [...(fake.reaches ?? reach(made.mint).map((r) => r.name))],
              permissions: body.permissions,
            },
            { status: 201 },
          );
        }
        if (p === "/api/apps/installation/token" && req.method === "DELETE") {
          if (fake.keepsTokens) return refused(503, "try again");
          if (!fake.live.delete(bearer)) return refused(401, "token expired");
          fake.revoked.push(bearer);
          return new Response(null, { status: 204 });
        }
        const t = token();
        if (!t) return refused(401, "token expired");
        if (p === "/api/repos" && req.method === "GET") {
          const all = reach(t).filter((r) => r.owner === url.searchParams.get("owner"));
          const from = Number(url.searchParams.get("after") ?? 0);
          return Response.json({
            items: all.slice(from, from + 2).map((r) => ({ id: r.id, owner: r.owner, name: r.name, visibility: "private", description: `the ${r.name}`, updatedAt: at(), archivedAt: null })),
            next: from + 2 < all.length ? String(from + 2) : null,
          });
        }
        const repo = /^\/api\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(p);
        const r = repo && reach(t).find((x) => x.owner === repo[1] && x.name === repo[2]);
        if (repo && r) {
          const rest = repo[3] ?? "/";
          if (rest === "/github/mode") return Response.json({ mirror: r.mirror ? { upstream: `github.com/${r.owner}/${r.name}` } : null });
          if (rest === "/") return Response.json({ id: r.id, owner: r.owner, name: r.name, visibility: "private", description: null, version: 1, defaultBranch: "main", parent: null });
          if (rest === "/rulesets/evaluate") return Response.json(fake.rules);
        }
        return refused(404, "Not found");
      }

      if (p === "/v1/origin/app" && req.method === "GET") {
        const c = app(bearer);
        return c ? Response.json({ id: c.iss, name: "fleetd" }) : refused(401, "invalid token");
      }
      const inst = /^\/v1\/origin\/app\/installations\/([^/]+)$/.exec(p);
      if (inst) {
        const c = app(bearer);
        if (!c) return refused(401, "invalid token");
        const i = mine(inst[1]!, c.iss);
        if (!i) return refused(404, "not found");
        if (req.method === "DELETE") {
          fake.installations.delete(i.id);
          fake.deleted.push(i.id);
          return new Response(null, { status: 204 });
        }
        return Response.json({ id: i.id, appId: i.appId, target: { slug: i.account }, scopes: i.scopes });
      }
      const mint = /^\/v1\/origin\/app\/installations\/([^/]+)\/access_tokens$/.exec(p);
      if (mint && req.method === "POST") {
        const c = app(bearer, true);
        if (!c) return refused(401, "invalid token");
        const i = mine(mint[1]!, c.iss);
        if (!i) return refused(401, "Installation is not authorized");
        const made = make(i, body.repositoryIds, body.scopes ?? [], c);
        return Response.json({ token: made.mint.token, expiresAt: made.expiresAt });
      }
      const t = token();
      if (!t) return refused(401, "token expired");
      if (p === "/v1/origin/installation/repos") {
        const all = reach(t);
        const from = Number(url.searchParams.get("pageToken") ?? 0);
        return Response.json({
          repositories: all.slice(from, from + 2).map((r) => ({
            id: r.id,
            fullName: `${r.owner}/${r.name}`,
            description: `the ${r.name}`,
            pushedAt: at(),
            ...(r.mirror ? { mirror: { upstream: `github.com/${r.owner}/${r.name}` } } : {}),
          })),
          ...(from + 2 < all.length ? { nextPageToken: String(from + 2) } : {}),
        });
      }
      const repo = /^\/v1\/origin\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(p);
      const r = repo && reach(t).find((x) => x.owner === repo[1] && x.name === repo[2]);
      if (repo && r) {
        // A token holds the scopes it names and no others, the metadata every installation has included.
        const needs = repo[3] === undefined ? "repository:metadata:read" : repo[3] === "/rulesets" ? "repository:rulesets:read" : undefined;
        if (needs !== undefined && !t.scopes.includes(needs)) return refused(403, "Your Origin token is not scoped for this operation");
        if (repo[3] === undefined) return Response.json({ fullName: `${r.owner}/${r.name}`, defaultBranch: "main", allowMergeCommit: true, allowSquashMerge: true });
        if (repo[3] === "/rulesets") return Response.json(fake.rules);
      }
      return refused(404, "not found");
    },
  });
  fake.base = `http://127.0.0.1:${server.port}`;
  fake.stop = () => server.stop(true);
  cleanups.push(fake.stop);
  return fake;
}

/** Everything the hub printed during a test. */
let printed: string[] = [];
const real = { warn: console.warn, info: console.info, log: console.log, error: console.error };
const worlds: World[] = [];
beforeEach(() => {
  printed = [];
  for (const k of ["warn", "info", "log", "error"] as const) console[k] = (...a: unknown[]) => void printed.push(a.map(String).join(" "));
});
afterEach(() => {
  Object.assign(console, real);
  for (const w of worlds.splice(0)) {
    nowhere(w);
    w.hub?.shutdown.abort();
  }
});

/** What outlives a restart of the hub: its home, the hosts, the machines and what their orders hold, the clock. */
type World = {
  home: string;
  clock: ManualClock;
  fakes: Record<AppHost, Fake>;
  /** Each machine's box key. */
  boxes: Map<string, Uint8Array>;
  online: Set<string>;
  /** What each machine's order holds now, by `machine/order`. */
  holds: Map<string, string>;
  drops: Record<string, unknown>[];
  told: string[];
  /** Every answer and refusal the tools gave. */
  shown: string[];
  hub: Hub | undefined;
  orders: number;
};
function world(machines: string[] = ["devbox"]): World {
  const home = tempHome();
  cleanups.push(home.done);
  const clock = new ManualClock(Date.parse("2026-12-23T10:00:00.000Z"));
  const w: World = {
    home: home.dir,
    clock,
    fakes: { gitcafe: standIn("gitcafe", clock), origin: standIn("origin", clock) },
    boxes: new Map(machines.map((m) => [m, crypto.getRandomValues(new Uint8Array(32))])),
    online: new Set(machines),
    holds: new Map(),
    drops: [],
    told: [],
    shown: [],
    hub: undefined,
    orders: 0,
  };
  worlds.push(w);
  return w;
}

type Lab = World & { hub: Hub; tools: Registry; apps: HostApps };

/** Starts the hub on the world's home: the first time on a fresh database, afterwards on what the last one left. */
function boot(w: World): Lab {
  const first = w.hub === undefined;
  if (w.hub) {
    w.hub.shutdown.abort();
    w.hub.db.close();
  }
  const hub = new Hub({ home: w.home, listen: { host: "127.0.0.1", port: 0 }, url: "https://fleetd.example.test" }, first ? openHubDb(w.home) : noSync(HubDb.open(w.home)), w.clock);
  w.hub = hub;
  cleanups.push(() => {
    try {
      hub.db.close();
    } catch {
      // Closed at a restart already.
    }
  });
  if (first) {
    for (const [machineId, box] of w.boxes) {
      const machine = { machineId, name: machineId, status: "online", boxPubKey: Buffer.from(publicKeyOf(box)).toString("base64") };
      hub.db.conn.query("INSERT INTO machines (machine_id, data) VALUES (?, ?)").run(machineId, JSON.stringify(machine));
    }
  }
  const up = (m: string) => w.online.has(m) && w.boxes.has(m);
  // Nodes that keep what they are handed, each `secret_deliver` opened with the machine's box key.
  hub.area("link", () => ({
    can: (m: string, cap: string) => up(m) && cap === CAP_GIT_HOSTS,
    lacks: () => false,
    linkId: (m: string) => (up(m) ? 1 : undefined),
    request: async (m: string, frame: { call?: Record<string, unknown> }) => {
      if (!up(m)) throw new Error(`${m} is offline`);
      if (frame.call?.op === "order_env_drop") {
        w.drops.push({ machine: m, ...frame.call });
        w.holds.delete(`${m}/${frame.call.orderId}`);
      }
      return { id: "1", output: {} };
    },
    commands: {
      linked: up,
      deliverSecret: async (m: string, frame: Record<string, unknown>) => {
        if (!up(m)) throw new Error(`${m} is offline`);
        const token = new TextDecoder().decode(openSealed(w.boxes.get(m)!, new Uint8Array(Buffer.from(String(frame.sealed), "base64")))!);
        w.holds.set(`${m}/${String(frame.sink).split(":")[2]}`, token);
        return { id: "1", fingerprint: `sha256:${w.holds.size}` };
      },
    },
  }));
  hub.area("lead_wakes", () => ({ trigger: (_r: unknown, t: { text?: string }) => void w.told.push(t.text ?? "") }));
  const apps = hostApps(hub);
  for (const host of BOTH) apps.setEndpoints(host, { web: w.fakes[host].base, api: w.fakes[host].base });
  apps.sleep = async () => {};
  start(hub);
  const tools = new Registry();
  registerAll(tools);
  return Object.assign(w, { hub, tools, apps });
}

const lab = (machines?: string[]) => boot(world(machines));

/** No key, JWT or token is in anything printed, answered, refused or told. */
function nowhere(w: World): void {
  const all = [...printed, ...w.shown, ...w.told].join("\n");
  for (const fake of Object.values(w.fakes)) for (const m of fake.mints) expect(all).not.toContain(m.token);
  expect(all).not.toMatch(/(gct|oit)_[A-Za-z0-9]{4}/);
  expect(all).not.toMatch(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./);
  expect(all).not.toContain("PRIVATE KEY");
  for (const k of [...Object.values(KEYS), ...Object.values(STRANGER)]) expect(all).not.toContain(k.pem.split("\n")[1]!);
}

let people = 0;
function person(hub: Hub, name: string, role: string): string {
  const id = `P${++people}`;
  hub.db.conn.query("INSERT INTO people (person_id, name, role, created_ms) VALUES (?, ?, ?, ?)").run(id, name, role, people);
  return id;
}
function device(hub: Hub, personId: string, role: Grant["role"]): Caller {
  return {
    keyId: `key_${personId}`,
    name: "desk",
    kind: "human",
    prefix: "fld_aaaaaa",
    grants: [{ role, machines: "*" }],
    createdAt: isoMs(0),
    person: { personId, name: hub.db.conn.query<{ name: string }, [string]>("SELECT name FROM people WHERE person_id = ?").get(personId)!.name },
  };
}
const admin = (hub: Hub) => device(hub, person(hub, "Owner", "owner"), "admin");
const member = (hub: Hub) => device(hub, person(hub, "Bob", "member"), "operate");
const agent: Caller = { keyId: "key_agent", name: "agent", prefix: "fld_bbbbbb", grants: [{ role: "admin", machines: "*" }], createdAt: isoMs(0) };

async function call(l: Lab, caller: Caller, tool: string, input: unknown = {}): Promise<Record<string, any>> {
  const out = await l.tools.call(l.hub, caller, tool, input);
  l.shown.push(JSON.stringify(out));
  if ("error" in out) throw new Error(JSON.stringify(out.error.kind === "tool" ? out.error.error.toJSON() : out.error));
  return out.output as Record<string, any>;
}

async function refusedWith(l: Lab, caller: Caller, tool: string, input: unknown = {}): Promise<{ code: string; message: string; fix?: string }> {
  const out = await l.tools.call(l.hub, caller, tool, input);
  l.shown.push(JSON.stringify(out));
  if (!("error" in out) || out.error.kind !== "tool") throw new Error(`expected a refusal, got ${JSON.stringify(out)}`);
  return out.error.error.toJSON();
}

/** The key as the app's sealed field sends it: sealed on the client to the box key the workspace gives out. */
async function sealed(l: Lab, pem: string): Promise<string> {
  const box = (await call(l, admin(l.hub), "hub_info")).boxPubKey as string;
  return Buffer.from(seal(new Uint8Array(Buffer.from(box, "base64")), new TextEncoder().encode(JSON.stringify({ key: pem })))).toString("base64");
}

async function keySet(l: Lab, host: AppHost, pem = KEYS[host].pem, appId: string = FACTS[host].appId): Promise<Record<string, any>> {
  const f = FACTS[host];
  return call(l, admin(l.hub), "host_app_key_set", { host, appId, ...(f.keyId === undefined ? {} : { keyId: f.keyId, slug: f.slug }), sealed: await sealed(l, pem) });
}

/** Both steps: the key, then the installation the host returned with. */
async function connect(l: Lab, host: AppHost, installationId: string = FACTS[host].installation): Promise<Record<string, any>> {
  await keySet(l, host);
  return (await call(l, admin(l.hub), "host_app_install", { host, installationId })).app;
}

const apps = async (l: Lab) => (await call(l, member(l.hub), "host_app_get")).apps as Record<string, any>[];

/** A bot on `machineId` with `repos` (the first its own checkout) and an open order. */
function order(l: Lab, machineId: string, projectId: string, repos: string[]) {
  const r = { machineId, projectId };
  for (const [i, key] of repos.entries()) {
    l.hub.db.conn
      .query("INSERT INTO repos (name, checkout_machine_id, checkout_project_id, repo_key, machine_id, project_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(`repo${i}`, machineId, i === 0 ? projectId : `${projectId}-${i}`, key, machineId, projectId);
  }
  l.hub.db.conn.query("INSERT INTO work_projects (machine_id, project_id, repo_key, base, updated_ms) VALUES (?, ?, ?, 'main', 0)").run(machineId, projectId, repos[0]!);
  const w = `W${++l.orders}`;
  const data = { workstreamId: w, projectRef: r, title: "t", state: "open" };
  l.hub.db.conn.query("INSERT INTO workstreams (machine_id, project_id, state, data) VALUES (?, ?, 'open', ?)").run(machineId, projectId, JSON.stringify(data));
  return { r, w };
}

const said = async (p: Promise<unknown>): Promise<string> => p.then(() => "", (e: unknown) => (e as Error).message);
const source = (l: Lab) => hostTokens(l.hub).source!;
const scopes = (host: AppHost) => LOGINS[host].scopes;
const train = (l: Lab) => trainArea(l.hub).train;

test("the guide says what to fill in on each host's page, and the commands that make the key", async () => {
  const l = lab();
  const cafe = await call(l, admin(l.hub), "host_app_guide", { host: "gitcafe", name: "fleetd at acme", organization: "acme", redirect: "https://fleetd.example.test/connect/gitcafe" });
  expect(cafe.page).toBe(`${l.fakes.gitcafe.base}/orgs/acme/settings/apps`);
  // GitCafe's "New app" is a form: its fields in the page's order, and no manifest to paste.
  expect(cafe.manifest).toBeUndefined();
  expect(cafe.values.map((v: { label: string }) => v.label)).toEqual([
    "App: Name",
    "App: Summary",
    "Links: Homepage",
    "Links: Support",
    "Links: Privacy policy",
    "Acts on its own: Bot name",
    "Acts on its own: Assignable",
    "Acts on its own: Mentionable",
    "Acts on its own: Details (exact permissions)",
    "Acts for people",
    "Setup and webhooks: Setup URL",
    "Register key: Key ID",
  ]);
  expect(cafe.values).toContainEqual({ label: "App: Name", value: "fleetd at acme" });
  expect(cafe.values).toContainEqual({ label: "Links: Homepage", value: "https://fleetd.example.test" });
  expect(cafe.values).toContainEqual({ label: "Acts on its own: Details (exact permissions)", value: ALL.gitcafe.join(", ") });
  expect(cafe.values).toContainEqual({ label: "Setup and webhooks: Setup URL", value: "https://fleetd.example.test/connect/gitcafe" });
  expect(cafe.values).toContainEqual({ label: "Register key: Key ID", value: "fleetd-1" });
  expect(cafe.scopes).toEqual(ALL.gitcafe);
  expect(cafe.keyCommands.join(" ")).toContain("prime256v1");
  expect((await call(l, admin(l.hub), "host_app_guide", { host: "gitcafe" })).page).toBe(`${l.fakes.gitcafe.base}/settings/apps`);
  expect(cafe.needs).toEqual(["appId", "keyId", "slug", "key"]);

  const origin = await call(l, admin(l.hub), "host_app_guide", { host: "origin", redirect: "http://127.0.0.1:4791/connect" });
  expect(origin.page).toBe(`${l.fakes.origin.base}/settings/apps`);
  expect(origin.manifest).toBeUndefined();
  expect(origin.values).toContainEqual({ label: "Name", value: "fleetd" });
  expect(origin.values).toContainEqual({ label: "Callback URL", value: "http://127.0.0.1:4791/connect" });
  expect(origin.values).toContainEqual({ label: "Scopes", value: origin.scopes.join(" ") });
  expect(origin.keyCommands.join(" ")).toContain("ED25519");
  // Never the scope that lets an app act as any member, on either host.
  for (const never of NEVER) expect(JSON.stringify([cafe, origin])).not.toContain(never);
  expect(JSON.stringify([cafe, origin])).not.toContain("user_tokens");
  // The guide asks the host nothing.
  expect([...l.fakes.gitcafe.calls, ...l.fakes.origin.calls]).toEqual([]);
});

for (const host of BOTH) {
  const f = FACTS[host];
  const name = f.name;

  test(`${name}: the key comes through the sealed field and is kept sealed, and the installation counts once that key has read it`, async () => {
    const l = lab();
    const fake = l.fakes[host];
    const kept = await keySet(l, host);
    expect(kept.app).toMatchObject({ host, name, appId: f.appId, state: "setup" });
    expect(kept.app.installationId).toBeUndefined();
    // Origin has a read only the app's own key can make, so the key is proven at once; GitCafe's is at the install.
    expect(kept.app.lastTest?.ok).toBe(host === "origin" ? true : undefined);
    expect(kept.app.installUrl).toStartWith(host === "gitcafe" ? `${fake.base}/apps/fleetd-acme/install` : `${fake.base}/apps/install?client_id=app_origin1`);
    // Nothing is made for agents or the train before the installation is read.
    expect(await source(l)({ host, repos: [shop(host)], scopes: scopes(host) })).toBeUndefined();
    expect(train(l).connectedTo(shop(host))).toBe(false);

    const app = (await call(l, admin(l.hub), "host_app_install", { host, installationId: f.installation })).app;
    expect(app).toMatchObject({ host, appId: f.appId, state: "connected", installationId: f.installation, account: "acme" });
    expect(app.lastTest).toMatchObject({ ok: true, said: `fleetd's app is installed on acme at ${name} (3 repos), and its tokens work.` });
    expect(app.missing).toBeUndefined();
    expect(fake.badJwts).toBe(0);
    expect(train(l).connectedTo(shop(host))).toBe(true);
    expect(appHosts(l.hub)[host]).toBeDefined();
    expect(await apps(l)).toEqual([app]);

    // The row: the key sealed to the workspace's box key, in no other column, and GitHub's tables untouched.
    const row = l.hub.db.conn.query<{ host: string; app_id: string; installation_id: string; account: string; data: string; sealed_key: Uint8Array }, []>("SELECT * FROM host_apps").all();
    expect(row.map((r) => [r.host, r.app_id, r.installation_id, r.account])).toEqual([[host, f.appId, f.installation, "acme"]]);
    const body = KEYS[host].pem.split("\n")[1]!;
    expect(Buffer.from(row[0]!.sealed_key).toString("latin1")).not.toContain(body);
    expect(row[0]!.data).not.toContain(body);
    expect(row[0]!.data).not.toContain("PRIVATE");
    expect(l.hub.db.conn.query<{ n: number }, []>("SELECT count(*) AS n FROM github_app").get()!.n).toBe(0);

    // The only token made so far lists the repos, and can only read.
    expect(fake.mints.map((m) => [m.repoIds, m.scopes])).toEqual([[undefined, host === "gitcafe" ? ["repo:metadata:read", "repo:contents:read"] : ["repository:metadata:read", "repository:mirror:read"]]]);
  });

  test(`${name}: a wrong key connects nothing`, async () => {
    const l = lab();
    const fake = l.fakes[host];
    // Not a key, not this host's kind of key, not sealed to this workspace.
    expect(await refusedWith(l, admin(l.hub), "host_app_key_set", { host, appId: f.appId, keyId: "fleetd-1", sealed: await sealed(l, "not a key") })).toMatchObject({ code: "invalid", message: expect.stringContaining("PEM private key") });
    const other = host === "gitcafe" ? "origin" : "gitcafe";
    expect((await refusedWith(l, admin(l.hub), "host_app_key_set", { host, appId: f.appId, keyId: "fleetd-1", sealed: await sealed(l, KEYS[other].pem) })).message).toContain(host === "gitcafe" ? "ECDSA P-256" : "Ed25519");
    const elsewhere = Buffer.from(seal(publicKeyOf(crypto.getRandomValues(new Uint8Array(32))), new TextEncoder().encode(JSON.stringify({ key: KEYS[host].pem })))).toString("base64");
    expect(await refusedWith(l, admin(l.hub), "host_app_key_set", { host, appId: f.appId, keyId: "fleetd-1", sealed: elsewhere })).toMatchObject({ code: "invalid", message: "The key wasn't sealed to this workspace." });
    expect(await apps(l)).toEqual([]);
    expect(fake.calls).toEqual([]);

    // A key of the right kind whose public half the host doesn't have.
    if (host === "origin") {
      const refused = await refusedWith(l, admin(l.hub), "host_app_key_set", { host, appId: f.appId, sealed: await sealed(l, STRANGER.origin.pem) });
      expect(refused).toMatchObject({ code: "failed", message: expect.stringContaining("Origin refused the app's key (HTTP 401: invalid token)") });
      expect(await apps(l)).toEqual([]);
      // The right key under another app's id is refused as well.
      expect((await refusedWith(l, admin(l.hub), "host_app_key_set", { host, appId: "app_other", sealed: await sealed(l, KEYS.origin.pem) })).message).toContain("refused the app's key");
      expect(await apps(l)).toEqual([]);
    } else {
      await keySet(l, host, STRANGER.gitcafe.pem);
      const refused = await refusedWith(l, admin(l.hub), "host_app_install", { host, installationId: f.installation });
      expect(refused.code).toBe("failed");
      expect(refused.message).toContain("GitCafe refused the app's key (HTTP 403: The authenticated principal cannot perform this operation.): check that the app is installed there");
      expect(refused.message).toContain("the Key ID");
      expect(await apps(l)).toMatchObject([{ state: "setup" }]);
      expect((await apps(l))[0]!.installationId).toBeUndefined();
    }
    expect(fake.badJwts).toBeGreaterThan(0);
    expect(fake.mints).toEqual([]);
    expect(await source(l)({ host, repos: [shop(host)], scopes: scopes(host) })).toBeUndefined();
    expect(train(l).connectedTo(shop(host))).toBe(false);

    // The right key, pasted over it, connects.
    expect((await connect(l, host)).state).toBe("connected");
  });

  test(`${name}: an installation id the app's own key can't read is nobody's`, async () => {
    const l = lab();
    const fake = l.fakes[host];
    await keySet(l, host);
    const foreign = `${name} shows installation inst_other to no key of this app, so it isn't this app's: install the app from its own page and use the id ${name} returns with.`;
    // Another app's installation: the host shows it to that app's key alone.
    // GitCafe answers for it as for a key it doesn't know, so the line names both.
    const unshown = host === "gitcafe" ? "GitCafe refused the app's key (HTTP 403: The authenticated principal cannot perform this operation.): check that the app is installed there" : foreign;
    expect(await refusedWith(l, admin(l.hub), "host_app_install", { host, installationId: "inst_other" })).toEqual({ code: "failed", message: expect.stringContaining(unshown) });
    // One made up.
    expect((await refusedWith(l, admin(l.hub), "host_app_install", { host, installationId: "inst_made_up" })).message).toContain(host === "gitcafe" ? unshown : "to no key of this app");
    // Even a host that answered for it: what it says is another app's.
    fake.lies = true;
    expect(await refusedWith(l, admin(l.hub), "host_app_install", { host, installationId: "inst_other" })).toEqual({ code: "failed", message: foreign });
    fake.lies = false;
    expect(await apps(l)).toMatchObject([{ state: "setup" }]);
    expect((await apps(l))[0]!.account).toBeUndefined();
    expect(fake.mints).toEqual([]);
    expect(await source(l)({ host, repos: [`${f.key}/rival/secret`], scopes: scopes(host) })).toBeUndefined();
    expect(train(l).connectedTo(shop(host))).toBe(false);
  });

  if (host === "origin") test("Origin: an app uninstalled there is said so, not that its key is wrong", async () => {
    const l = lab();
    await connect(l, host);
    order(l, "devbox", "p1", [shop(host)]);
    expect(await source(l)({ host, repos: [shop(host)], scopes: scopes(host) })).toBeDefined();
    l.fakes.origin.installations.delete(f.installation);
    l.clock.advance(15 * MIN);
    expect(await said(l.apps.tokenFor({ host, repos: [shop(host)], scopes: scopes(host) }))).toBe("fleetd's app is no longer installed on acme at Origin");
  });

  test(`${name}: an empty list of repos or of scopes is refused before any call`, async () => {
    const l = lab();
    const fake = l.fakes[host];
    await connect(l, host);
    const before = fake.calls.length;
    const repos = `a ${name} token must name its repos: one with none named would reach every repo of the account`;
    const none = `a ${name} token must name its scopes: one with none named would hold every permission of the account`;
    expect(await said(l.apps.tokenFor({ host, repos: [], scopes: scopes(host) }))).toBe(repos);
    expect(await said(l.apps.tokenFor({ host, repos: [shop(host)], scopes: [] }))).toBe(none);
    expect(await said(l.apps.tokenFor({ host, repos: [" "], scopes: scopes(host) }))).toBe(repos);
    expect(await said(l.apps.tokenFor({ host, repos: [shop(host)], scopes: [""] }))).toBe(none);
    // As the orders' tokens ask.
    expect(await said(source(l)({ host, repos: [], scopes: scopes(host) }))).toBe(repos);
    expect(await said(source(l)({ host, repos: [shop(host)], scopes: [] }))).toBe(none);
    // And the scope that acts as any member of the account, whoever asks.
    expect(await said(l.apps.tokenFor({ host, repos: [shop(host)], scopes: [...scopes(host), "namespace:user_tokens:write"] }))).toBe(`fleetd never asks ${name} for namespace:user_tokens:write`);
    expect(fake.calls.length).toBe(before);
  });

  test(`${name}: a token names its repos and its scopes, and reaches no more`, async () => {
    const l = lab();
    const fake = l.fakes[host];
    await connect(l, host);
    const { r, w } = order(l, "devbox", "p1", [shop(host)]);
    expect(await deliverAtLaunch(l.hub, r, w, undefined, r)).toBeUndefined();
    const handed = fake.mints.at(-1)!;
    expect(l.holds.get("devbox/W1")).toBe(handed.token);
    expect(handed.repoIds).toEqual(["r_shop"]);
    expect(handed.scopes).toEqual([host === "gitcafe" ? "repo:contents:write" : "repository:contents:write"]);
    if (host === "gitcafe") {
      // GitCafe answers with the repos' names: one that wasn't asked for, or more than were, and the token is never used.
      for (const reaches of [["api"], ["shop", "api"]]) {
        fake.reaches = reaches;
        expect(await said(l.apps.tokenFor({ host, repos: [shop(host)], scopes: scopes(host) }))).toBe("GitCafe gave a token that reaches repos it wasn't asked for");
      }
      delete fake.reaches;
    }
    // Two repos, by the host's own ids.
    const two = (await l.apps.tokenFor({ host, repos: [shop(host), api(host).toUpperCase().replace(f.key.toUpperCase(), f.key)], scopes: scopes(host) }))!;
    expect(two.expiresMs).toBe(l.clock.now() + 15 * MIN);
    expect(fake.mints.at(-1)!.repoIds).toEqual(["r_api", "r_shop"]);
    // No mint but the read of the repo list is without repos, none is without scopes, and none ever asks to act as a member.
    expect(fake.mints.filter((m) => m.repoIds === undefined).map((m) => m.scopes.some((s) => s.endsWith(":write")))).toEqual([false]);
    for (const m of fake.mints) {
      expect(m.scopes.length).toBeGreaterThan(0);
      expect(m.repoIds === undefined || m.repoIds.length > 0).toBe(true);
      expect(m.scopes).not.toContain("namespace:user_tokens:write");
      // Origin's token never outlives the JWT that asked for it, so that one is signed for the whole 15 minutes.
      expect(m.jwtLifeS).toBe(host === "origin" ? 900 : 300);
    }
    expect(fake.readJwtLives.every((s) => s === 300)).toBe(true);
    // Another account's repo is nobody's here, and one the installation doesn't reach is said so.
    const calls = fake.calls.length;
    expect(await source(l)({ host, repos: [`${f.key}/rival/secret`], scopes: scopes(host) })).toBeUndefined();
    expect(fake.calls.length).toBe(calls);
    expect(await said(l.apps.tokenFor({ host, repos: [`${f.key}/acme/absent`], scopes: scopes(host) }))).toBe(`fleetd's app on ${name} doesn't reach ${f.key}/acme/absent: add the repo to its installation on ${name}`);
  });

  test(`${name}: what landed on the base and what a watcher sees are read as the workspace's app`, async () => {
    const l = lab();
    await connect(l, host);
    const client = appHosts(l.hub)[host]!;
    expect(watchers(l.hub).port.host(shop(host))).toBe(client);
    client.mergedPulls = client.mergedPullsOf = async () => [];
    const ports = hubLandingPorts(l.hub);
    expect([await ports.mergedPulls(shop(host)), await ports.mergedPullsOf(shop(host), "a".repeat(40))]).toEqual([[], []]);
  });

  test(`${name}: a bot whose first repo is there watches that repo's main CI, not a GitHub repo it also holds`, async () => {
    const l = lab();
    await connect(l, host);
    const { r } = order(l, "devbox", "p1", [shop(host), "github.com/acme/site"]);
    const watcher = watchers(l.hub);
    expect(watcher.repoOf(r)?.repo).toBe(shop(host));
    expect(await watcher.watchable(r)).toContain("main_ci");
    const read: string[] = [];
    appHosts(l.hub)[host]!.baseState = async (repo) => (read.push(repo), { branch: "main", head: { sha: "a".repeat(40) }, checks: [], statuses: [] });
    expect(await watcher.evidence({ projectRef: r, watch: { kind: "main_ci", every: "hour" } } as Automation)).toMatchObject({ text: expect.stringContaining(shop(host)) });
    expect(read).toEqual([shop(host)]);
  });

  test(`${name}: the hub's own calls share one token, and get a new one when the host says it has ended`, async () => {
    const l = lab();
    const fake = l.fakes[host];
    await connect(l, host);
    order(l, "devbox", "p1", [shop(host), api(host)]);
    const client = appHosts(l.hub)[host]!;
    expect(await client.defaultBranch(shop(host))).toBe("main");
    expect(await client.defaultBranch(api(host))).toBe("main");
    expect(await client.defaultBranch(shop(host))).toBe("main");
    // One for the repo list, one for every call about the bots' repos.
    expect(fake.mints.map((m) => m.repoIds)).toEqual([undefined, ["r_api", "r_shop"]]);
    const own = fake.mints[1]!;
    expect(own.scopes).not.toContain("namespace:user_tokens:write");
    expect(own.scopes).toContain(host === "gitcafe" ? "pr:merge:write" : "repository:pull_requests:write");

    // The host ends it early: the call is made once more with a new one.
    fake.live.delete(own.token);
    expect(await client.defaultBranch(shop(host))).toBe("main");
    expect(fake.mints.length).toBe(3);
    expect(fake.mints[2]!.repoIds).toEqual(["r_api", "r_shop"]);
    // Near its end by the clock, it is not used at all: the call goes out once, with a new one.
    l.clock.advance(14 * MIN);
    const calls = fake.calls.length;
    expect(await client.defaultBranch(api(host))).toBe("main");
    expect(fake.mints.filter((m) => m.repoIds !== undefined).length).toBe(3);
    expect(fake.calls.slice(calls).filter((c) => c.startsWith("GET") && c.includes("acme/api")).length).toBe(1);
    expect(fake.mints.at(-1)!.repoIds).toEqual(["r_api", "r_shop"]);
    // A host that takes no token at all is said so, with no token in the words.
    fake.down = 401;
    const why = await said(client.defaultBranch(shop(host)));
    expect(why).not.toBe("");
    fake.down = undefined;
  });

  test(`${name}: the repos to add, and a mirror of a GitHub repo refused with the design's sentence`, async () => {
    const l = lab();
    await connect(l, host);
    const out = await call(l, member(l.hub), "host_app_repos", { host });
    expect(out.repos.map((r: { repo: string }) => r.repo)).toEqual([api(host), shop(host)]);
    expect(out.repos[0]).toMatchObject({ repo: api(host), private: true, description: "the api" });
    expect(out.repos[0].url).toContain("acme/api");
    expect(out.refused).toEqual([{ repo: site(host), why: "This repo lives on GitHub. Add it from there." }]);
    expect(ON_GITHUB).toBe("This repo lives on GitHub. Add it from there.");
    expect(out.problem).toBeUndefined();

    expect((await call(l, member(l.hub), "host_app_repo_check", { repo: shop(host) })).repo).toMatchObject({ repo: shop(host) });
    expect(await refusedWith(l, member(l.hub), "host_app_repo_check", { repo: site(host) })).toEqual({ code: "invalid", message: "This repo lives on GitHub. Add it from there." });
    expect(await refusedWith(l, member(l.hub), "host_app_repo_check", { repo: `${f.key}/rival/secret` })).toMatchObject({ code: "invalid", message: expect.stringContaining("another account's") });
    expect((await refusedWith(l, member(l.hub), "host_app_repo_check", { repo: `${f.key}/acme/absent` })).message).toContain("doesn't reach");

    // Not connected: said, not thrown.
    const bare = lab();
    expect(await call(bare, member(bare.hub), "host_app_repos", { host })).toEqual({ repos: [], refused: [], problem: `This workspace isn't connected to ${name}.` });
    expect(await refusedWith(bare, member(bare.hub), "host_app_repo_check", { repo: shop(host) })).toMatchObject({ code: "not_found" });
  });

  test(`${name}: connecting again keeps the installation, and another one ends the tokens of the first`, async () => {
    const l = lab();
    const fake = l.fakes[host];
    await connect(l, host);
    const first = (await l.apps.tokenFor({ host, repos: [shop(host)], scopes: scopes(host) }))!;
    // A second key while connected is refused: its tokens would be nobody's.
    expect((await refusedWith(l, admin(l.hub), "host_app_key_set", { host, appId: f.appId, keyId: "fleetd-1", sealed: await sealed(l, KEYS[host].pem) })).message).toContain("disconnect it before another key is saved");
    // The same installation again changes nothing.
    const again = (await call(l, admin(l.hub), "host_app_install", { host, installationId: f.installation })).app;
    expect(again).toMatchObject({ state: "connected", installationId: f.installation, account: "acme" });
    expect(fake.revoked).toEqual([]);
    expect(fake.live.has(first.token)).toBe(true);

    // The app installed on another account: the id it returns with replaces the first, whose tokens end.
    fake.installations.set("inst_second", { id: "inst_second", appId: f.appId, account: "acme2", scopes: ALL[host].filter((s) => !s.includes("checks")) });
    const moved = (await call(l, admin(l.hub), "host_app_install", { host, installationId: "inst_second" })).app;
    expect(moved).toMatchObject({ state: "connected", installationId: "inst_second", account: "acme2" });
    expect(moved.missing).toEqual([host === "gitcafe" ? "repo:checks:write" : "repository:checks:write"]);
    expect(moved.lastTest.said).toContain("It was not given");
    if (host === "gitcafe") expect(fake.revoked).toContain(first.token);
    expect(await source(l)({ host, repos: [shop(host)], scopes: scopes(host) })).toBeUndefined();
    const next = await source(l)({ host, repos: [`${f.key}/acme2/next`], scopes: scopes(host) });
    expect(fake.mints.at(-1)).toMatchObject({ token: next!.token, installation: "inst_second", repoIds: ["r_next"] });
  });

  test(`${name}: disconnecting with a machine offline cuts every token, and the offline one's is taken out when it returns`, async () => {
    const l = lab(["devbox", "laptop"]);
    const fake = l.fakes[host];
    await connect(l, host);
    const a = order(l, "devbox", "p1", [shop(host)]);
    const b = order(l, "laptop", "p2", [api(host)]);
    await deliverAtLaunch(l.hub, a.r, a.w, undefined, a.r);
    await deliverAtLaunch(l.hub, b.r, b.w, undefined, b.r);
    expect([...l.holds.keys()].sort()).toEqual(["devbox/W1", "laptop/W2"]);
    await appHosts(l.hub)[host]!.defaultBranch(shop(host));
    const made = fake.mints.length;
    l.online.delete("laptop");

    const out = await call(l, admin(l.hub), "host_app_disconnect", { host });
    expect(out.machinesHolding).toEqual(["laptop"]);
    // The online machine's order lost its token at once; nothing is made any more, and the host's trains wait.
    expect([...l.holds.keys()]).toEqual(["laptop/W2"]);
    expect(await source(l)({ host, repos: [shop(host)], scopes: scopes(host) })).toBeUndefined();
    expect(train(l).connectedTo(shop(host))).toBe(false);
    expect(appHosts(l.hub)[host]).toBeUndefined();
    expect(await said(l.apps.ownToken(host, shop(host)).then((t) => (t ? Promise.reject(new Error("a token")) : undefined)))).toBe("");
    expect(fake.mints.length).toBe(made);

    if (host === "origin") {
      // Origin deletes the installation for the app, which ends every token it made: the laptop's too.
      expect(fake.deleted).toEqual([f.installation]);
      expect(out).toMatchObject({ done: true, said: expect.stringContaining("fleetd's app is gone from Origin. laptop is offline and still holds a token") });
      expect(out.app).toBeUndefined();
    } else {
      // GitCafe has no call that uninstalls: every token in hand is revoked, and the row stays until the admin has.
      expect(fake.live.size).toBe(0);
      expect(fake.revoked).toContain(l.holds.get("laptop/W2")!);
      expect(out).toMatchObject({ done: false, uninstallUrl: `${fake.base}/orgs/acme/settings/apps` });
      expect(out.said).toBe("Uninstall fleetd on GitCafe to finish. laptop is offline and still holds a token, which ends by itself within 15 minutes and is taken out when it returns.");
      expect(out.app).toMatchObject({ state: "disconnecting", disconnect: { stillInstalled: true, machinesHolding: ["laptop"] } });
      expect(out.app.installUrl).toBeUndefined();
      expect(await apps(l)).toMatchObject([{ state: "disconnecting" }]);
      // Nothing is connected over a disconnect still going on.
      expect((await refusedWith(l, admin(l.hub), "host_app_install", { host, installationId: f.installation })).message).toContain("still disconnecting");
      expect((await refusedWith(l, admin(l.hub), "host_app_key_set", { host, appId: f.appId, keyId: "fleetd-1", sealed: await sealed(l, KEYS[host].pem) })).message).toContain("still disconnecting");
      // Asked again, the host's own read still shows it.
      expect((await call(l, admin(l.hub), "host_app_disconnect", { host })).done).toBe(false);
      // The admin uninstalls it there, and checks again: every token was revoked, so nothing is waited for.
      fake.installations.get(f.installation)!.uninstalled = true;
      expect((await call(l, admin(l.hub), "host_app_disconnect", { host })).done).toBe(true);
    }
    expect(await apps(l)).toEqual([]);
    expect(l.hub.db.conn.query<{ n: number }, []>("SELECT count(*) AS n FROM host_apps").get()!.n).toBe(0);

    // The laptop returns: its order's token is taken out.
    expect(kept(l.hub).map((k) => [k.checkout.machineId, k.blocked])).toEqual([["laptop", true]]);
    l.online.add("laptop");
    await renew(l.hub, "laptop");
    expect(l.holds.size).toBe(0);
    expect(l.drops.map((d) => d.machine)).toEqual(["devbox", "laptop"]);
    expect(kept(l.hub)).toEqual([]);

    // Connecting again starts from the key.
    if (host === "gitcafe") fake.installations.get(f.installation)!.uninstalled = false;
    else fake.installations.set(f.installation, { id: f.installation, appId: f.appId, account: "acme", scopes: [...ALL[host]] });
    expect((await refusedWith(l, admin(l.hub), "host_app_install", { host, installationId: f.installation })).code).toBe("not_found");
    expect((await connect(l, host)).state).toBe("connected");
    expect(train(l).connectedTo(shop(host))).toBe(true);
    expect(await source(l)({ host, repos: [shop(host)], scopes: scopes(host) })).toBeDefined();
  });

  test(`${name}: a restart in the middle of connecting goes on from the key kept`, async () => {
    const w = world();
    const one = boot(w);
    await keySet(one, host);
    const two = boot(w);
    expect(await apps(two)).toMatchObject([{ host, appId: f.appId, state: "setup" }]);
    expect(train(two).connectedTo(shop(host))).toBe(false);
    const app = (await call(two, admin(two.hub), "host_app_install", { host, installationId: f.installation })).app;
    expect(app).toMatchObject({ state: "connected", account: "acme", lastTest: { ok: true } });
    // And once connected, a restart needs nobody: the key is opened from its row again.
    const three = boot(w);
    expect(train(three).connectedTo(shop(host))).toBe(true);
    expect(appHosts(three.hub)[host]).toBeDefined();
    const token = await source(three)({ host, repos: [shop(host)], scopes: scopes(host) });
    expect(w.fakes[host].live.has(token!.token)).toBe(true);
    expect((await call(three, admin(three.hub), "host_app_test", { host })).app.lastTest.ok).toBe(true);
    expect(w.fakes[host].badJwts).toBe(0);
  });

  test(`${name}: a restart in the middle of disconnecting goes on until the host no longer shows the installation`, async () => {
    const w = world(["devbox", "laptop"]);
    const one = boot(w);
    const fake = w.fakes[host];
    await connect(one, host);
    const a = order(one, "devbox", "p1", [shop(host)]);
    await deliverAtLaunch(one.hub, a.r, a.w, undefined, a.r);
    // The host stops answering as the disconnect begins.
    fake.down = 503;
    const out = await call(one, admin(one.hub), "host_app_disconnect", { host });
    expect(out).toMatchObject({ done: false, app: { state: "disconnecting", disconnect: { stillInstalled: true } } });
    expect(out.said).toContain("HTTP 503: down for maintenance");
    // What needs no host is done already.
    expect(one.holds.size).toBe(0);
    expect(train(one).connectedTo(shop(host))).toBe(false);

    // The hub restarts while the host is still down: nothing is connected, and it is still disconnecting.
    const two = boot(w);
    await two.apps.continueDisconnects();
    expect(await apps(two)).toMatchObject([{ state: "disconnecting", disconnect: { stillInstalled: true } }]);
    expect(train(two).connectedTo(shop(host))).toBe(false);
    expect(appHosts(two.hub)[host]).toBeUndefined();
    expect(await source(two)({ host, repos: [shop(host)], scopes: scopes(host) })).toBeUndefined();
    expect(fake.deleted).toEqual([]);

    // The host is back, and the hub restarts once more: it goes on by itself at its start.
    fake.down = undefined;
    const three = boot(w);
    await three.apps.continueDisconnects();
    if (host === "origin") {
      expect(fake.deleted).toEqual([f.installation]);
    } else {
      // GitCafe still shows it until the admin uninstalls it there.
      const test = (await call(three, admin(three.hub), "host_app_test", { host })).app;
      expect(test).toMatchObject({ state: "disconnecting", disconnect: { stillInstalled: true, said: "Uninstall fleetd on GitCafe to finish." } });
      fake.installations.get(f.installation)!.uninstalled = true;
      three.clock.advance(16 * MIN);
      expect((await call(three, admin(three.hub), "host_app_disconnect", { host })).done).toBe(true);
    }
    expect(await apps(three)).toEqual([]);
    expect(three.hub.db.conn.query<{ n: number }, []>("SELECT count(*) AS n FROM host_apps").get()!.n).toBe(0);
    expect(fake.mints.every((m) => !fake.live.has(m.token) || fake.installations.get(m.installation)?.uninstalled !== false)).toBe(true);
  });

  test(`${name}: only an owner's or admin's device sets the app up; everyone who reads the workspace sees it`, async () => {
    const l = lab();
    await connect(l, host);
    const inputs: Record<string, unknown> = {
      host_app_guide: { host },
      host_app_key_set: { host, appId: f.appId, keyId: "fleetd-1", sealed: await sealed(l, KEYS[host].pem) },
      host_app_install: { host, installationId: f.installation },
      host_app_test: { host },
      host_app_disconnect: { host },
    };
    // A member's device paired as an admin's, and an agent's key with every role: neither is an owner or admin.
    const paired = device(l.hub, person(l.hub, "Mia", "member"), "admin");
    for (const [tool, input] of Object.entries(inputs)) {
      expect((await refusedWith(l, member(l.hub), tool, input)).code).toBe("forbidden");
      for (const caller of [paired, agent]) {
        expect(await refusedWith(l, caller, tool, input)).toEqual({
          code: "forbidden",
          message: `Only the workspace's owners and admins set up the workspace's ${name} app.`,
          fix: expect.stringContaining(`Ask an owner or admin to connect ${name}`),
        });
      }
    }
    expect(await apps(l)).toMatchObject([{ state: "connected" }]);
    expect((await call(l, agent, "host_app_get")).apps).toHaveLength(1);
    expect((await call(l, member(l.hub), "host_app_repos", { host })).repos).toHaveLength(2);
  });
}

test("GitCafe: the workspace stops short of the host's 120 tokens an hour, and says when the next can be made", async () => {
  const l = lab();
  const fake = l.fakes.gitcafe;
  await connect(l, "gitcafe");
  const ask = { host: "gitcafe" as const, repos: [shop("gitcafe")], scopes: scopes("gitcafe") };
  // The orders' tokens of one reach are one token (host_tokens `Shared`); here each ask is a mint of its own.
  for (let i = fake.mints.length; i < 100; i++) await l.apps.tokenFor(ask);
  expect(fake.mints.length).toBe(100);
  const calls = fake.calls.length;
  expect(await said(l.apps.tokenFor(ask))).toBe(`GitCafe makes 100 tokens an hour for one installation and the workspace has had them: the next can be made at ${isoMs(l.clock.now() + 60 * MIN)}`);
  expect(fake.calls.length).toBe(calls);
  l.clock.advance(60 * MIN);
  expect(await l.apps.tokenFor(ask)).toBeDefined();
});

test("the rules that stand in a merge's way are named: Origin's three settings, and a missing fleetd/train", async () => {
  const l = lab();
  await connect(l, "origin");
  await connect(l, "gitcafe");
  const repo = shop("origin");
  const set = (name: string, rules: unknown[], refs = ["~DEFAULT_BRANCH"]) => ({ kind: "merge_branch", name, enforcement: "active", includedRefNames: refs, rules });
  // Nothing on the branch: only the missing check is said.
  let out = await call(l, member(l.hub), "host_app_rules", { repo });
  expect(out).toMatchObject({ repo, branch: "main", blocking: [], trainRule: "missing" });
  expect(out.said).toContain("Nothing on main requires the check fleetd/train from fleetd's app");

  l.fakes.origin.rules = {
    rulesets: [
      set("release", [{ ruleType: "pull_request", parameters: { dismissStaleReviewsOnPush: true, requireLastPushApproval: true, requiredApprovingReviewCount: 1 } }]),
      set("threads", [{ ruleType: "pull_request", parameters: { required_review_thread_resolution: true } }], ["~ALL"]),
      set("elsewhere", [{ ruleType: "pull_request", parameters: { requireLastPushApproval: true } }], ["refs/heads/release/*"]),
    ],
  };
  out = await call(l, member(l.hub), "host_app_rules", { repo });
  expect(out.blocking.map((b: { rule: string; ruleset: string }) => [b.rule, b.ruleset])).toEqual([
    ["dismissStaleReviewsOnPush", "release"],
    ["requireLastPushApproval", "release"],
    ["requiredReviewThreadResolution", "threads"],
  ]);
  expect(out.blocking[0].said).toBe("Origin's dismissStaleReviewsOnPush in the ruleset release holds every pull request into main: turn it off on Origin.");
  expect(out.trainRule).toBe("missing");

  // Required from another app is still missing; from fleetd's own, required.
  const need = (actorId: string) => ({ ruleType: "require_status_checks", parameters: { requiredChecks: [{ actorKind: "app", actorId, groupKey: "fleetd", runKey: "train" }] } });
  l.fakes.origin.rules = { rulesets: [set("checks", [need("app_other")])] };
  expect((await call(l, member(l.hub), "host_app_rules", { repo, branch: "main" })).trainRule).toBe("missing");
  l.fakes.origin.rules = { rulesets: [set("checks", [need(FACTS.origin.appId)])] };
  out = await call(l, member(l.hub), "host_app_rules", { repo, branch: "main" });
  expect(out).toMatchObject({ blocking: [], trainRule: "required" });
  expect(out.said).toBeUndefined();

  // GitCafe has no such settings; its missing check is said the same way.
  const cafe = shop("gitcafe");
  out = await call(l, member(l.hub), "host_app_rules", { repo: cafe });
  expect(out).toMatchObject({ repo: cafe, branch: "main", blocking: [], trainRule: "missing" });
  const rule = { rulesetId: "rule", rulesetName: "protect", scope: "repo", enforcement: "active", bypassed: false };
  const required = (appId?: string) => ({
    branch: "main",
    context: "pull_request",
    config: 1,
    bypassed: false,
    rules: [{ ...rule, ruleType: "require_status_checks", parameters: { checks: [{ context: "fleetd/train", ...(appId === undefined ? {} : { appId }) }], strict: false } }],
  });
  l.fakes.gitcafe.rules = required("app_other");
  expect((await call(l, member(l.hub), "host_app_rules", { repo: cafe })).trainRule).toBe("missing");
  l.fakes.gitcafe.rules = required(FACTS.gitcafe.appId);
  expect((await call(l, member(l.hub), "host_app_rules", { repo: cafe })).trainRule).toBe("required");

  // A GitHub repo is none of this, and a host not connected is said so.
  const bare = lab();
  expect((await refusedWith(bare, member(bare.hub), "host_app_rules", { repo })).code).toBe("not_found");
});

test("a disconnect whose key the host no longer takes forgets the app once every token has ended, and never says it is gone", async () => {
  const l = lab();
  const fake = l.fakes.origin;
  await connect(l, "origin");
  // The admin deleted the app's key on Origin first: the app can read nothing there any more.
  fake.jtis.clear();
  const stranger = STRANGER.origin.publicKey;
  const real = KEYS.origin.publicKey;
  KEYS.origin.publicKey = stranger;
  try {
    const out = await call(l, admin(l.hub), "host_app_disconnect", { host: "origin" });
    expect(out.done).toBe(false);
    expect(out.said).toContain("Uninstall fleetd on Origin to finish.");
    // Origin's own reason.
    expect(out.said).toContain("Origin refused the app's key (HTTP 401: invalid token)");
    l.clock.advance(15 * MIN);
    const end = await call(l, admin(l.hub), "host_app_disconnect", { host: "origin" });
    // Nothing more can be tried with that key, so the workspace lets go; the app is still installed, and it says so.
    expect(fake.installations.get(FACTS.origin.installation)).toMatchObject({ id: FACTS.origin.installation });
    expect(fake.installations.get(FACTS.origin.installation)?.uninstalled).toBeFalsy();
    expect(end).toEqual({
      done: true,
      machinesHolding: [],
      said: "This workspace has forgotten its Origin app and its key, which Origin no longer takes. fleetd couldn't read whether the app is still installed there: uninstall it on Origin if it is.",
      uninstallUrl: `${fake.base}/settings/apps`,
    });
    expect(end.said).not.toContain("gone");
    expect(await apps(l)).toEqual([]);
  } finally {
    KEYS.origin.publicKey = real;
  }
});

test("only an admin's own disconnect ends on a key the host no longer takes: the minute's check and a Test keep the app, its line and its link", async () => {
  const l = lab();
  const fake = l.fakes.origin;
  await connect(l, "origin");
  fake.jtis.clear();
  const real = KEYS.origin.publicKey;
  KEYS.origin.publicKey = STRANGER.origin.publicKey;
  const unread =
    "This workspace has forgotten its Origin app and its key, which Origin no longer takes. fleetd couldn't read whether the app is still installed there: uninstall it on Origin if it is.";
  const uninstallUrl = `${fake.base}/settings/apps`;
  try {
    expect((await call(l, admin(l.hub), "host_app_disconnect", { host: "origin" })).done).toBe(false);
    l.clock.advance(15 * MIN);
    // The minute's check comes first, as it usually does: no one would read its answer, so it forgets nothing.
    await l.apps.continueDisconnects();
    await l.apps.continueDisconnects();
    const kept = (await apps(l))[0];
    expect(kept?.state).toBe("disconnecting");
    expect(kept?.disconnect?.stillInstalled).toBe(true);
    expect(kept?.disconnect?.said).toBe("Uninstall fleetd on Origin to finish.");
    expect(kept?.uninstallUrl).toBe(uninstallUrl);
    // A Test neither ends it nor says the app is gone: the host never said so.
    const tested = await call(l, admin(l.hub), "host_app_test", { host: "origin" });
    expect(tested.app.state).toBe("disconnecting");
    expect(tested.app.uninstallUrl).toBe(uninstallUrl);
    expect(JSON.stringify(tested)).not.toContain("gone");
    expect((await apps(l))[0]?.state).toBe("disconnecting");
    // The admin's own disconnect ends it, even one that arrives while the minute's check is at its step, and reads
    // the line and the link; a Test that arrives with it says the same, never "gone".
    const check = l.apps.continueDisconnects();
    const asked = call(l, admin(l.hub), "host_app_disconnect", { host: "origin" });
    await check;
    expect((await apps(l))[0]?.state).toBe("disconnecting");
    const test = refusedWith(l, admin(l.hub), "host_app_test", { host: "origin" });
    expect(await asked).toEqual({ done: true, machinesHolding: [], said: unread, uninstallUrl });
    expect(await test).toMatchObject({ code: "not_found", message: unread });
    expect(fake.installations.get(FACTS.origin.installation)?.uninstalled).toBeFalsy();
    expect(await apps(l)).toEqual([]);
  } finally {
    KEYS.origin.publicKey = real;
  }
});

const SHUT_LEFT =
  "GitCafe takes no more calls from fleetd's app: it was uninstalled there, or its key was revoked. If GitCafe still lists it, uninstall it there. Then check again to finish.";
const SHUT_DONE =
  "This workspace has forgotten its GitCafe app and its key, and GitCafe takes no more calls from it: it was uninstalled there, or its key was revoked. If GitCafe still lists it, uninstall it there.";

for (const how of ["uninstalled", "revoked"] as const) {
  test(`GitCafe's one refusal, its app ${how}: the minute's check puts what to do on the card, and the admin's own check ends it with the link`, async () => {
    const l = lab();
    const fake = l.fakes.gitcafe;
    await connect(l, "gitcafe");
    const uninstallUrl = `${fake.base}/orgs/acme/settings/apps`;
    const real = KEYS.gitcafe.publicKey;
    try {
      expect((await call(l, admin(l.hub), "host_app_disconnect", { host: "gitcafe" })).said).toBe("Uninstall fleetd on GitCafe to finish.");
      // A 403 that isn't GitCafe's own refusal can pass, and says nothing of the app.
      fake.down = 403;
      await l.apps.continueDisconnects();
      expect((await apps(l))[0]?.disconnect?.said).toBe("Uninstall fleetd on GitCafe to finish.");
      fake.down = undefined;
      if (how === "uninstalled") fake.installations.get(FACTS.gitcafe.installation)!.uninstalled = true;
      else KEYS.gitcafe.publicKey = STRANGER.gitcafe.publicKey;
      await l.apps.continueDisconnects();
      expect(await apps(l)).toMatchObject([{ state: "disconnecting", uninstallUrl, disconnect: { said: SHUT_LEFT } }]);
      // Check again pressed during the minute's own read: the admin still gets the warning, never "gone".
      const check = l.apps.continueDisconnects();
      const asked = call(l, admin(l.hub), "host_app_disconnect", { host: "gitcafe" });
      await check;
      expect(await asked).toEqual({ done: true, machinesHolding: [], said: SHUT_DONE, uninstallUrl });
      expect(await apps(l)).toEqual([]);
      expect(fake.live.size).toBe(0);
    } finally {
      KEYS.gitcafe.publicKey = real;
    }
  });
}

test("GitCafe: with its key retired, a disconnect waits until no token made earlier can still work", async () => {
  const real = KEYS.gitcafe.publicKey;
  // A token the hub can't end: made before it restarted, or one whose revoke GitCafe didn't answer.
  for (const how of ["restarted", "not revoked"] as const) {
    const w = world(["laptop"]);
    const one = boot(w);
    const fake = w.fakes.gitcafe;
    try {
      await connect(one, "gitcafe");
      const { r, w: order1 } = order(one, "laptop", "p", [shop("gitcafe")]);
      await deliverAtLaunch(one.hub, r, order1, undefined, r);
      w.online.delete("laptop");
      const l = how === "restarted" ? boot(w) : one;
      if (how === "not revoked") {
        fake.down = 503;
        expect((await call(l, admin(l.hub), "host_app_disconnect", { host: "gitcafe" })).done).toBe(false);
        // And GitCafe doesn't answer the next tries to revoke it either.
        fake.down = undefined;
        fake.keepsTokens = true;
      }
      KEYS.gitcafe.publicKey = STRANGER.gitcafe.publicKey;
      const works = () => (fake.live.get(w.holds.get("laptop/W1")!)?.ends ?? 0) > w.clock.now();
      const out = await call(l, admin(l.hub), "host_app_disconnect", { host: "gitcafe" });
      expect(works()).toBe(true);
      expect(out).toMatchObject({ done: false, machinesHolding: ["laptop"], uninstallUrl: `${fake.base}/orgs/acme/settings/apps` });
      expect(out.said).toContain("If GitCafe still lists it, uninstall it there.");
      expect(out.said).toContain("A token made earlier may still work there, for 15 minutes at most: it can finish after that.");
      w.clock.advance(15 * MIN);
      expect(works()).toBe(false);
      expect(await call(l, admin(l.hub), "host_app_disconnect", { host: "gitcafe" })).toMatchObject({ done: true, said: expect.stringContaining(SHUT_DONE) });
    } finally {
      KEYS.gitcafe.publicKey = real;
      fake.keepsTokens = false;
    }
  }
});

test("GitCafe: Check again after a restart honors the original token deadline", async () => {
  const w = world();
  const one = boot(w);
  const fake = w.fakes.gitcafe;
  await connect(one, "gitcafe");
  expect((await one.apps.disconnect("gitcafe")).done).toBe(false);
  expect(fake.live.size).toBe(0);
  fake.installations.get(FACTS.gitcafe.installation)!.uninstalled = true;
  w.clock.advance(14 * MIN);
  const two = boot(w);
  w.clock.advance(2 * MIN);
  expect(await two.apps.disconnect("gitcafe")).toMatchObject({ done: true, said: SHUT_DONE });
});

test("GitCafe: a restart late in a disconnect still waits for a live token, one asked for just before the disconnect included", async () => {
  const w = world();
  const one = boot(w);
  const fake = w.fakes.gitcafe;
  const real = KEYS.gitcafe.publicKey;
  const ask = { host: "gitcafe" as const, repos: [shop("gitcafe")], scopes: scopes("gitcafe") };
  try {
    await connect(one, "gitcafe");
    await source(one)(ask);
    // GitCafe is still at work on a token as the disconnect is saved, makes it 20 seconds later, and won't revoke it.
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    fake.beforeMint = () => (asked.resolve(), answer.promise);
    const late = source(one)(ask).then(() => "handed out", (error: Error) => error.message);
    await asked.promise;
    fake.keepsTokens = true;
    expect((await one.apps.disconnect("gitcafe")).done).toBe(false);
    w.clock.advance(20_000);
    answer.resolve();
    expect(await late).toContain("the workspace was disconnected meanwhile");
    const token = fake.mints.at(-1)!.token;
    const works = () => fake.live.get(token)!.ends > w.clock.now();
    KEYS.gitcafe.publicKey = STRANGER.gitcafe.publicKey;

    w.clock.advance(14 * MIN - 20_000);
    const two = boot(w);
    // At minute 14, and at 15:10, past a token's life from the disconnect itself.
    for (const ms of [0, MIN + 10_000]) {
      w.clock.advance(ms);
      expect(works()).toBe(true);
      expect((await two.apps.disconnect("gitcafe")).done).toBe(false);
    }
    w.clock.advance(20_000);
    expect(works()).toBe(false);
    expect((await two.apps.disconnect("gitcafe")).done).toBe(true);
  } finally {
    KEYS.gitcafe.publicKey = real;
  }
});

test("a host that answers 403 never ends a disconnect: Origin's installation is deleted once the 403 clears", async () => {
  const l = lab();
  const fake = l.fakes.origin;
  await connect(l, "origin");
  // Origin answers 403 to an address its team's allowlist refuses: the key is fine, and nothing was deleted.
  fake.down = 403;
  const out = await call(l, admin(l.hub), "host_app_disconnect", { host: "origin" });
  expect(out.done).toBe(false);
  expect(out.said).toContain("Uninstall fleetd on Origin to finish.");
  expect(out.said).toContain("Origin didn't delete the installation (HTTP 403: down for maintenance)");
  l.clock.advance(15 * MIN);
  await l.apps.continueDisconnects();
  const still = (await apps(l))[0];
  expect(still?.state).toBe("disconnecting");
  expect(still?.disconnect?.stillInstalled).toBe(true);
  expect(still?.uninstallUrl).toBe(`${fake.base}/settings/apps`);
  expect(fake.deleted).toEqual([]);
  fake.down = undefined;
  await l.apps.continueDisconnects();
  expect(fake.deleted).toEqual([FACTS.origin.installation]);
  expect(await apps(l)).toEqual([]);
});

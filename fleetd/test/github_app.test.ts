// The hub's GitHub App against a fake GitHub that checks each JWT's signature (crates/fleetd/src/hub/github_app/
// tests.rs): the manifest, the code traded and the keys sealed to the hub's box key and never shown, Test reading
// installations, tokens only for the repositories the App reaches and minted again near their end, `gh` run as the
// App, people's own connections, the orders' tokens handed to nodes, and an admin-only surface.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { createPublicKey, verify } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { Registry, type Caller } from "../src/hub/api/registry.ts";
import { doctor } from "../src/hub/doctor/index.ts";
import { AppGh } from "../src/hub/github_app/gh.ts";
import { GITHUB_APP_PERMISSIONS, githubApps } from "../src/hub/github_app/index.ts";
import { accessFor, ASK_GAP_MS, BLOCKED_TOKEN, deliver, deliverAtLaunch, kept, renew, renewNow, refusal, run as runSessions } from "../src/hub/github_app/sessions.ts";
import { TOKEN_PENDING, UNRENEWED_TOKEN } from "../src/hub/github_app/session_rules.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import { isoMs } from "../src/hub/train/seams.ts";
import { CAP_REPO_ACCESS } from "../src/shared/node_link.ts";
import { seenBy } from "../src/shared/repo_access.ts";
import { loadOrCreateBoxKey, openSealed, publicKeyOf } from "../src/shared/sealed_box.ts";
import type { Grant } from "../src/shared/contracts.ts";
import { openHubDb, tempHome } from "./helpers.ts";

const KEY = readFileSync(join(import.meta.dir, "fixtures/app-test-key.pem"), "utf8");
const CLIENT_SECRET = "client-secret-never-shown";
const WEBHOOK_SECRET = "webhook-secret-never-shown";
const APP_ID = 4242;

class ManualClock {
  constructor(public ms: number) {}
  now() {
    return this.ms;
  }
  advance(ms: number) {
    this.ms += ms;
  }
}

type Fake = {
  minted: string[];
  badJwts: number;
  issued: number;
  refuseRefresh: boolean;
  liveRefresh: string[];
  down: boolean;
  /** Tokens revoked one at a time (`DELETE /applications/{client_id}/token`). */
  revoked: number;
  /** Grants deleted (`DELETE /applications/{client_id}/grant`): each ends every token of the account, refresh tokens too. */
  grantsDeleted: number;
  /** The user tokens GitHub still takes: a refresh ends the one issued with the refresh token it used. */
  liveAccess: string[];
  /** The installation tokens revoked with themselves (`DELETE /installation/token`). */
  revokedTokens: string[];
  /** While set, each mint waits for it: a mint in flight. */
  hold?: Promise<void>;
  /** Called as a mint starts waiting on `hold`. */
  onHold?: () => void;
  /** Each installation token's `repositories`, as minted: absent, every one its installation reaches. */
  mintedFor: Map<string, string[] | undefined>;
  /** Each installation token's `permissions`, as minted: absent, all its installation holds. */
  mintedAs: Map<string, Record<string, string> | undefined>;
  /** Each person's token narrowed (`POST /applications/{client_id}/token/scoped`): the one it came from, and its reach. */
  scoped: Map<string, { from: string; target: string; repositories: string[]; permissions?: Record<string, string> }>;
  /** While set, every token made holds this on top of what was asked. */
  widen?: Record<string, string>;
  /** The narrowed tokens revoked (`DELETE /applications/{client_id}/token`). */
  revokedScoped: string[];
};

const publicKey = createPublicKey(KEY);
/** What an account that installed the App gave it: all it asks for. */
const APP_HOLDS: Record<string, string> = Object.fromEntries(GITHUB_APP_PERMISSIONS);
/** What a writer's token is asked with, and what one for an agent that only reads or reviews is. */
const WRITER = { contents: "write", pull_requests: "write", issues: "write", workflows: "write", actions: "write", statuses: "read", checks: "read", metadata: "read" };
const READER = { contents: "read", pull_requests: "read", issues: "read", actions: "read", statuses: "read", checks: "read", metadata: "read" };

function verified(req: Request): boolean {
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
  const dot = jwt.lastIndexOf(".");
  if (dot < 0) return false;
  const signed = jwt.slice(0, dot);
  const claims = JSON.parse(Buffer.from(signed.split(".")[1] ?? "", "base64url").toString() || "{}") as { iss?: string };
  return verify("sha256", Buffer.from(signed), publicKey, Buffer.from(jwt.slice(dot + 1), "base64url")) && claims.iss === String(APP_ID);
}

const bearer = (req: Request) => (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
const refused = (status: number, message: string) => Response.json({ message }, { status });

function fakeGithub(clock: ManualClock) {
  const fake: Fake = { minted: [], badJwts: 0, issued: 0, refuseRefresh: false, liveRefresh: [], down: false, revoked: 0, grantsDeleted: 0, liveAccess: [], revokedTokens: [], mintedFor: new Map(), mintedAs: new Map(), scoped: new Map(), revokedScoped: [] };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const p = url.pathname;
      const conversion = p.match(/^\/app-manifests\/([^/]+)\/conversions$/);
      if (conversion && req.method === "POST") {
        if (conversion[1] !== "good-code") return refused(404, "Not Found");
        return Response.json({
          id: APP_ID,
          slug: "fleetd-on-devbox-2",
          name: "fleetd on devbox 2",
          owner: { login: "acme", type: "Organization" },
          html_url: "https://github.com/apps/fleetd-on-devbox-2",
          client_id: "Iv23liTEST",
          client_secret: CLIENT_SECRET,
          webhook_secret: WEBHOOK_SECRET,
          pem: KEY,
        });
      }
      if (p === "/app" || p === "/app/installations") {
        if (!verified(req)) {
          fake.badJwts++;
          return refused(401, "A JSON web token could not be decoded");
        }
        if (p === "/app") return Response.json({ id: APP_ID, slug: "fleetd-on-devbox-2" });
        return Response.json([
          { id: 7, account: { login: "acme" }, repository_selection: "selected", permissions: APP_HOLDS },
          { id: 8, account: { login: "Solo" }, repository_selection: "all" },
        ]);
      }
      const access = p.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
      if (access) {
        if (fake.down) return refused(503, "Unicorn");
        if (!verified(req)) {
          fake.badJwts++;
          return refused(401, "A JSON web token could not be decoded");
        }
        if (fake.hold) {
          fake.onHold?.();
          await fake.hold;
        }
        const token = `ghs_${access[1]}_${fake.minted.length}`;
        fake.minted.push(token);
        const asked = (await req.json().catch(() => ({}))) as { repositories?: string[]; permissions?: Record<string, string> };
        fake.mintedFor.set(token, asked.repositories);
        fake.mintedAs.set(token, asked.permissions);
        const permissions = { ...(asked.permissions ?? APP_HOLDS), ...fake.widen };
        return Response.json({ token, expires_at: isoMs(clock.now() + 60 * 60_000), permissions }, { status: 201 });
      }
      if (p === "/installation/repositories") {
        const token = bearer(req);
        if (token.startsWith("ghs_7_")) {
          return Response.json({
            total_count: 2,
            repositories: [
              { full_name: "acme/web", html_url: "https://github.com/acme/web", private: true, pushed_at: "2026-12-01T00:00:00Z" },
              { full_name: "acme/api", html_url: "https://github.com/acme/api", pushed_at: "2026-12-10T00:00:00Z" },
            ],
          });
        }
        if (token.startsWith("ghs_8_")) {
          return Response.json({
            total_count: 31,
            repositories: [{ full_name: "Solo/notes", html_url: "https://github.com/Solo/notes", pushed_at: "2026-12-05T00:00:00Z" }],
          });
        }
        return refused(401, "Bad credentials");
      }
      if (p === "/login/oauth/access_token" && req.method === "POST") {
        const form = new URLSearchParams(await req.text());
        const field = (k: string) => form.get(k) ?? "";
        if (field("client_id") !== "Iv23liTEST" || field("client_secret") !== CLIENT_SECRET) {
          return Response.json({ error: "incorrect_client_credentials" });
        }
        if (fake.down) return refused(503, "Unicorn");
        let ok: boolean;
        if (field("grant_type") === "refresh_token") {
          const given = field("refresh_token");
          const live = fake.liveRefresh.includes(given);
          fake.liveRefresh = fake.liveRefresh.filter((r) => r !== given);
          ok = !fake.refuseRefresh && live;
          // GitHub: "Once you use a refresh token, that refresh token and the old user access token will no longer work."
          if (ok) fake.liveAccess = fake.liveAccess.filter((a) => a !== `ghu_${given.slice("ghr_".length)}`);
        } else {
          // fleetd's own sign-in sends its PKCE verifier; the one GitHub opens right after an install has none.
          const pkce = field("code") === "good-user-code" && field("code_verifier").length >= 43;
          const onInstall = field("code") === "install-user-code" && !form.has("code_verifier");
          ok = (pkce || onInstall) && field("redirect_uri").startsWith("http://127.0.0.1:");
        }
        if (!ok) {
          return Response.json({ error: "bad_refresh_token", error_description: "The refresh token passed is incorrect or expired." });
        }
        const n = ++fake.issued;
        fake.liveRefresh.push(`ghr_${n}`);
        fake.liveAccess.push(`ghu_${n}`);
        return Response.json({
          access_token: `ghu_${n}`,
          expires_in: 28800,
          refresh_token: `ghr_${n}`,
          refresh_token_expires_in: 15_811_200,
          token_type: "bearer",
        });
      }
      // GitHub's public page for an App: the names some App already took.
      if (p.startsWith("/apps/") && req.method === "GET") {
        return ["/apps/fleetd-on-devbox", "/apps/fleetd-on-devbox-2"].includes(p) ? Response.json({ slug: p.slice(6) }) : refused(404, "Not Found");
      }
      if (p === "/user") {
        if (!bearer(req).startsWith("ghu_")) return refused(401, "Bad credentials");
        return Response.json({ login: "sam-rivera", id: 583231 });
      }
      if (p === "/installation/token" && req.method === "DELETE") {
        const token = bearer(req);
        if (!fake.minted.includes(token) || fake.revokedTokens.includes(token)) return refused(401, "Bad credentials");
        fake.revokedTokens.push(token);
        return new Response(null, { status: 204 });
      }
      if (/^\/applications\/[^/]+\/token\/scoped$/.test(p) && req.method === "POST") {
        if (req.headers.get("authorization") !== `Basic ${Buffer.from(`Iv23liTEST:${CLIENT_SECRET}`).toString("base64")}`) return refused(401, "Bad credentials");
        const asked = (await req.json()) as { access_token: string; target: string; repositories: string[]; permissions?: Record<string, string> };
        if (!fake.liveAccess.includes(asked.access_token)) return refused(404, "Not Found");
        const token = `ghu_scoped_${fake.scoped.size + 1}`;
        fake.scoped.set(token, { from: asked.access_token, target: asked.target, repositories: asked.repositories, ...(asked.permissions ? { permissions: asked.permissions } : {}) });
        const installation = { permissions: { ...(asked.permissions ?? APP_HOLDS), ...fake.widen }, repository_selection: "selected" };
        return Response.json({ token, expires_at: null, installation }, { status: 201 });
      }
      if (/^\/applications\/[^/]+\/token$/.test(p) && req.method === "DELETE") {
        const { access_token } = (await req.json()) as { access_token: string };
        if (fake.scoped.has(access_token) && !fake.revokedScoped.includes(access_token)) {
          fake.revokedScoped.push(access_token);
          return new Response(null, { status: 204 });
        }
        if (!fake.liveAccess.includes(access_token)) return refused(404, "Not Found");
        fake.liveAccess = fake.liveAccess.filter((a) => a !== access_token);
        fake.revoked++;
        return new Response(null, { status: 204 });
      }
      if (/^\/applications\/[^/]+\/grant$/.test(p) && req.method === "DELETE") {
        // As GitHub: every token of the account for the App ends, refresh tokens too, whoever holds them.
        fake.grantsDeleted++;
        fake.liveAccess = [];
        fake.liveRefresh = [];
        return new Response(null, { status: 204 });
      }
      return refused(404, "Not Found");
    },
  });
  return { fake, base: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

type Lab = { hub: Hub; tools: Registry; clock: ManualClock; fake: Fake; home: string };
const cleanups: (() => void)[] = [];
afterAll(() => cleanups.forEach((c) => c()));

function lab(home = tempHome()): Lab {
  cleanups.push(home.done);
  const clock = new ManualClock(1_792_000_000_000);
  const hub = new Hub({ home: home.dir, listen: { host: "127.0.0.1", port: 0 }, url: "http://devbox.example.ts.net:4790" }, openHubDb(home.dir), clock);
  cleanups.push(() => hub.db.close());
  const tools = new Registry();
  registerAll(tools);
  const gh = fakeGithub(clock);
  cleanups.push(gh.stop);
  githubApps(hub).setEndpoints({ api: gh.base, web: gh.base });
  // setup_list runs the doctor's first pass: its probes are stand-ins, never this machine's own gh.
  const probes = doctor(hub);
  probes.health = async () => ({ ok: true });
  probes.runCmd = async () => ({ ran: false, error: "ENOENT" });
  return { hub, tools, clock, fake: gh.fake, home: home.dir };
}

let n = 0;
function person(hub: Hub, name: string, role: string): string {
  const id = `P${++n}`;
  hub.db.conn.query("INSERT INTO people (person_id, name, role, created_ms) VALUES (?, ?, ?, ?)").run(id, name, role, n);
  return id;
}

function device(hub: Hub, personId: string, role: Grant["role"]): Caller {
  const grants: Grant[] = [{ role, machines: "*" }];
  return {
    keyId: `key_${personId}`,
    name: "desk",
    kind: "human",
    prefix: "fld_aaaaaa",
    grants,
    createdAt: isoMs(0),
    person: { personId, name: hub.db.conn.query<{ name: string }, [string]>("SELECT name FROM people WHERE person_id = ?").get(personId)!.name },
  };
}

const admin = (hub: Hub) => device(hub, person(hub, "Owner", "owner"), "admin");
const member = (hub: Hub) => device(hub, person(hub, "Bob", "member"), "operate");
const agent: Caller = { keyId: "key_agent", name: "agent", prefix: "fld_bbbbbb", grants: [{ role: "admin", machines: "*" }], createdAt: isoMs(0) };

async function call(l: Lab, caller: Caller, tool: string, input: unknown = {}): Promise<Record<string, any>> {
  const out = await l.tools.call(l.hub, caller, tool, input);
  if ("error" in out) throw new Error(JSON.stringify(out.error.kind === "tool" ? out.error.error.toJSON() : out.error));
  return out.output as Record<string, any>;
}

async function refusedWith(l: Lab, caller: Caller, tool: string, input: unknown = {}): Promise<{ code: string; message: string }> {
  const out = await l.tools.call(l.hub, caller, tool, input);
  if (!("error" in out) || out.error.kind !== "tool") throw new Error(`expected a refusal, got ${JSON.stringify(out)}`);
  return out.error.error.toJSON();
}

const created = (l: Lab) => call(l, admin(l.hub), "github_app_create", { code: "good-code" });

test("the code becomes the App, its keys sealed to the workspace and never shown", async () => {
  const l = lab();
  const out = await created(l);
  expect(out.app.appId).toBe(APP_ID);
  expect(out.app.slug).toBe("fleetd-on-devbox-2");
  expect(out.app.settingsUrl).toEndWith("/organizations/acme/settings/apps/fleetd-on-devbox-2");
  const shown = JSON.stringify(out) + JSON.stringify(await call(l, admin(l.hub), "github_app_get"));
  for (const secret of [CLIENT_SECRET, WEBHOOK_SECRET, "PRIVATE KEY"]) expect(shown).not.toContain(secret);
  const row = l.hub.db.conn
    .query<{ data: string; sealed_key: Uint8Array; sealed_client_secret: Uint8Array; sealed_webhook_secret: Uint8Array }, []>(
      "SELECT * FROM github_app",
    )
    .get()!;
  expect(row.data).not.toContain(CLIENT_SECRET);
  const box = loadOrCreateBoxKey(l.home);
  expect(new TextDecoder().decode(openSealed(box, new Uint8Array(row.sealed_key))!)).toBe(KEY);
  expect(new TextDecoder().decode(openSealed(box, new Uint8Array(row.sealed_client_secret))!)).toBe(CLIENT_SECRET);
  expect(new TextDecoder().decode(openSealed(box, new Uint8Array(row.sealed_webhook_secret))!)).toBe(WEBHOOK_SECRET);
});

test("a read of where the App is installed tells the chats waiting for a repo", async () => {
  const l = lab();
  await created(l);
  const seen: boolean[] = [];
  githubApps(l.hub).onRead = () => void seen.push(githubApps(l.hub).reaches("acme/web"));
  await call(l, admin(l.hub), "github_app_test");
  expect(seen).toEqual([true]);
});

test("only an owner or admin sets it up; the manifest goes to the account or the organization", async () => {
  const l = lab();
  for (const caller of [member(l.hub), agent]) {
    for (const tool of ["github_app_manifest", "github_app_create", "github_app_test", "github_app_remove"]) {
      const e = await refusedWith(l, caller, tool, { name: "fleetd", redirect: "http://127.0.0.1:5555/cb", code: "good-code" });
      expect(e.code).toBe("forbidden");
    }
  }
  const a = admin(l.hub);
  const mine = await call(l, a, "github_app_manifest", { name: "fleetd on devbox", redirect: "http://127.0.0.1:5555/cb" });
  expect(mine.postTo).toEndWith("/settings/apps/new");
  expect(JSON.parse(mine.manifest).url).toBe("http://devbox.example.ts.net:4790");
  const org = await call(l, a, "github_app_manifest", { name: "fleetd", redirect: "http://127.0.0.1:5555/cb", organization: "acme" });
  expect(org.postTo).toEndWith("/organizations/acme/settings/apps/new");
  const bad = await l.tools.call(l.hub, a, "github_app_manifest", { name: "x", redirect: "https://example.com/" });
  expect("error" in bad && bad.error.kind).toBe("invalid");
  expect((await refusedWith(l, a, "github_app_test")).code).toBe("not_found");
});

test("tokens reach only installed repositories and are minted again near their end", async () => {
  const l = lab();
  await created(l);
  const apps = githubApps(l.hub);
  expect(await apps.tokenFor("acme/web")).toBe("ghs_7_0");
  expect(await apps.tokenFor("ACME/api")).toBe("ghs_7_0");
  expect(await apps.tokenFor("solo/anything")).toBe("ghs_8_1");
  expect(await apps.tokenFor("acme/other")).toBeUndefined();
  expect(await apps.tokenFor("someone/else")).toBeUndefined();
  expect(apps.reaches("acme/web") && apps.reaches("solo/x") && !apps.reaches("acme/other")).toBe(true);
  l.clock.advance(56 * 60_000);
  expect(await apps.tokenFor("acme/web")).not.toBe("ghs_7_0");
  expect(l.fake.badJwts).toBe(0);
});

test("a disconnect revokes that person's token alone: another person here linking the same GitHub account keeps theirs", async () => {
  const l = lab();
  await created(l);
  const sam = device(l.hub, person(l.hub, "Sam", "member"), "operate");
  const kim = device(l.hub, person(l.hub, "Kim", "member"), "operate");
  // Both link the same GitHub account (a test person on someone's own login).
  expect((await call(l, sam, "github_connect", connectInput())).me.login).toBe("sam-rivera");
  expect((await call(l, kim, "github_connect", connectInput())).me.login).toBe("sam-rivera");
  expect(l.fake.liveAccess).toEqual(["ghu_1", "ghu_2"]);
  expect((await call(l, kim, "github_disconnect")).revoked).toBe(true);
  expect(l.fake.grantsDeleted).toBe(0);
  expect(l.fake.liveAccess).toEqual(["ghu_1"]);
  // Sam's connection still works, and still refreshes.
  const { userToken } = await import("../src/hub/github_app/people.ts");
  const apps = githubApps(l.hub);
  expect((await userToken(apps, sam.person!.personId, async () => {}))!.token).toBe("ghu_1");
  l.clock.advance(7 * 60 * 60_000);
  expect((await userToken(apps, sam.person!.personId, async () => {}))!.token).toBe("ghu_3");
  expect((await call(l, sam, "github_app_get")).me.lapsed).toBeUndefined();
});

const connectInput = () => ({ code: "good-user-code", codeVerifier: "v".repeat(43), redirectUri: "http://127.0.0.1:5123/github/callback" });

/**
 * A machine whose node keeps what it is handed: each `secret_deliver` opened with its box key. `lacks`: what its
 * fleetd is too old to list.
 */
function node(l: Lab, machineId: string, lacks: string[] = []) {
  const box = crypto.getRandomValues(new Uint8Array(32));
  const machine = { machineId, name: machineId, status: "online", boxPubKey: Buffer.from(publicKeyOf(box)).toString("base64") };
  l.hub.db.conn.query("INSERT INTO machines (machine_id, data) VALUES (?, ?)").run(machineId, JSON.stringify(machine));
  const got: { sink: string; token: string; name: string }[] = [];
  const state = { online: true, drops: 0 };
  const deliver = async (_m: string, frame: Record<string, unknown>) => {
    const token = new TextDecoder().decode(openSealed(box, new Uint8Array(Buffer.from(String(frame.sealed), "base64")))!);
    got.push({ sink: String(frame.sink), token, name: String(frame.envName) });
    return { id: "1", fingerprint: `sha256:${got.length}` };
  };
  l.hub.area("link", () => ({
    can: (m: string, cap: string) => state.online && m === machineId && !lacks.includes(cap),
    lacks: (m: string, cap: string) => state.online && m === machineId && lacks.includes(cap),
    linkId: (m: string) => (state.online && m === machineId ? 1 : undefined),
    request: async (_m: string, frame: Record<string, unknown>) => {
      if (frame.t === "session_call") state.drops++;
      return { id: "1", output: {} };
    },
    commands: { deliverSecret: deliver },
  }));
  return { got, state };
}

/** A project on `machineId` whose repo is `repo` on GitHub, with an open order `w` started by `starter`. */
function order(
  l: Lab,
  machineId: string,
  repo: string,
  starter?: string,
  w = "W1",
  projectId = "p1",
): { r: { machineId: string; projectId: string }; w: string } {
  const r = { machineId, projectId };
  l.hub.db.conn
    .query("INSERT INTO repos (name, checkout_machine_id, checkout_project_id, repo_key, machine_id, project_id) VALUES ('web', ?, ?, ?, ?, ?)")
    .run(machineId, projectId, `github.com/${repo}`, machineId, projectId);
  // The project's work is bound to the repo, as adding it from a GitHub checkout does.
  l.hub.db.conn
    .query("INSERT INTO work_projects (machine_id, project_id, repo_key, base, updated_ms) VALUES (?, ?, ?, 'main', 0)")
    .run(machineId, projectId, `github.com/${repo}`);
  const data = {
    workstreamId: w,
    projectRef: r,
    title: "t",
    state: "open",
    ...(starter ? { startedBy: { personId: starter, name: "Sam" } } : {}),
  };
  l.hub.db.conn.query("INSERT INTO workstreams (machine_id, project_id, state, data) VALUES (?, ?, 'open', ?)").run(machineId, projectId, JSON.stringify(data));
  return { r, w };
}

test("a writer waits for its starter to connect, and a disconnect blocks their orders, never the machine's login", async () => {
  const l = lab();
  await created(l);
  await githubApps(l.hub).test();
  const n1 = node(l, "devbox");
  const sam = device(l.hub, person(l.hub, "Sam", "member"), "operate");
  const { r, w } = order(l, "devbox", "acme/web", sam.person!.personId);
  const why = refusal(l.hub, r, w, "write");
  expect(why!.message).toBe("Connect your GitHub to open this order's PRs. Sam started it and hasn't connected their GitHub, and its PRs open as them.");
  await expect(deliver(l.hub, r, w, undefined, true)).rejects.toThrow("Connect your GitHub");
  await call(l, sam, "github_connect", connectInput());
  expect(refusal(l.hub, r, w, "write")).toBeUndefined();
  await deliver(l.hub, r, w, undefined, true);
  expect(l.fake.scoped.get(n1.got.at(-1)!.token)?.from).toBe("ghu_1");
  await call(l, sam, "github_disconnect");
  expect(n1.got.at(-1)!.token).toBe(BLOCKED_TOKEN);
  expect(kept(l.hub)[0]!.blocked).toBe(true);
});

test("an order's agents get a token that reaches their bot's repositories alone, the App's or their starter's", async () => {
  const l = lab();
  await created(l);
  await githubApps(l.hub).test();
  const n1 = node(l, "devbox");
  // The App's installation on acme reaches acme/web and acme/api; these bots have acme/web alone.
  const { r, w } = order(l, "devbox", "acme/web");
  await deliver(l.hub, r, w, undefined, true);
  const app = n1.got.at(-1)!.token;
  expect(app).toStartWith("ghs_7_");
  expect(l.fake.mintedFor.get(app)).toEqual(["web"]);
  // Started by Sam: their own token, narrowed to the bot's repository before any agent holds it.
  const sam = device(l.hub, person(l.hub, "Sam", "member"), "operate");
  await call(l, sam, "github_connect", connectInput());
  const theirs = order(l, "devbox", "acme/web", sam.person!.personId, "W2", "p2");
  await deliver(l.hub, theirs.r, theirs.w, undefined, true);
  const held = n1.got.at(-1)!;
  expect(held.sink).toBe("order:devbox:W2");
  expect(l.fake.scoped.get(held.token)).toEqual({ from: "ghu_1", target: "acme", repositories: ["web"], permissions: WRITER });
  // A clone gets its one repository; a disconnect revokes the narrowed token too.
  const clone = await githubApps(l.hub).tokenFor("acme/api", ["acme/api"]);
  expect(l.fake.mintedFor.get(clone!)).toEqual(["api"]);
  expect(l.fake.mintedAs.get(clone!)).toEqual(READER);
  await call(l, sam, "github_disconnect");
  expect(l.fake.revokedScoped).toEqual([held.token]);
});

test("an agent that only reads or reviews gets a token of its own that can only read; a writer's sets no commit status", async () => {
  const l = lab();
  await created(l);
  await githubApps(l.hub).test();
  const n1 = node(l, "devbox");
  expect([accessFor(l.hub, "devbox", "write"), accessFor(l.hub, "devbox", "read"), accessFor(l.hub, "devbox", "review")]).toEqual(["write", "read", "read"]);
  // A node offline at a launch isn't taken for one from before read tokens: its task still only reads.
  n1.state.online = false;
  expect([accessFor(l.hub, "devbox", "write"), accessFor(l.hub, "devbox", "read"), accessFor(l.hub, "devbox", "review")]).toEqual(["write", "read", "read"]);
  n1.state.online = true;
  // The App's own token, for an order nobody's GitHub stands behind.
  const { r, w } = order(l, "devbox", "acme/web");
  await deliver(l.hub, r, w, undefined, true, "write");
  const writers = n1.got.at(-1)!;
  expect([writers.sink, writers.name]).toEqual(["order:devbox:W1", "GH_TOKEN"]);
  expect(l.fake.mintedAs.get(writers.token)).toEqual(WRITER);
  for (const kind of ["read", "review"] as const) await deliver(l.hub, r, w, undefined, false, accessFor(l.hub, "devbox", kind));
  const readers = n1.got.at(-1)!;
  // Kept beside the writer's under a name of its own, never in its place, and one for the order's readers and reviewers.
  expect([readers.sink, readers.name]).toEqual(["order:devbox:W1", "FLEETD_READ_GH_TOKEN"]);
  expect(n1.got.filter((g) => g.name === "FLEETD_READ_GH_TOKEN").map((g) => g.token)).toEqual([readers.token, readers.token]);
  expect(readers.token).not.toBe(writers.token);
  expect(l.fake.mintedAs.get(readers.token)).toEqual(READER);
  expect(l.fake.mintedFor.get(readers.token)).toEqual(["web"]);
  expect(kept(l.hub).map((k) => [k.order, k.access, k.blocked])).toEqual([["W1", "write", false], ["W1", "read", false]]);
  // The same from the starter's own token: narrowed to reading before the agent holds it.
  const sam = device(l.hub, person(l.hub, "Sam", "member"), "operate");
  await call(l, sam, "github_connect", connectInput());
  const theirs = order(l, "devbox", "acme/web", sam.person!.personId, "W2", "p2");
  await deliver(l.hub, theirs.r, theirs.w, undefined, false, "read");
  const reads = n1.got.at(-1)!;
  expect(reads.name).toBe("FLEETD_READ_GH_TOKEN");
  expect(l.fake.scoped.get(reads.token)).toEqual({ from: "ghu_1", target: "acme", repositories: ["web"], permissions: READER });
  await deliver(l.hub, theirs.r, theirs.w, undefined, true, "write");
  const writes = n1.got.at(-1)!;
  expect(writes.name).toBe("GH_TOKEN");
  expect(writes.token).not.toBe(reads.token);
  expect(l.fake.scoped.get(writes.token)?.permissions).toEqual(WRITER);
  // Each is renewed as what it is, and a disconnect takes both back.
  l.clock.advance(UNDER_MARGIN);
  await renew(l.hub);
  const renewed = n1.got.filter((g) => g.sink === "order:devbox:W2").slice(-2);
  expect(renewed.map((g) => [g.name, l.fake.scoped.get(g.token)?.permissions]).sort()).toEqual([["FLEETD_READ_GH_TOKEN", READER], ["GH_TOKEN", WRITER]]);
  await call(l, sam, "github_disconnect");
  expect(n1.got.slice(-2).map((g) => [g.name, g.token]).sort()).toEqual([["FLEETD_READ_GH_TOKEN", BLOCKED_TOKEN], ["GH_TOKEN", BLOCKED_TOKEN]]);
});

test("only the workspace's own token, which the merge train posts its status with, can set a commit status", async () => {
  const l = lab();
  await created(l);
  await githubApps(l.hub).test();
  const n1 = node(l, "devbox");
  // The workspace's own gh, as the train runs it: a stand-in that answers with the token it was given.
  const gh = join(l.home, "gh-stand-in");
  writeFileSync(gh, "#!/bin/sh\nprintf '%s' \"$GH_TOKEN\"\n");
  chmodSync(gh, 0o755);
  const own = (await new AppGh(githubApps(l.hub), gh, {}).run(["api", "-X", "POST", "repos/acme/web/statuses/0123abc", "-f", "context=fleetd/train"])).stdout;
  expect(own).toStartWith("ghs_7_");
  // Never narrowed: all the installation holds, commit statuses among it.
  expect(l.fake.mintedAs.get(own)).toBeUndefined();
  expect(APP_HOLDS.statuses).toBe("write");
  // Every token that leaves the workspace is asked without it: an order's, of either kind and either source, and a clone's.
  const sam = device(l.hub, person(l.hub, "Sam", "member"), "operate");
  await call(l, sam, "github_connect", connectInput());
  const apps = order(l, "devbox", "acme/web");
  const sams = order(l, "devbox", "acme/web", sam.person!.personId, "W2", "p2");
  for (const o of [apps, sams]) {
    await deliver(l.hub, o.r, o.w, undefined, true, "write");
    await deliver(l.hub, o.r, o.w, undefined, false, "read");
  }
  await githubApps(l.hub).tokenFor("acme/api", ["acme/api"]);
  expect(n1.got).toHaveLength(4);
  // A token for all an installation reaches stays in the workspace.
  const whole = l.fake.minted.filter((t) => l.fake.mintedFor.get(t) === undefined);
  expect(whole).toContain(own);
  for (const g of n1.got) expect(whole).not.toContain(g.token);
  const asked = [...l.fake.minted.filter((t) => !whole.includes(t)).map((t) => l.fake.mintedAs.get(t)), ...[...l.fake.scoped.values()].map((t) => t.permissions)];
  expect(asked).toHaveLength(5);
  for (const permissions of asked) expect(permissions?.statuses).toBe("read");
});

test("a token GitHub made with more than was asked is revoked, never handed to an agent", async () => {
  const l = lab();
  await created(l);
  await githubApps(l.hub).test();
  const n1 = node(l, "devbox");
  const { r, w } = order(l, "devbox", "acme/web");
  l.fake.widen = { contents: "write" };
  await expect(deliver(l.hub, r, w, undefined, false, "read")).rejects.toThrow("GitHub gave the workspace's App no token");
  expect(n1.got).toEqual([]);
  expect(l.fake.revokedTokens).toEqual([l.fake.minted.at(-1)!]);
  const sam = device(l.hub, person(l.hub, "Sam", "member"), "operate");
  await call(l, sam, "github_connect", connectInput());
  const theirs = order(l, "devbox", "acme/web", sam.person!.personId, "W2", "p2");
  await expect(deliver(l.hub, theirs.r, theirs.w, undefined, false, "read")).rejects.toThrow("more access than asked");
  expect(n1.got).toEqual([]);
  expect(l.fake.revokedScoped).toEqual([...l.fake.scoped.keys()]);
  l.fake.widen = undefined;
  await deliver(l.hub, theirs.r, theirs.w, undefined, false, "read");
  expect(l.fake.scoped.get(n1.got.at(-1)!.token)?.permissions).toEqual(READER);
});

test("an order's first reviewer, launched after its starter disconnected, holds the placeholder GitHub refuses, as its writer does", async () => {
  const l = lab();
  await created(l);
  await githubApps(l.hub).test();
  const n1 = node(l, "devbox");
  const sam = device(l.hub, person(l.hub, "Sam", "member"), "operate");
  await call(l, sam, "github_connect", connectInput());
  const { r, w } = order(l, "devbox", "acme/web", sam.person!.personId);
  await deliverAtLaunch(l.hub, r, w, undefined, true, r);
  await call(l, sam, "github_disconnect");
  const access = accessFor(l.hub, "devbox", "review");
  expect(access).toBe("read");
  await deliverAtLaunch(l.hub, r, w, undefined, false, r, access);
  const held: Record<string, string> = {};
  for (const g of n1.got) held[g.name] = g.token;
  expect(seenBy(held, true).GH_TOKEN).toBe(BLOCKED_TOKEN);
  expect(seenBy(held, false).GH_TOKEN).toBe(BLOCKED_TOKEN);
  expect(kept(l.hub).map((k) => [k.access, k.blocked])).toEqual([["write", true], ["read", true]]);
  // Connected again, the sweep hands each its own back: the reviewer's only reads.
  await call(l, sam, "github_connect", connectInput());
  l.clock.advance(ASK_GAP_MS);
  await renew(l.hub);
  for (const g of n1.got) held[g.name] = g.token;
  expect(l.fake.scoped.get(seenBy(held, true).GH_TOKEN!)?.permissions).toEqual(READER);
  expect(l.fake.scoped.get(seenBy(held, false).GH_TOKEN!)?.permissions).toEqual(WRITER);
});

test("a token is asked with no more than the installation was given; a node from before read tokens keeps one an order", async () => {
  const l = lab();
  await created(l);
  await githubApps(l.hub).test();
  // Solo's installation lists no permissions here: what the App asks for is asked.
  expect(await githubApps(l.hub).permissionsFor("Solo/notes", "read")).toEqual(READER);
  expect(await githubApps(l.hub).permissionsFor("acme/web", "write")).toEqual(WRITER);
  const n1 = node(l, "devbox", [CAP_REPO_ACCESS]);
  expect([accessFor(l.hub, "devbox", "write"), accessFor(l.hub, "devbox", "read"), accessFor(l.hub, "devbox", "review")]).toEqual(["write", "write", "write"]);
  const { r, w } = order(l, "devbox", "acme/web");
  await deliver(l.hub, r, w, undefined, false, accessFor(l.hub, "devbox", "review"));
  expect(n1.got.map((g) => g.name)).toEqual(["GH_TOKEN"]);
  // A read token is never sent to a node that would keep it where every session reads it.
  await expect(deliver(l.hub, r, w, undefined, false, "read")).rejects.toThrow("too old");
  expect(n1.got.map((g) => g.name)).toEqual(["GH_TOKEN"]);
});

test("a disconnect revokes every narrowed token, those of two bots' first launches at once too", async () => {
  const l = lab();
  await created(l);
  await githubApps(l.hub).test();
  const n1 = node(l, "devbox");
  const sam = device(l.hub, person(l.hub, "Sam", "member"), "operate");
  await call(l, sam, "github_connect", connectInput());
  const web = order(l, "devbox", "acme/web", sam.person!.personId, "W1", "p1");
  const api = order(l, "devbox", "acme/api", sam.person!.personId, "W2", "p2");
  await Promise.all([deliver(l.hub, web.r, web.w, undefined, true), deliver(l.hub, api.r, api.w, undefined, true)]);
  const handed = n1.got.map((g) => g.token);
  expect(handed.map((t) => l.fake.scoped.get(t)?.repositories)).toEqual(expect.arrayContaining([["web"], ["api"]]));
  await call(l, sam, "github_disconnect");
  expect([...l.fake.revokedScoped].sort()).toEqual([...handed].sort());
});

test("removing the App forgets everyone's connection and takes back what it handed to orders", async () => {
  const l = lab();
  await created(l);
  await githubApps(l.hub).test();
  const n1 = node(l, "devbox");
  const sam = device(l.hub, person(l.hub, "Sam", "member"), "operate");
  await call(l, sam, "github_connect", connectInput());
  const { r, w } = order(l, "devbox", "acme/web");
  await deliver(l.hub, r, w, undefined, true);
  const out = await call(l, admin(l.hub), "github_app_remove");
  expect(out.settingsUrl).toEndWith("/organizations/acme/settings/apps/fleetd-on-devbox-2");
  expect(n1.state.drops).toBe(1);
  expect(kept(l.hub)).toEqual([]);
  expect(l.hub.db.conn.query("SELECT * FROM github_accounts").all()).toEqual([]);
  expect((await call(l, sam, "github_app_get")).app).toBeUndefined();
});

test("removing the App revokes at GitHub every installation token it minted, and mints none after", async () => {
  const l = lab();
  await created(l);
  await githubApps(l.hub).test();
  node(l, "devbox");
  const { r, w } = order(l, "devbox", "acme/web");
  await deliver(l.hub, r, w, undefined, true);
  // A read of the installations later mints each one's token again: the ones before still work until their hour ends.
  l.clock.advance(11 * 60_000);
  expect(await githubApps(l.hub).tokenFor("acme/web")).toStartWith("ghs_7_");
  const handed = [...l.fake.minted];
  expect(handed.length).toBeGreaterThanOrEqual(4);
  await call(l, admin(l.hub), "github_app_remove");
  expect([...l.fake.revokedTokens].sort()).toEqual([...handed].sort());
  expect(await githubApps(l.hub).tokenFor("acme/web")).toBeUndefined();
  expect(l.fake.minted).toEqual(handed);
});

test("a token minted while the App is being removed is revoked as it comes, never handed", async () => {
  const l = lab();
  await created(l);
  await githubApps(l.hub).test();
  // A token near its end is minted again: this one waits at GitHub while the App is removed.
  l.clock.advance(56 * 60_000);
  let go = () => {};
  l.fake.hold = new Promise<void>((resolve) => (go = resolve));
  const held = new Promise<void>((resolve) => (l.fake.onHold = resolve));
  const asked = githubApps(l.hub).tokenFor("acme/web");
  await held;
  l.fake.hold = undefined;
  await call(l, admin(l.hub), "github_app_remove");
  go();
  expect(await asked).toBeUndefined();
  expect([...l.fake.revokedTokens].sort()).toEqual([...l.fake.minted].sort());
});

/**
 * Machines whose nodes keep what they are handed, each checkout's token as it holds it now: `online` takes a machine
 * off its link, and `hold` keeps that machine's next delivery waiting until it is let go.
 */
function fleet(l: Lab, ids: string[]) {
  const boxes = new Map(ids.map((m) => [m, crypto.getRandomValues(new Uint8Array(32))]));
  for (const [machineId, box] of boxes) {
    const machine = { machineId, name: machineId, status: "online", boxPubKey: Buffer.from(publicKeyOf(box)).toString("base64") };
    l.hub.db.conn.query("INSERT INTO machines (machine_id, data) VALUES (?, ?)").run(machineId, JSON.stringify(machine));
  }
  const holds = new Map<string, string>();
  const online = new Set(ids);
  const held = new Map<string, Promise<void>>();
  const releases: (() => void)[] = [];
  const up = (m: string) => online.has(m) && boxes.has(m);
  l.hub.area("link", () => ({
    can: up,
    lacks: () => false,
    linkId: (m: string) => (up(m) ? 1 : undefined),
    request: async () => ({ id: "1", output: {} }),
    commands: {
      deliverSecret: async (m: string, frame: Record<string, unknown>) => {
        const token = new TextDecoder().decode(openSealed(boxes.get(m)!, new Uint8Array(Buffer.from(String(frame.sealed), "base64")))!);
        const wait = held.get(m);
        held.delete(m);
        if (wait) await wait;
        holds.set(String(frame.sink), token);
        return { id: "1", fingerprint: `sha256:${token}` };
      },
    },
  }));
  return {
    holds,
    online,
    /** The machine's next delivery waits until the answer is called; it resolves once that delivery has begun. */
    hold(m: string): { begun: Promise<void>; release: () => void } {
      let release!: () => void;
      let begun!: () => void;
      const started = new Promise<void>((r) => (begun = r));
      held.set(
        m,
        new Promise<void>((r) => {
          release = r;
          releases.push(r);
          begun();
        }),
      );
      // `begun` once deliverSecret has taken the hold: it deletes it as it starts waiting.
      const taken = (async () => {
        await started;
        while (held.has(m)) await Bun.sleep(1);
      })();
      return { begun: taken, release };
    },
  };
}

/** Sam, connected, with an order on each of `machines`: W1 on the first, W2 on the second, and so on. */
async function samsOrders(l: Lab, machines: string[]) {
  await created(l);
  await githubApps(l.hub).test();
  const f = fleet(l, [...new Set(machines)]);
  const sam = device(l.hub, person(l.hub, "Sam", "member"), "operate");
  await call(l, sam, "github_connect", connectInput());
  const orders = machines.map((m, i) => order(l, m, "acme/web", sam.person!.personId, `W${i + 1}`, `p${i + 1}`));
  return { f, sam, orders };
}

/** Each order's checkout holds a token GitHub takes. */
function allLive(l: Lab, f: ReturnType<typeof fleet>, orders: { r: { machineId: string }; w: string }[]) {
  // Each holds a token narrowed from one GitHub still takes.
  const held = orders.map((o) => l.fake.scoped.get(f.holds.get(`order:${o.r.machineId}:${o.w}`) ?? "")?.from);
  expect(held.every((t) => t !== undefined && l.fake.liveAccess.includes(t))).toBe(true);
}

// Within two hours of its end, the person's token is refreshed, which ends it at GitHub.
const UNDER_MARGIN = 6 * 60 * 60_000 + 60_000;

test("two launches and a sweep at once refresh once, and a launch that read the token before the refresh hands on the new one", async () => {
  const l = lab();
  const { f, orders } = await samsOrders(l, ["devbox", "devbox-2", "devbox-2"]);
  const [a, b, c] = orders as [ReturnType<typeof order>, ReturnType<typeof order>, ReturnType<typeof order>];
  await deliverAtLaunch(l.hub, a.r, a.w, undefined, true, a.r);
  // Just outside the margin: A's next launch reads the token it has, and its node is slow to take it.
  l.clock.advance(UNDER_MARGIN - 2 * 60_000);
  const slow = f.hold("devbox");
  const first = deliverAtLaunch(l.hub, a.r, a.w, undefined, true, a.r);
  await slow.begun;
  // Now inside it: two launches and the sweep at once, while A's delivery still waits.
  l.clock.advance(2 * 60_000);
  const rest = Promise.all([
    deliverAtLaunch(l.hub, b.r, b.w, undefined, true, b.r),
    deliverAtLaunch(l.hub, c.r, c.w, undefined, true, c.r),
    renew(l.hub),
  ]);
  await Bun.sleep(20);
  slow.release();
  await Promise.all([first, rest]);
  expect(l.fake.issued).toBe(2);
  allLive(l, f, orders);
});

test("an agent whose git found its order's token a placeholder has it renewed now, not at the next sweep", async () => {
  const l = lab();
  await created(l);
  await githubApps(l.hub).test();
  const n1 = node(l, "devbox");
  const { r, w } = order(l, "devbox", "acme/web");
  // GitHub down at the launch, the App's last token ended: its agents start on the placeholder.
  l.clock.advance(61 * 60_000);
  l.fake.down = true;
  expect(await deliverAtLaunch(l.hub, r, w, undefined, true, r)).toBe(TOKEN_PENDING);
  expect(n1.got.at(-1)).toEqual({ sink: "order:devbox:W1", token: UNRENEWED_TOKEN, name: "GH_TOKEN" });
  // Back a minute on, well before the sweep: an agent's push asks, and the machine holds a token before the answer.
  l.fake.down = false;
  l.clock.advance(60_000);
  expect(await renewNow(l.hub, w, "devbox")).toEqual({ renewed: "yes" });
  const now = n1.got.at(-1)!.token;
  expect(now).toStartWith("ghs_7_");
  expect(kept(l.hub)[0]!.blocked).toBe(false);
  // The order's other agents asking at once don't each ask GitHub: they read what the first ask handed.
  const minted = l.fake.minted.length;
  expect(await renewNow(l.hub, w, "devbox")).toEqual({ renewed: "yes" });
  expect(l.fake.minted.length).toBe(minted);
  expect(n1.got.at(-1)!.token).toBe(now);
  // Asked again once the gap is past, it hands the token it holds; GitHub refusing a later ask says why; an order
  // with no token on that machine says so.
  l.clock.advance(ASK_GAP_MS);
  expect(await renewNow(l.hub, w, "devbox")).toEqual({ renewed: "yes" });
  expect(l.fake.minted.length).toBe(minted);
  l.clock.advance(61 * 60_000);
  l.fake.down = true;
  const refused = await renewNow(l.hub, w, "devbox");
  expect(refused.renewed).toBe("no");
  expect(refused.problem).toContain("acme/web");
  // Its other agents, at once: not asked again, and told so while the order still holds no token.
  expect(await renewNow(l.hub, w, "devbox")).toEqual({ renewed: "no", problem: "it was asked for moments ago" });
  expect(await renewNow(l.hub, w, "elsewhere")).toEqual({ renewed: "no", problem: "the workspace hands this order no GitHub token on this machine" });
  // Only a task's session asks, for its own order.
  runSessions(l.hub);
  const ask = leadCalls(l.hub).handler("github_token_renew")!;
  const by = { projectRef: r, by: "lead:devbox/p1", threadId: "th-1" };
  await expect(Promise.resolve().then(() => ask({ ...by, agent: { kind: "lead" } } as never, { op: "github_token_renew" }))).rejects.toMatchObject({ code: "forbidden" });
  await expect(Promise.resolve().then(() => ask({ ...by, agent: { kind: "task", taskId: "T404" } } as never, { op: "github_token_renew" }))).rejects.toMatchObject({ code: "not_found" });
});

test("an ask the hub hands no token for, as the App reaches the repository no more, is a no, not a yes", async () => {
  const l = lab();
  await created(l);
  await githubApps(l.hub).test();
  node(l, "devbox");
  const { r, w } = order(l, "devbox", "acme/web");
  l.clock.advance(61 * 60_000);
  l.fake.down = true;
  expect(await deliverAtLaunch(l.hub, r, w, undefined, true, r)).toBe(TOKEN_PENDING);
  l.fake.down = false;
  // The installation no longer takes acme/web: the order's token is taken back from the machine.
  l.hub.db.conn.query("UPDATE repos SET repo_key = 'github.com/acme/gone'").run();
  l.hub.db.conn.query("UPDATE work_projects SET repo_key = 'github.com/acme/gone'").run();
  expect(await renewNow(l.hub, w, "devbox")).toEqual({ renewed: "no", problem: "GitHub no longer gives the workspace a token for this order's repository" });
});

beforeEach(() => {
  n = 0;
});

test("one trip: the manifest names a free name, sends GitHub's sign-in back with the install, and the code comes with no verifier", async () => {
  const l = lab();
  const a = admin(l.hub);
  const callback = "http://127.0.0.1:5555/github/callback";
  const out = await call(l, a, "github_app_manifest", { name: "fleetd on devbox", redirect: "http://127.0.0.1:5555/created", callback });
  // GitHub already has "fleetd on devbox" and "fleetd on devbox 2".
  expect(out.name).toBe("fleetd on devbox 3");
  const manifest = JSON.parse(out.manifest);
  expect(manifest.name).toBe("fleetd on devbox 3");
  expect(manifest.request_oauth_on_install).toBe(true);
  expect(manifest.callback_urls[0]).toBe(callback);
  expect(manifest.public).toBe(false);
  const elsewhere = await l.tools.call(l.hub, a, "github_app_manifest", { name: "x", redirect: "http://127.0.0.1:5555/created", callback: "https://example.com/github/callback" });
  expect("error" in elsewhere && elsewhere.error.kind).toBe("invalid");
  const made = await created(l);
  expect(made.installUrl).toBe("https://github.com/apps/fleetd-on-devbox-2/installations/new");
  const me = await call(l, a, "github_connect", { code: "install-user-code", redirectUri: callback });
  expect(me.me).toMatchObject({ login: "sam-rivera", userId: 583231 });
  // A code GitHub sent to fleetd's own sign-in still needs its verifier.
  expect((await refusedWith(l, a, "github_connect", { code: "good-user-code", redirectUri: callback })).message).toContain("bad_refresh_token");
});

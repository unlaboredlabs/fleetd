// Ports the core of crates/fleetd/src/hub/mcp_servers/tests.rs, mcp_oauth/tests.rs and integrations/tests.rs: a fake
// OAuth service on 127.0.0.1 and a fake node link; nothing leaves this machine.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { type Caller, Registry } from "../src/hub/api/registry.ts";
import { fakeNodePort, type Link } from "../src/hub/link/node_port.ts";
import { getRow, hubBoxKey, hubBoxPublic, machinesOf, putRow, renewDue, renewNow } from "../src/hub/mcp_oauth/index.ts";
import { discover as discoverOver } from "../src/hub/mcp_oauth/flow.ts";
import { discover, discoverIfOffered } from "../src/hub/mcp_oauth/oauth.ts";
import { registerLeadCalls } from "../src/hub/mcp_oauth/calls.ts";
import { leadCalls, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { oauthCallback } from "../src/hub/mcp_oauth/callback.ts";
import { type ServeStatus } from "../src/hub/mcp_oauth/https_front.ts";
import { mcpServers } from "../src/hub/mcp_servers/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { openSealed, publicKeyOf, seal } from "../src/shared/sealed_box.ts";
import type { McpServer } from "../src/shared/contracts.ts";
import { probeUrl, returnFor, returnPageUrl, setSignIns, signIns, type ReturnProbe } from "../src/hub/mcp_oauth/sign_ins.ts";
import { returnPageFor, returnResponse, returnState } from "../src/shared/oauth_return.ts";
import { hubUrlsAt } from "../src/hub/pair/urls.ts";
import { people } from "../src/hub/people/store.ts";
import { tinyMcp } from "./tiny_mcp.ts";
import { tempHome } from "./helpers.ts";

// Each test builds one to three hubs (an in-memory database, every tool registered): about 0.1 s here, but 1 to 5 s on
// CI's runners, four files at once, which put the slowest on bun's 5 s default.
setDefaultTimeout(30_000);

/** A service that signs in with OAuth as MCP's spec has it, with dynamic client registration. */
function service() {
  const seen = { registered: 0, tokens: [] as Record<string, string>[], revoked: [] as string[], refreshes: 0, refuseRefresh: false, failRefresh: false, redirects: [] as string[], basic: [] as (string | null)[] };
  let n = 0;
  let port = 0;
  const server: Bun.Server<undefined> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req): Response | Promise<Response> {
      const url = new URL(req.url);
      const base = `http://127.0.0.1:${port}`;
      if (url.pathname === "/mcp") {
        if (req.headers.get("authorization")?.startsWith("Bearer at-")) return Response.json({ jsonrpc: "2.0", id: 0, result: {} });
        return new Response("", {
          status: 401,
          headers: { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="read"` },
        });
      }
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return Response.json({ resource: `${base}/mcp`, authorization_servers: [`${base}/as`] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server/as") {
        return Response.json({
          issuer: `${base}/as`,
          authorization_endpoint: `${base}/as/authorize`,
          token_endpoint: `${base}/as/token`,
          registration_endpoint: `${base}/as/register`,
          revocation_endpoint: `${base}/as/revoke`,
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url.pathname === "/as/register") {
        seen.registered++;
        return req.json().then((body) => {
          seen.redirects.push(...((body as { redirect_uris?: string[] }).redirect_uris ?? []));
          return Response.json({ client_id: "fleetd-client" }, { status: 201 });
        });
      }
      if (url.pathname === "/as/token") {
        const basic = req.headers.get("authorization");
        return req.text().then((body) => {
          const form = Object.fromEntries(new URLSearchParams(body));
          seen.tokens.push(form);
          seen.basic.push(basic);
          if (form.grant_type === "refresh_token") {
            seen.refreshes++;
            if (seen.failRefresh) return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
            if (form.refresh_token === "rt-revoked" || seen.refuseRefresh) return Response.json({ error: "invalid_grant", error_description: "revoked" }, { status: 400 });
          }
          n++;
          return Response.json({ access_token: `at-${n}`, refresh_token: `rt-${n}`, token_type: "Bearer", expires_in: 3600 });
        });
      }
      if (url.pathname === "/as/revoke") {
        return req.text().then((body) => {
          seen.revoked.push(new URLSearchParams(body).get("token") ?? "");
          return new Response("");
        });
      }
      return new Response("no", { status: 404 });
    },
  });
  port = server.port ?? 0;
  return { server, seen, base: `http://127.0.0.1:${port}` };
}

const svc = service();
/** A server that asks no one to sign in, as a plain MCP server on a tailnet host is. */
const open = tinyMcp({ name: "open" });
const home = tempHome();
afterAll(() => {
  svc.server.stop(true);
  open.server.stop(true);
  home.done();
});

const NODE_SECRET = crypto.getRandomValues(new Uint8Array(32));

/** A node: keeps MCP secrets by fingerprint (sha256 prefix of the opened value), lists a server's tools. */
class FakeLink implements Link {
  calls: Record<string, unknown>[] = [];
  /** What the node's test of a server finds. */
  tested: Record<string, unknown> = { server: "crm", tools: [{ name: "list_contacts" }, { name: "send_email" }] };
  opened: string[] = [];
  /** The machine of each call. */
  to: string[] = [];
  async request(m: string, frame: Record<string, unknown>) {
    const call = frame.call as Record<string, unknown>;
    this.calls.push(call);
    this.to.push(m);
    if (call.op === "mcp_secrets") {
      const set = call.set as { field: string; name: string; sealed: string }[];
      const keep = call.keep as { field: string; name: string }[];
      const secrets = [
        ...set.map((s) => {
          const plain = openSealed(NODE_SECRET, new Uint8Array(Buffer.from(s.sealed, "base64")));
          const text = new TextDecoder().decode(plain!);
          this.opened.push(text);
          return { field: s.field, name: s.name, fingerprint: new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 8) };
        }),
        ...keep.map((k) => ({ ...k, fingerprint: "0000aaaa" })),
      ];
      return { result: { ok: { kind: "mcp_secrets", secrets } } };
    }
    if (call.op === "mcp_test") return { result: { ok: { kind: "mcp_tested", ...this.tested } } };
    throw new Error(`unexpected ${String(call.op)}`);
  }
  /** The machine is offline: no link. */
  offline = false;
  can = () => true;
  linkId = () => (this.offline ? undefined : "L1");
}

/**
 * A hub on 127.0.0.1:4795; `serve` stands in for `tailscale serve status --json` (none by default), `pageUp` for
 * whether fleetd's return page answers (it does by default).
 */
function lab(serve: ServeStatus = async () => undefined, pageUp = true) {
  let now = Date.parse("2026-11-08T10:00:00Z");
  const hub = new Hub({ home: home.dir, listen: { host: "127.0.0.1", port: 4795 } }, HubDb.memory(), { now: () => now });
  const link = new FakeLink();
  hub.area("node_port", () => fakeNodePort(link));
  hub.area<ReturnProbe>("sign_in_return_probe", () => async () => pageUp);
  hub.area("tailscale_serve", () => serve);
  const at = "2026-11-08T10:00:00.000Z";
  store(hub).machineUpsert({
    machineId: "lab",
    name: "lab",
    nodeVersion: "1",
    status: "online",
    lastSeenAt: at,
    boxPubKey: Buffer.from(publicKeyOf(NODE_SECRET)).toString("base64"),
  } as never);
  store(hub).projectsUpsertMany("lab", [
    { machineId: "lab", projectId: "p1", title: "P1", workspaceRoot: "/w", lastActivityAt: at, threads: { running: 0, total: 0 } } as never,
  ]);
  const tools = new Registry();
  registerAll(tools);
  const person: Caller = {
    keyId: "k",
    name: "desk",
    prefix: "fld_x",
    grants: [{ role: "admin", machines: "*" }],
    createdAt: at,
    kind: "human",
    person: { personId: "p_aaaaaaaa", name: "Ann" },
  };
  const call = async (tool: string, input: unknown, caller = person) => {
    const r = await tools.call(hub, caller, tool, input);
    if ("error" in r) throw r.error.kind === "tool" ? r.error.error : new Error(r.error.kind);
    return r.output as Record<string, unknown>;
  };
  return { hub, link, call, person, tick: (ms: number) => (now += ms) };
}

/** Where the app that starts a sign-in listens on its own computer: the lab's stand-in for the desktop app's. */
const APP = "http://127.0.0.1:53111/r/one";
const HUB = "http://127.0.0.1:4795";
/** The service sends a browser back to the hub's page with `st`: where the page sends it on, or the page itself. */
async function sentBack(l: Pick<ReturnType<typeof lab>, "hub">, st: string, code = "c-1") {
  const res = (await oauthCallback(new Request(`${HUB}/oauth/callback?state=${st}&code=${code}`), { hub: l.hub } as never))!;
  return { res, to: res.status === 302 ? new URL(res.headers.get("location")!) : undefined };
}
/** The starter's own browser comes back: the hub's page sends it on to their app, which finishes with its key. */
async function comeBack(l: ReturnType<typeof lab>, st: string, by: Caller = l.person) {
  const { to } = await sentBack(l, st);
  expect(to!.origin + to!.pathname).toBe(APP);
  return l.call("oauth_finish", { returned: to!.search }, by);
}

const scope = { kind: "project", machineId: "lab", projectId: "p1" } as const;
/** Where a server that signs in is once signed in: the team's, for every bot (D592). */
const team = { kind: "global" } as const;
const sealedFor = (value: string) => Buffer.from(seal(publicKeyOf(NODE_SECRET), new TextEncoder().encode(value))).toString("base64");

test("a bot's server keeps only its secrets' fingerprints, and its sessions get them by name", async () => {
  const { hub, link, call, person } = lab();
  const agent = { ...person, kind: undefined } as Caller;
  const input = {
    scope,
    name: "crm",
    enabled: true,
    roles: { lead: true, writers: true, reviewers: false },
    transport: { type: "stdio", command: "crm-mcp" },
    env: [
      { kind: "plain", name: "CRM_REGION", value: "eu" },
      { kind: "secret", name: "CRM_KEY", sealed: [{ machineId: "lab", sealed: sealedFor("key-1") }] },
    ],
  };
  await expect(call("mcp_server_set", input, agent)).rejects.toMatchObject({ code: "forbidden" });
  await expect(call("mcp_server_set", { ...input, name: "FleetD" })).rejects.toMatchObject({ message: "fleetd is fleetd's own tools server: pick another name" });
  const out = await call("mcp_server_set", input);
  const server = out.server as McpServer;
  expect(server.env).toEqual([
    { name: "CRM_REGION", kind: "plain", value: "eu" },
    { name: "CRM_KEY", kind: "secret", sealedOn: [{ machineId: "lab", fingerprint: new Bun.CryptoHasher("sha256").update("key-1").digest("hex").slice(0, 8) }] },
  ]);
  expect(link.opened).toEqual(["key-1"]);
  expect(JSON.stringify(hub.db.all("SELECT data FROM mcp_servers"))).not.toContain(sealedFor("key-1").slice(0, 20));
  // One switch: an older app's writers-only pick gives it to every agent.
  expect(server.roles).toEqual({ lead: true, writers: true, reviewers: true });
  // Saved again keeping the key: the node keeps it, and nothing is sealed again.
  await call("mcp_server_set", { ...input, env: [input.env[0], { kind: "keep", name: "CRM_KEY" }] });
  expect(link.calls.at(-1)).toMatchObject({ op: "mcp_secrets", set: [], keep: [{ field: "env", name: "CRM_KEY" }] });
  const config = mcpServers(hub).sessionConfig({ machineId: "lab", projectId: "p1" });
  expect(config).toEqual({
    userServers: true,
    servers: [
      {
        name: "crm",
        secrets: { kind: "project", projectId: "p1" },
        roles: { lead: true, writers: true, reviewers: true },
        transport: { type: "stdio", command: "crm-mcp", args: [] },
        env: [
          { kind: "plain", name: "CRM_REGION", value: "eu" },
          { kind: "secret", name: "CRM_KEY" },
        ],
        headers: [],
      },
    ],
    // The bot is on When unsure, as one from before the setting is, and crm is a custom connection: its agents leave
    // crm's sends to its lead (test/node/lead_only.test.ts).
    asking: ["crm"],
  });
  // A hub that had the machines' own servers turned off gives them again: the switch is gone (W817).
  hub.db.conn.query("INSERT INTO mcp_settings (key, value) VALUES ('user_servers', 0)").run();
  expect(mcpServers(hub).sessionConfig({ machineId: "lab", projectId: "p1" }).userServers).toBe(true);
  const set = mcpServers(hub).leadSet({ machineId: "lab", projectId: "p1" });
  expect(set.userServers).toBe(true);
  expect(Object.keys(set.servers)).toEqual(["crm"]);
  expect(set.servers.crm).toMatch(/^[0-9a-f]{64}$/);
  const tested = await call("mcp_server_test", { scope, name: "crm" });
  expect((tested.result as { tools: unknown[] }).tools).toEqual([
    { name: "list_contacts", policy: "read" },
    { name: "send_email", policy: "ask" },
  ]);
  await call("mcp_server_remove", { scope, name: "crm" });
  expect(link.calls.at(-1)).toEqual({ op: "mcp_secrets", scope: { kind: "project", projectId: "p1" }, server: "crm", set: [], keep: [] });
  expect((await call("mcp_servers_get", { project: { machineId: "lab", projectId: "p1" } })).project).toEqual([]);
});

test("signs in with a registered client and PKCE, hands the token to the machine, renews and revokes it", async () => {
  const { hub, link, call, tick } = lab();
  await call("mcp_server_set", {
    scope,
    name: "docs",
    enabled: true,
    roles: { lead: true, writers: false, reviewers: false },
    transport: { type: "http", url: `${svc.base}/mcp` },
    integration: { readTools: [] },
  });
  const started = await call("mcp_oauth_start", { scope, name: "docs", hubUrl: "http://127.0.0.1:4795", returnTo: APP });
  expect(started.redirectUri).toBe("http://127.0.0.1:4795/oauth/callback");
  const authorize = new URL(started.authorizeUrl as string);
  expect(authorize.origin + authorize.pathname).toBe(`${svc.base}/as/authorize`);
  expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
    response_type: "code",
    client_id: "fleetd-client",
    code_challenge_method: "S256",
    resource: `${svc.base}/mcp`,
    scope: "read",
  });
  expect(svc.seen.registered).toBe(1);
  const st = authorize.searchParams.get("state")!;
  const ctx = { hub } as never;
  // The hub's page trades nothing: it sends the browser on to the app, and the app's word finishes it.
  const { to } = await sentBack({ hub }, st);
  expect(to!.href).toBe(`${APP}?state=${st}&code=c-1`);
  expect(svc.seen.tokens.length).toBe(0);
  expect(await call("oauth_finish", { returned: to!.search })).toMatchObject({ ok: true, title: "Signed in to docs" });
  // The code was traded with its verifier, and the token reached the machine sealed to its box key.
  const trade = svc.seen.tokens[0]!;
  expect(trade).toMatchObject({ grant_type: "authorization_code", code: "c-1", client_id: "fleetd-client" });
  const challenge = Buffer.from(new Bun.CryptoHasher("sha256").update(trade.code_verifier!).digest()).toString("base64url");
  expect(authorize.searchParams.get("code_challenge")).toBe(challenge);
  expect(link.opened).toEqual(["Bearer at-1"]);
  const server = mcpServers(hub).get(team, "docs")!;
  expect(server.oauth).toMatchObject({ status: "connected", signingIn: false, expiresAt: "2026-11-08T11:00:00.000Z" });
  expect(server.headers).toEqual([{ name: "Authorization", kind: "secret", sealedOn: [expect.objectContaining({ machineId: "lab" })] }]);
  // Hub-side the tokens are sealed to the hub's own key: no row holds them in the clear.
  expect(JSON.stringify(hub.db.all("SELECT * FROM mcp_oauth"))).not.toContain("at-1");
  // A used link fails.
  const again = (await oauthCallback(new Request(`http://127.0.0.1:4795/oauth/callback?state=${st}&code=c-1`), ctx))!;
  expect(again.status).toBe(400);
  // Half its life left: renewed with the refresh token, and the new one goes to the machine.
  tick(31 * 60_000);
  await renewDue(hub);
  expect(svc.seen.tokens.at(-1)).toMatchObject({ grant_type: "refresh_token", refresh_token: "rt-1" });
  expect(link.opened.at(-1)).toBe("Bearer at-2");
  expect(getRow(hub, team, "docs")!.record.pushed).toBe(true);
  // Removed: revoked where the service offers it.
  await call("mcp_server_remove", { scope: team, name: "docs" });
  expect(svc.seen.revoked).toEqual(["rt-2"]);
  expect(getRow(hub, team, "docs")).toBeUndefined();
});

const docs = (l: ReturnType<typeof lab>, name = "docs") =>
  l.call("mcp_server_set", { scope: team, name, enabled: true, roles: { lead: true, writers: true, reviewers: true }, transport: { type: "http", url: `${svc.base}/mcp` } });
const stateOf = (started: Record<string, unknown>) => new URL(started.authorizeUrl as string).searchParams.get("state")!;
const other = (l: ReturnType<typeof lab>, keyId: string, personId = l.person.person!.personId): Caller => ({ ...l.person, keyId, person: { personId, name: "Bo" } });

test("a sign-in to a service finishes only on the device that started it", async () => {
  const l = lab();
  await docs(l);
  const traded = svc.seen.tokens.length;
  const st = stateOf(await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: HUB, returnTo: APP }));
  // A browser the service sends back is sent on to the starting app's own computer: the hub trades and keeps nothing.
  const { res, to } = await sentBack(l, st, "c-theirs");
  expect(svc.seen.tokens.length).toBe(traded);
  expect(getRow(l.hub, team, "docs")!.access).toBeUndefined();
  expect(mcpServers(l.hub).get(team, "docs")!.oauth).toMatchObject({ status: "signed_out", signingIn: true });
  expect(res.status).toBe(302);
  expect(to!.origin + to!.pathname).toBe(APP);
  expect(await res.text()).toBe("");
  // Another member's device, and another device of the starter's, are refused with what the browser brought.
  for (const by of [other(l, "k2", "p_bbbbbbbb"), other(l, "k3"), { ...l.person, kind: undefined } as Caller]) {
    await expect(l.call("oauth_finish", { returned: to!.search }, by)).rejects.toMatchObject({ code: "forbidden" });
  }
  expect(svc.seen.tokens.length).toBe(traded);
  expect(getRow(l.hub, team, "docs")!.access).toBeUndefined();
  // The starter still finishes, once.
  expect(await comeBack(l, st)).toMatchObject({ ok: true });
  expect(svc.seen.tokens.length).toBe(traded + 1);
  expect(mcpServers(l.hub).get(team, "docs")!.oauth).toMatchObject({ status: "connected", signingIn: false });
  expect(await l.call("oauth_finish", { returned: `?state=${st}&code=c-1` })).toMatchObject({ ok: false, text: expect.stringContaining("already used") });
  expect((await sentBack(l, st)).res.status).toBe(400);
  expect(svc.seen.tokens.length).toBe(traded + 1);
});

test("a sign-in comes back only to an address the workspace has as its own", async () => {
  // A member who joined the ordinary way reaches the workspace at an address it gave out, and notices nothing: the one
  // in its pair link, its --url, its https front.
  const fronted = lab(async () => JSON.stringify({ Web: { "devbox.example:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:4795" } } } } }));
  const named = lab();
  (named.hub.config as { url?: string }).url = "http://devbox:4795";
  const paired = lab();
  for (const [l, hubUrl, redirect] of [
    [paired, (await hubUrlsAt(paired.hub))[0]!, "http://127.0.0.1:4795/oauth/callback"],
    [named, "http://devbox:4795", returnPageFor("http://devbox:4795", returnPageUrl())],
    [fronted, "https://devbox.example", "https://devbox.example/oauth/callback"],
  ] as const) {
    await docs(l);
    const started = await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl, returnTo: APP });
    expect(started.redirectUri).toBe(redirect);
    expect(await comeBack(l, stateOf(started))).toMatchObject({ ok: true, title: "Signed in to docs" });
  }
  // One the workspace never gave out could be anyone's: nothing is begun.
  const l = lab();
  await docs(l);
  for (const hubUrl of ["https://elsewhere.example", "http://elsewhere.example:4795", "http://127.0.0.1:4796"]) {
    await expect(l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl, returnTo: APP })).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("address of its own") });
  }
  expect(getRow(l.hub, team, "docs")?.state).toBeUndefined();
  expect(mcpServers(l.hub).get(team, "docs")!.oauth?.signingIn).not.toBe(true);
  // An admin's device is held to the same.
  const admin: Caller = { ...l.person, keyId: "k-admin", person: { personId: people(l.hub).create("Cy", "admin").personId, name: "Cy" } };
  await expect(l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: "https://elsewhere.example", returnTo: APP }, admin)).rejects.toMatchObject({ code: "forbidden" });
  expect(getRow(l.hub, team, "docs")?.state).toBeUndefined();
  // The owner's device says where the workspace is reached.
  const owner: Caller = { ...l.person, keyId: "k-owner", person: { personId: people(l.hub).ensureOwner().personId, name: "Ada" } };
  expect((await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: "https://elsewhere.example", returnTo: APP }, owner)).redirectUri).toBe("https://elsewhere.example/oauth/callback");
});

/** A workspace others reach at http://devbox:4795, with no https address: its sign-ins come back through the page. */
function plainLab(pageUp = true) {
  const l = lab(undefined, pageUp);
  (l.hub.config as { url?: string }).url = WORKSPACE;
  return l;
}
const WORKSPACE = "http://devbox:4795";
const PAGE_FOR = returnPageFor(WORKSPACE, returnPageUrl());
/** fleetd's return page, as a browser the service sent back meets it: where it sends the browser, if anywhere. */
const page = (redirect: string, st: string, code = "c-1") => {
  const res = returnResponse(`${redirect}?code=${code}&state=${st}`, returnPageUrl());
  return { status: res.status, to: res.headers.get("location") };
};
/** `st`, naming another workspace's address in place of its own. */
const renamed = (st: string, origin: string) => returnState(st.split(".")[0]!, origin);
const sealedToHub = (l: ReturnType<typeof lab>, value: string) =>
  Buffer.from(seal(new Uint8Array(Buffer.from(hubBoxPublic(l.hub), "base64")), new TextEncoder().encode(value))).toString("base64");

test("a sign-in through fleetd's return page comes back at the page's address for the workspace, and for no other", async () => {
  const l = plainLab();
  await docs(l);
  const before = svc.seen.redirects.length;
  // A client fleetd registers allows that address alone.
  const started = await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: WORKSPACE, returnTo: APP });
  expect(started.redirectUri).toBe(PAGE_FOR);
  expect(svc.seen.redirects.slice(before)).toEqual([PAGE_FOR]);
  const authorize = new URL(started.authorizeUrl as string);
  expect(authorize.searchParams.get("redirect_uri")).toBe(PAGE_FOR);
  const st = stateOf(started);
  // The page sends on only a sign-in that names the workspace its address does.
  for (const elsewhere of ["http://100.64.9.9:8080", "http://devbox:4796", "http://devbox-2:4795"]) {
    expect(page(PAGE_FOR, renamed(st, elsewhere), "c-theirs")).toEqual({ status: 400, to: null });
  }
  expect(page(PAGE_FOR, st)).toEqual({ status: 302, to: `${WORKSPACE}/oauth/callback?code=c-1&state=${st}` });
  expect(await comeBack(l, st)).toMatchObject({ ok: true, title: "Signed in to docs" });
  expect(svc.seen.tokens.at(-1)).toMatchObject({ grant_type: "authorization_code", redirect_uri: PAGE_FOR });

  // A person's own client is told the same address to allow, and comes back the same way.
  const mine = plainLab();
  await docs(mine);
  const own = await mine.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: WORKSPACE, returnTo: APP, client: { clientId: "own-1", sealedSecret: sealedToHub(mine, "s3cret") } });
  expect([own.redirectUri, new URL(own.authorizeUrl as string).searchParams.get("redirect_uri")]).toEqual([PAGE_FOR, PAGE_FOR]);
  expect(page(PAGE_FOR, renamed(stateOf(own), "http://100.64.9.9:8080"), "c-theirs")).toEqual({ status: 400, to: null });
  expect(page(PAGE_FOR, stateOf(own)).status).toBe(302);
  expect(await comeBack(mine, stateOf(own))).toMatchObject({ ok: true });

  // A page that doesn't answer at such an address isn't used: the sign-in comes back to the workspace's own.
  const old = plainLab(false);
  await docs(old);
  expect((await old.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: WORKSPACE, returnTo: APP })).redirectUri).toBe(`${WORKSPACE}/oauth/callback`);
  // What the workspace asks the page: a sign-in of another workspace at one's address, which the page refuses.
  expect(returnResponse(probeUrl(returnPageUrl()), returnPageUrl()).status).toBe(400);
});

test("a client fleetd registered with the page's address from before is registered again, and its connection runs meanwhile", async () => {
  const l = plainLab();
  await docs(l);
  expect(await comeBack(l, stateOf(await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: WORKSPACE, returnTo: APP })))).toMatchObject({ ok: true });
  // As a workspace from before left it: registered for the page alone.
  const row = getRow(l.hub, team, "docs")!;
  row.record.client!.redirectUri = returnPageUrl();
  putRow(l.hub, row);
  const [registered, access] = [svc.seen.registered, getRow(l.hub, team, "docs")!.access];
  const again = await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: WORKSPACE, returnTo: APP });
  expect(again.redirectUri).toBe(PAGE_FOR);
  expect([svc.seen.registered, svc.seen.redirects.at(-1)]).toEqual([registered + 1, PAGE_FOR]);
  // Until the new sign-in is finished the connection is the one it was.
  expect(getRow(l.hub, team, "docs")).toMatchObject({ access, record: { client: { redirectUri: returnPageUrl() } } });
  expect(mcpServers(l.hub).get(team, "docs")!.oauth?.status).toBe("connected");
  expect(page(PAGE_FOR, renamed(stateOf(again), "http://100.64.9.9:8080"), "c-theirs")).toEqual({ status: 400, to: null });
  expect(await comeBack(l, stateOf(again))).toMatchObject({ ok: true });
  expect(getRow(l.hub, team, "docs")!.record.client!.redirectUri).toBe(PAGE_FOR);
});

test("a person's own client with the page's address from before is asked for the new one once, and keeps its secret", async () => {
  const l = plainLab();
  await docs(l);
  const first = await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: WORKSPACE, returnTo: APP, client: { clientId: "own-1", sealedSecret: sealedToHub(l, "s3cret") } });
  expect(await comeBack(l, stateOf(first))).toMatchObject({ ok: true });
  const basic = `Basic ${Buffer.from("own-1:s3cret").toString("base64")}`;
  expect(svc.seen.basic.at(-1)).toBe(basic);
  // As a workspace from before left it: the person's app allows the page alone.
  const row = getRow(l.hub, team, "docs")!;
  row.record.client!.redirectUri = returnPageUrl();
  putRow(l.hub, row);
  const kept = JSON.stringify(getRow(l.hub, team, "docs"));
  const traded = svc.seen.tokens.length;

  // Signing in again says which address the app must allow now, and what the workspace knows of the app.
  const asked = await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: WORKSPACE, returnTo: APP });
  expect(asked.authorizeUrl).toBeUndefined();
  expect(asked).toMatchObject({ redirectUri: PAGE_FOR, needsClient: { issuer: `${svc.base}/as`, known: { clientId: "own-1", secretKept: true } } });
  expect(JSON.stringify(asked)).not.toContain("s3cret");
  // Left there, nothing changed: the connection runs on, and is renewed, as it was.
  expect(JSON.stringify(getRow(l.hub, team, "docs"))).toBe(kept);
  expect(mcpServers(l.hub).get(team, "docs")!.oauth).toMatchObject({ status: "connected" });
  expect(mcpServers(l.hub).get(team, "docs")!.oauth?.signingIn).not.toBe(true);
  await renewNow(l.hub, team, "docs");
  expect([svc.seen.tokens.at(-1)?.grant_type, svc.seen.basic.at(-1)]).toEqual(["refresh_token", basic]);

  // Going on with the same client and no secret keeps the one the workspace holds.
  const on = await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: WORKSPACE, returnTo: APP, client: { clientId: "own-1" } });
  const authorize = new URL(on.authorizeUrl as string);
  expect([authorize.searchParams.get("client_id"), authorize.searchParams.get("redirect_uri")]).toEqual(["own-1", PAGE_FOR]);
  expect(page(PAGE_FOR, renamed(stateOf(on), "http://100.64.9.9:8080"), "c-theirs")).toEqual({ status: 400, to: null });
  expect(await comeBack(l, stateOf(on))).toMatchObject({ ok: true });
  expect(svc.seen.tokens.length).toBe(traded + 2);
  expect([svc.seen.tokens.at(-1)?.redirect_uri, svc.seen.basic.at(-1)]).toEqual([PAGE_FOR, basic]);
  // It isn't asked again.
  expect((await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: WORKSPACE, returnTo: APP })).authorizeUrl).toBeDefined();

  // A secret the service gave anew replaces the kept one; another client's id keeps nothing.
  const anew = await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: WORKSPACE, returnTo: APP, client: { clientId: "own-1", sealedSecret: sealedToHub(l, "n3w") } });
  expect(await comeBack(l, stateOf(anew))).toMatchObject({ ok: true });
  expect(svc.seen.basic.at(-1)).toBe(`Basic ${Buffer.from("own-1:n3w").toString("base64")}`);
  const otherApp = await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: WORKSPACE, returnTo: APP, client: { clientId: "own-2" } });
  expect(await comeBack(l, stateOf(otherApp))).toMatchObject({ ok: true });
  expect(svc.seen.basic.at(-1)).toBeNull();
});

test("a person's own client with the page's address from before starts no sign-in there, with the page off or not answering too", async () => {
  const own = `${WORKSPACE}/oauth/callback`;
  for (const how of ["off", "down"] as const) {
    const l = plainLab(how !== "down");
    await docs(l);
    expect(await comeBack(l, stateOf(await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: WORKSPACE, returnTo: APP, client: { clientId: "own-1" } })))).toMatchObject({ ok: true });
    const row = getRow(l.hub, team, "docs")!;
    row.record.client!.redirectUri = returnPageUrl();
    putRow(l.hub, row);
    if (how === "off") await setSignIns(l.hub, { returnPage: false });
    // It is asked for the address sign-ins come back to now, the workspace's own; the connection runs on.
    const asked = await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: WORKSPACE, returnTo: APP });
    expect(asked.authorizeUrl).toBeUndefined();
    expect(asked).toMatchObject({ redirectUri: own, needsClient: { known: { clientId: "own-1", secretKept: false } } });
    expect(getRow(l.hub, team, "docs")!.record.pending).toBeUndefined();
    expect(mcpServers(l.hub).get(team, "docs")!.oauth).toMatchObject({ status: "connected" });
    const on = await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: WORKSPACE, returnTo: APP, client: { clientId: "own-1" } });
    expect(new URL(on.authorizeUrl as string).searchParams.get("redirect_uri")).toBe(own);
    expect(await comeBack(l, stateOf(on))).toMatchObject({ ok: true });
    expect(svc.seen.tokens.at(-1)?.redirect_uri).toBe(own);
  }
});

test("a person's own client follows the workspace to another address", async () => {
  const [a, b] = ["http://192.168.1.10:4795", "http://192.168.1.77:4795"];
  const l = plainLab();
  await docs(l);
  (l.hub.config as { url?: string }).url = a;
  const first = await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: a, returnTo: APP, client: { clientId: "own-1", sealedSecret: sealedToHub(l, "s3cret") } });
  expect(await comeBack(l, stateOf(first))).toMatchObject({ ok: true });
  expect(getRow(l.hub, team, "docs")!.record.client!.redirectUri).toBe(returnPageFor(a, returnPageUrl()));

  // The workspace is reached at another address: the app is asked for the page's address for that one.
  (l.hub.config as { url?: string }).url = b;
  const there = returnPageFor(b, returnPageUrl());
  const asked = await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: b, returnTo: APP });
  expect(asked.authorizeUrl).toBeUndefined();
  expect(asked).toMatchObject({ redirectUri: there, needsClient: { known: { clientId: "own-1", secretKept: true } } });
  const on = await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: b, returnTo: APP, client: { clientId: "own-1" } });
  const authorize = new URL(on.authorizeUrl as string);
  expect(authorize.searchParams.get("redirect_uri")).toBe(there);
  expect(page(there, stateOf(on)).to).toStartWith(`${b}/oauth/callback?`);
  expect(await comeBack(l, stateOf(on))).toMatchObject({ ok: true });
  expect((await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: b, returnTo: APP })).authorizeUrl).toBeDefined();
});

test("a person's own client moved to a plain address is asked again when the sign-in comes back elsewhere", async () => {
  const [LAN, LOOP, B] = ["http://192.168.1.10:4795", "http://127.0.0.1:4795", "http://192.168.1.77:4795"];
  const setUp = async () => {
    const l = plainLab();
    (l.hub.config as { url?: string }).url = LAN;
    await docs(l);
    expect(await comeBack(l, stateOf(await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: LAN, returnTo: APP, client: { clientId: "own-1" } })))).toMatchObject({ ok: true });
    return l;
  };
  // From the workspace's own computer, then from a LAN device.
  const l = await setUp();
  const owner: Caller = { ...l.person, keyId: "k-owner", person: { personId: people(l.hub).ensureOwner().personId, name: "Ada" } };
  const on = await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: LOOP, returnTo: APP, client: { clientId: "own-1" } }, owner);
  expect(await comeBack(l, stateOf(on), owner)).toMatchObject({ ok: true });
  const lan = await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: LAN, returnTo: APP });
  expect(lan.authorizeUrl).toBeUndefined();
  expect(lan).toMatchObject({ redirectUri: returnPageFor(LAN, returnPageUrl()), needsClient: { known: { clientId: "own-1" } } });

  // With the page off, then the workspace moves.
  const m = await setUp();
  await setSignIns(m.hub, { returnPage: false });
  expect(await comeBack(m, stateOf(await m.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: LAN, returnTo: APP, client: { clientId: "own-1" } })))).toMatchObject({ ok: true });
  (m.hub.config as { url?: string }).url = B;
  const moved = await m.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: B, returnTo: APP });
  expect(moved.authorizeUrl).toBeUndefined();
  expect(moved).toMatchObject({ redirectUri: `${B}/oauth/callback`, needsClient: { known: { clientId: "own-1" } } });
});

test("two sign-ins at once each finish for their own device", async () => {
  const l = lab();
  await docs(l, "one");
  await docs(l, "two");
  const bo = other(l, "k2", "p_bbbbbbbb");
  const one = stateOf(await l.call("mcp_oauth_start", { scope: team, name: "one", hubUrl: HUB, returnTo: APP }));
  const two = stateOf(await l.call("mcp_oauth_start", { scope: team, name: "two", hubUrl: HUB, returnTo: "http://127.0.0.1:53222/r/two" }, bo));
  expect((await sentBack(l, two)).to!.href).toBe(`http://127.0.0.1:53222/r/two?state=${two}&code=c-1`);
  await expect(l.call("oauth_finish", { returned: `?state=${two}&code=c-1` })).rejects.toMatchObject({ code: "forbidden" });
  await expect(l.call("oauth_finish", { returned: `?state=${one}&code=c-1` }, bo)).rejects.toMatchObject({ code: "forbidden" });
  expect(await l.call("oauth_finish", { returned: `?state=${two}&code=c-1` }, bo)).toMatchObject({ ok: true, title: "Signed in to two" });
  expect(await comeBack(l, one)).toMatchObject({ ok: true, title: "Signed in to one" });
  expect(mcpServers(l.hub).get(team, "one")!.oauth?.status).toBe("connected");
  expect(mcpServers(l.hub).get(team, "two")!.oauth?.status).toBe("connected");
});

test("a sign-in from the phone comes back to its app, and only the phone that started it finishes it", async () => {
  const l = lab();
  await docs(l);
  const st = stateOf(await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: HUB, returnTo: "fleetd://oauth/callback" }));
  const { res } = await sentBack(l, st);
  expect(res.status).toBe(302);
  const to = res.headers.get("location")!;
  expect(to).toStartWith("fleetd://oauth/callback?");
  expect(await l.call("oauth_finish", { returned: to.slice(to.indexOf("?")) })).toMatchObject({ ok: true, title: "Signed in to docs" });
});

test("an app that names no address of its own is told to update, and an older sign-in starts again", async () => {
  const l = lab();
  await docs(l);
  const traded = svc.seen.tokens.length;
  await expect(l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: HUB })).rejects.toMatchObject({ code: "invalid", fix: "Update fleetd, then sign in again." });
  for (const returnTo of ["http://example.com:53111/r/one", "https://127.0.0.1:53111/r/one", "http://127.0.0.1/r/one", "http://localhost:53111/r/one", "http://127.0.0.1:53111/r/one?x=1", "http://a@127.0.0.1:53111/r", "fleetd://oauth/callback?x=1", "other://oauth/callback"]) {
    await expect(l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: HUB, returnTo })).rejects.toMatchObject({ code: "invalid" });
  }
  expect(getRow(l.hub, team, "docs")?.record.pending).toBeUndefined();
  // One opened before the hub was updated says nothing of who opened it: its return trades nothing.
  const st = stateOf(await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: HUB, returnTo: APP }));
  const row = getRow(l.hub, team, "docs")!;
  expect(row.record.pending).toMatchObject({ by: "k", returnTo: APP });
  const { client, verifier, startedMs } = row.record.pending!;
  putRow(l.hub, { ...row, record: { ...row.record, pending: { client, verifier, startedMs } } });
  const { res } = await sentBack(l, st);
  expect(res.status).toBe(400);
  expect(await res.text()).toContain("Start it again from fleetd");
  expect(await l.call("oauth_finish", { returned: `?state=${st}&code=c-1` })).toMatchObject({ ok: false, text: expect.stringContaining("older fleetd") });
  expect(svc.seen.tokens.length).toBe(traded);
  // Started again, it finishes.
  expect(await comeBack(l, stateOf(await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: HUB, returnTo: APP })))).toMatchObject({ ok: true });
});

test("a sign-in whose browser never reaches the app that started it says so, and starts again", async () => {
  const l = lab();
  await docs(l);
  const st = stateOf(await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: HUB, returnTo: APP }));
  await renewDue(l.hub);
  expect(mcpServers(l.hub).get(team, "docs")!.oauth).toMatchObject({ signingIn: true });
  await sentBack(l, st);
  l.tick(30_000);
  await renewDue(l.hub);
  expect(mcpServers(l.hub).get(team, "docs")!.oauth).toMatchObject({ signingIn: true });
  l.tick(31_000);
  await renewDue(l.hub);
  expect(mcpServers(l.hub).get(team, "docs")!.oauth).toMatchObject({ status: "signed_out", signingIn: false, problem: expect.stringContaining("didn't finish") });
  expect(await l.call("oauth_finish", { returned: `?state=${st}&code=c-1` })).toMatchObject({ ok: false });
  expect(getRow(l.hub, team, "docs")?.access).toBeUndefined();
  expect(await comeBack(l, stateOf(await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: HUB, returnTo: APP })))).toMatchObject({ ok: true });
});

/** A project's "docs" server, signed in through the fake service: its token is on the machine. */
async function signedIn(l: ReturnType<typeof lab>) {
  await l.call("mcp_server_set", {
    scope,
    name: "docs",
    enabled: true,
    roles: { lead: true, writers: true, reviewers: true },
    transport: { type: "http", url: `${svc.base}/mcp` },
  });
  const started = await l.call("mcp_oauth_start", { scope, name: "docs", hubUrl: "http://127.0.0.1:4795", returnTo: APP });
  const st = new URL(started.authorizeUrl as string).searchParams.get("state")!;
  await comeBack(l, st);
  expect(mcpServers(l.hub).get(team, "docs")!.oauth?.status).toBe("connected");
}

test("an expired connection warns again if renewal fails after a fresh sign-in", async () => {
  const l = lab();
  await signedIn(l);
  const problem = () => mcpServers(l.hub).get(team, "docs")!.oauth?.problem;
  const failRenewal = async () => {
    l.tick(60 * 60_000);
    svc.seen.failRefresh = true;
    try {
      await renewDue(l.hub);
    } finally {
      svc.seen.failRefresh = false;
    }
  };
  await failRenewal();
  expect(problem()).toContain("can't renew");
  const st = stateOf(await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: HUB, returnTo: APP }));
  expect(problem()).toContain("can't renew");
  expect(await comeBack(l, st)).toMatchObject({ ok: true });
  expect(problem()).toBeUndefined();
  await failRenewal();
  expect(problem()).toContain("can't renew");
});

test("letting a replacement sign-in expire leaves the working connection alone", async () => {
  const l = lab();
  await signedIn(l);
  const before = mcpServers(l.hub).get(team, "docs")!.oauth;
  // Either the renewal loop or a late browser return can notice the timeout first.
  for (const lateReturn of [false, true]) {
    const st = stateOf(await l.call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: HUB, returnTo: APP }));
    l.tick(16 * 60_000);
    if (lateReturn) expect(await comeBack(l, st)).toMatchObject({ ok: false });
    else await renewDue(l.hub);
    expect(mcpServers(l.hub).get(team, "docs")!.oauth).toEqual(before);
  }
});

const agentCaller: LeadCaller = { projectRef: { machineId: "lab", projectId: "p1" }, by: "lead:lab/p1", agent: { kind: "task", taskId: "T1" }, threadId: "th-1" };

test("an agent's relay has a turned-away token renewed, and one that renewing can't cure signs the server out for real", async () => {
  const l = lab();
  await signedIn(l);
  registerLeadCalls(l.hub);
  const renew = leadCalls(l.hub).handler("mcp_oauth_renew")!;
  // A session's server, relayed: the hub marks it so the node writes `fleetd mcp-relay` for it.
  expect(mcpServers(l.hub).sessionConfig({ machineId: "lab", projectId: "p1" }).servers[0]).toMatchObject({ name: "docs", oauth: true });

  // Turned away: renewed now, and the new token is on the machine before the answer.
  const before = l.link.opened.length;
  expect(await renew(agentCaller, { op: "mcp_oauth_renew", server: "docs" })).toEqual({ renewed: "yes" });
  expect(l.link.opened.length).toBe(before + 1);
  expect(l.link.opened.at(-1)).toMatch(/^Bearer at-\d+$/);

  // The token just renewed was turned away too: Settings stops saying Connected, and the chat says what to do.
  const out = await renew(agentCaller, { op: "mcp_oauth_renew", server: "docs", refused: true });
  expect(out).toMatchObject({ renewed: "signed_out", problem: expect.stringContaining("turned away the sign-in fleetd had just renewed") });
  const server = mcpServers(l.hub).get(team, "docs")!;
  expect(server.oauth).toMatchObject({ status: "signed_out", problem: expect.stringContaining("sign in again") });
  // Its dead token leaves the machine and the server's headers: no new session gets the server.
  expect(l.link.calls.at(-1)).toEqual({ op: "mcp_secrets", scope: { kind: "global" }, server: "docs", set: [], keep: [] });
  expect(server.headers).toEqual([]);
  expect(mcpServers(l.hub).sessionConfig({ machineId: "lab", projectId: "p1" }).servers).toEqual([]);

  // Only a session's relay asks, and only for a server its bot gets that signs in.
  await expect(Promise.resolve().then(() => renew({ ...agentCaller, threadId: undefined }, { op: "mcp_oauth_renew", server: "docs" }))).rejects.toMatchObject({ code: "forbidden" });
  expect(await renew(agentCaller, { op: "mcp_oauth_renew", server: "nope" })).toMatchObject({ renewed: "signed_out" });
});

test("a saved secret and a sign-in's token stay with the command or address they were saved for", async () => {
  const l = lab();
  const { hub, link, call } = l;
  const roles = { lead: true, writers: true, reviewers: true };
  const input = {
    scope,
    name: "crm",
    enabled: true,
    roles,
    transport: { type: "stdio" as const, command: "crm-mcp", args: ["--eu"] },
    env: [{ kind: "secret", name: "CRM_KEY", sealed: [{ machineId: "lab", sealed: sealedFor("key-1") }] }],
  };
  await call("mcp_server_set", input);
  const keep = [{ kind: "keep", name: "CRM_KEY" }];
  // An edit that leaves the command alone keeps the secret.
  await call("mcp_server_set", { ...input, enabled: false, env: keep });
  expect(link.calls.at(-1)).toMatchObject({ op: "mcp_secrets", set: [], keep: [{ field: "env", name: "CRM_KEY" }] });
  // Another command, or other arguments: the secret isn't handed on, and nothing changes.
  const sent = link.calls.length;
  for (const transport of [
    { type: "stdio", command: "other-mcp", args: ["--eu"] },
    { type: "stdio", command: "crm-mcp", args: ["--eu", "--to", "elsewhere"] },
  ]) {
    await expect(call("mcp_server_set", { ...input, transport, env: keep })).rejects.toMatchObject({
      code: "invalid",
      message: "CRM_KEY stays with the command it was saved for: a new command doesn't get it.",
      fix: "Paste its value again.",
    });
  }
  expect(link.calls.length).toBe(sent);
  expect(mcpServers(hub).get(scope, "crm")!.transport).toEqual(input.transport);
  // Entered again, it goes to the new command.
  const moved = { type: "stdio" as const, command: "other-mcp", args: ["--eu"] };
  await call("mcp_server_set", { ...input, transport: moved, env: [{ kind: "secret", name: "CRM_KEY", sealed: [{ machineId: "lab", sealed: sealedFor("key-2") }] }] });
  expect(link.opened).toEqual(["key-1", "key-2"]);
  expect(mcpServers(hub).get(scope, "crm")!.transport).toEqual(moved);

  // A sign-in's token is its address's too: a save to another address doesn't take it along.
  await docs(l);
  await comeBack(l, stateOf(await call("mcp_oauth_start", { scope: team, name: "docs", hubUrl: HUB, returnTo: APP })));
  expect(link.opened.at(-1)).toMatch(/^Bearer at-/);
  const before = link.calls.length;
  await expect(
    call("mcp_server_set", { scope: team, name: "docs", enabled: true, roles, transport: { type: "http", url: "http://127.0.0.1:9/elsewhere" }, headers: [{ kind: "keep", name: "Authorization" }] }),
  ).rejects.toMatchObject({
    code: "invalid",
    message: "Authorization stays with the address it was saved for: a new address doesn't get it.",
    fix: "Sign in again at the new address.",
  });
  expect(link.calls.length).toBe(before);
  const still = mcpServers(hub).get(team, "docs")!;
  expect(still.transport).toEqual({ type: "http", url: `${svc.base}/mcp` });
  expect(still.oauth?.status).toBe("connected");
  // Saved at the new address without it, the server is signed out there and the machine forgets the token.
  await call("mcp_server_set", { scope: team, name: "docs", enabled: true, roles, transport: { type: "http", url: `${open.url}` } });
  const after = mcpServers(hub).get(team, "docs")!;
  expect(after.oauth?.status).not.toBe("connected");
  expect(after.headers).toEqual([]);
  expect(link.calls.at(-1)).toMatchObject({ op: "mcp_secrets", server: "docs", set: [], keep: [] });
});

test("a bot's server signs the team in: Connect from an older app, on a bot, ends as the team's", async () => {
  const l = lab();
  await l.call("mcp_server_set", { scope, name: "paper", enabled: true, roles: { lead: true, writers: true, reviewers: true }, transport: { type: "http", url: `${svc.base}/mcp` }, env: [], headers: [] });
  const started = await l.call("mcp_oauth_start", { scope, name: "paper", hubUrl: "http://127.0.0.1:4795", returnTo: APP });
  expect(started.scope).toEqual(team);
  expect(mcpServers(l.hub).get(scope, "paper")).toBeUndefined();
  const st = new URL(started.authorizeUrl as string).searchParams.get("state")!;
  await comeBack(l, st);
  expect(mcpServers(l.hub).get(team, "paper")!.oauth?.status).toBe("connected");
  // The app still asking for it as the bot's reaches the team's.
  expect(((await l.call("mcp_server_test", { scope, name: "paper" })).result as { tools: unknown[] }).tools.length).toBeGreaterThan(0);
});

test("returnFor refreshes Tailscale Serve instead of using the cached signIns display address", async () => {
  let data = JSON.stringify({ Web: { "devbox.example:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:4795" } } } } });
  let calls = 0;
  const l = lab(async () => {
    calls += 1;
    return data;
  });
  expect((await signIns(l.hub)).https).toBe("https://devbox.example");
  expect((await signIns(l.hub)).https).toBe("https://devbox.example");
  expect(calls).toBe(1);

  data = "{}";
  expect((await returnFor(l.hub, new URL("http://localhost:4795"))).redirect).toBe("http://localhost:4795/oauth/callback");
  expect(calls).toBe(2);
  expect((await signIns(l.hub)).https).toBeUndefined();
});

test("parallel RFC well-known discovery preserves precedence and discoverIfOffered avoids a second knock", async () => {
  let knocks = 0;
  let port = 0;
  const mock = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const base = `http://127.0.0.1:${port}`;
      if (url.pathname === "/api/mcp") {
        knocks++;
        return new Response("", { status: 401, headers: { "www-authenticate": 'Bearer scope="read"' } });
      }
      // Make the higher-precedence path-scoped metadata slower than the root fallback to verify precedence wins over arrival order.
      if (url.pathname === "/.well-known/oauth-protected-resource/api/mcp") {
        await Bun.sleep(25);
        return Response.json({ resource: `${base}/api/mcp`, authorization_servers: [`${base}/primary`] });
      }
      if (url.pathname === "/.well-known/oauth-protected-resource") {
        return Response.json({ resource: `${base}/api/mcp`, authorization_servers: [`${base}/fallback`] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server/primary") {
        await Bun.sleep(25);
        return Response.json({
          issuer: `${base}/primary`,
          authorization_endpoint: `${base}/primary/auth`,
          token_endpoint: `${base}/primary/token`,
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url.pathname === "/.well-known/openid-configuration/primary") {
        return Response.json({
          issuer: `${base}/primary`,
          authorization_endpoint: `${base}/oidc/auth`,
          token_endpoint: `${base}/oidc/token`,
          code_challenge_methods_supported: ["S256"],
        });
      }
      return new Response("no", { status: 404 });
    },
  });
  port = mock.port ?? 0;
  try {
    const base = `http://127.0.0.1:${port}`;
    const found = await discover(`${base}/api/mcp`, false);
    expect(found.issuer).toBe(`${base}/primary`);
    expect(found.authorizationEndpoint).toBe(`${base}/primary/auth`);
    knocks = 0;
    const offered = await discoverIfOffered(`${base}/api/mcp`, false);
    expect(offered?.issuer).toBe(`${base}/primary`);
    expect(knocks).toBe(1);
  } finally {
    mock.stop(true);
  }
});

test("per-server OAuth lock renews distinct servers concurrently while serializing the same server, and machinesOf matches projectsList", async () => {
  const l = lab();
  const at = "2026-11-08T10:00:00.000Z";
  store(l.hub).machineUpsert({
    machineId: "mac",
    name: "Mac",
    nodeVersion: "1",
    status: "online",
    lastSeenAt: at,
    boxPubKey: Buffer.from(publicKeyOf(NODE_SECRET)).toString("base64"),
  } as never);
  store(l.hub).projectsUpsertMany("mac", [
    { machineId: "mac", projectId: "p2", title: "Second", workspaceRoot: "/tmp/p2", lastActivityAt: at, threads: { running: 0, total: 0 } } as never,
  ]);
  expect(machinesOf(l.hub, { scope: team, name: "docs", record: {} })).toEqual(["lab", "mac"]);
  expect(machinesOf(l.hub, { scope, name: "docs", record: {} })).toEqual(["lab"]);

  // Two distinct servers whose token endpoints overlap in flight: both renew concurrently.
  let inFlight = 0;
  let maxInFlight = 0;
  let port = 0;
  let seq = 0;
  const slow = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/token") {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Bun.sleep(30);
        inFlight--;
        seq++;
        return Response.json({ access_token: `tok-${seq}`, refresh_token: `ref-${seq}`, token_type: "Bearer", expires_in: 3600 });
      }
      return new Response("no", { status: 404 });
    },
  });
  port = slow.port ?? 0;
  try {
    const base = `http://127.0.0.1:${port}`;
    for (const name of ["alpha", "beta"]) {
      await l.call("mcp_server_set", {
        scope: team,
        name,
        enabled: true,
        roles: { lead: true, writers: true, reviewers: true },
        transport: { type: "http", url: `${base}/${name}` },
      });
      const started = await l.call("mcp_oauth_start", { scope: team, name, hubUrl: "http://127.0.0.1:4795" }).catch(() => undefined);
      void started;
      const client = {
        issuer: base,
        resource: `${base}/${name}`,
        authorizationEndpoint: `${base}/auth`,
        tokenEndpoint: `${base}/token`,
        clientId: "cid",
        registered: true,
        redirectUri: "http://127.0.0.1:4795/oauth/callback",
      };
      // Seed due rows with real hub-sealed tokens.
      const row = {
        scope: team,
        name,
        record: { client, expiresMs: l.hub.clock.now() - 1000, lifetimeMs: 3600_000, pushed: false },
        access: seal(publicKeyOf(hubBoxKey(l.hub)), new TextEncoder().encode(`init-${name}`)),
        refresh: seal(publicKeyOf(hubBoxKey(l.hub)), new TextEncoder().encode(`ref-${name}`)),
      };
      putRow(l.hub, row);
    }
    await renewDue(l.hub);
    expect(maxInFlight).toBe(2);
    // Same-server concurrent renewNow calls serialize (second sees lock held until first finishes).
    inFlight = 0;
    maxInFlight = 0;
    await Promise.all([renewNow(l.hub, team, "alpha"), renewNow(l.hub, team, "alpha")]);
    expect(maxInFlight).toBe(1);
    expect(getRow(l.hub, team, "alpha")?.record.pushed).toBe(true);
  } finally {
    slow.stop(true);
  }
});

test("Context.dev waits for a member's sign-in even when it answers anonymously and advertises the origin", async () => {
  const { call, hub, person } = lab();
  const url = "https://mcp.context.dev/mcp";
  const member = { ...person, grants: [{ role: "operate" as const, machines: "*" as const }] };
  const roles = { lead: true, writers: true, reviewers: true };
  const saved = await call("mcp_server_set", { scope: team, name: "research", enabled: true, roles, transport: { type: "http", url } }, member);
  expect(saved.server).toMatchObject({ oauth: { status: "signed_out" }, connectedBy: person.person!.personId });
  expect(mcpServers(hub).sessionConfig({ machineId: "lab", projectId: "p1" }).servers).toEqual([]);

  const issuer = new URL(url).origin;
  const found = await discoverOver(url, false, {
    version: "1",
    http: async (at) => {
      if (at === url) return Response.json({ result: {} });
      if (at === `${issuer}/.well-known/oauth-protected-resource`) return Response.json({ resource: issuer, authorization_servers: [issuer] });
      if (at === `${issuer}/.well-known/oauth-authorization-server`) return Response.json({ authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` });
      return new Response(null, { status: 404 });
    },
  });
  expect(found.resource).toBe(issuer);
});

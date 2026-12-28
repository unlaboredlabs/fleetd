// Share links over the real link and two instances, on a stand-in preview domain: a dev server on the machine `m1`
// (linked to instance two), shared by its agent, opened by a member through the web app's sign-in on instance one,
// its pages and its hot reload's WebSocket carried over the machine's dial-back, which lands on either instance.
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { connect, type Socket } from "node:net";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { sign } from "fleetd/hub/share_links/cookie";
import type { Instance } from "../../src/instance.ts";
import * as plugs from "../../src/plugs.ts";
import { LEAD_CALLS } from "../../src/share_links/area.ts";
import { AREAS, BASE_DOMAIN, database, instance, key, project, type TestDb, stopCluster } from "../harness.ts";
import { standIn } from "../stand_in.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";

const PREVIEW = "preview.test";
const caller: LeadCaller = { projectRef: { machineId: "m1", projectId: "p1" }, by: "lead:m1/p1", agent: { kind: "task", taskId: "T1" }, threadId: "th1", via: "m1" };

let db: TestDb;
let one: Instance;
let two: Instance;
let t: TestTeam;
let node: FakeNode;
let dev: ReturnType<typeof Bun.serve>;
let name = "";
/** Which instance the machine dials back to: the visitor's own, or the other one. */
let dialTo = () => two.httpPort;
/** Each dial the node got: its port, and whether it was refused. */
const dialed: { port: number; refused: boolean; thread?: unknown }[] = [];
/** The port a dial refuses as a machine whose dev server is down does. */
let refusing = 0;

const PERSON = "P-ada";
let sessionCookie = "";
/** The browsers signed in to the web app, by the cookie each sends. */
const browsers = new Map<string, plugs.BrowserSession>();
/** The workspaces the service lets nothing of in (`Area.admit`). */
const suspended = new Set<string>();
const SUSPENDED = { status: 403, code: "forbidden", message: "This workspace is suspended.", fix: "Write to support." } as const;

/** The node's side of `preview_dial`, as fleetd's node does it: its socket to the workspace, piped to the port. */
async function answerDials(): Promise<void> {
  const seen = new Set<unknown>();
  for (;;) {
    let f: Frame;
    try {
      f = await node.next((x) => x.t === "preview_dial" && !seen.has(x.token), 600_000);
    } catch {
      return;
    }
    seen.add(f.token);
    const port = f.port as number;
    const url = `http://127.0.0.1:${dialTo()}/preview/${f.token as string}`;
    const headers = { Host: `${t.name}.${BASE_DOMAIN}` };
    if (port === refusing) {
      dialed.push({ port, refused: true, thread: f.thread });
      await fetch(`${url}?refused=1`, { headers });
      continue;
    }
    dialed.push({ port, refused: false, thread: f.thread });
    const ws = new WebSocket(url.replace("http:", "ws:"), { headers } as never);
    ws.binaryType = "arraybuffer";
    const tcp: Socket = connect(port, "127.0.0.1");
    const early: Buffer[] = [];
    ws.onmessage = (m) => {
      const b = Buffer.from(m.data as ArrayBuffer);
      if (tcp.readyState === "open") tcp.write(b);
      else early.push(b);
    };
    tcp.on("connect", () => {
      for (const b of early.splice(0)) tcp.write(b);
    });
    tcp.on("data", (b) => ws.readyState === 1 && ws.send(b));
    tcp.on("close", () => ws.close());
    ws.onclose = () => tcp.destroy();
  }
}

const visit = (port: number, path = "/", headers: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${port}${path}`, { headers: { Host: `${name}.${PREVIEW}`, ...headers }, redirect: "manual" });
const app = (port: number, path: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}${path}`, { headers: { Host: `app.${BASE_DOMAIN}`, ...headers }, redirect: "manual" });

/** A browser signed in to the web app as a person with a device key in `teamId`: its session cookie. */
async function signedIn(teamId: string, person: string, email: string): Promise<string> {
  await key(db, teamId, `web-${person}`, { role: "operate", human: true, person });
  const [k] = await db.admin<{ key_id: string }[]>`select key_id from agent_keys where team_id = ${teamId} and name = ${`web-${person}`}`;
  const cookie = `browser=${person}`;
  browsers.set(cookie, { email, keys: [{ team: teamId, keyId: k!.key_id }], keyIn: () => "" });
  return cookie;
}

/** The link's cookie, from a code the web app's way in minted for the signed-in person. */
async function previewCookie(port = two.httpPort): Promise<string> {
  const back = await app(one.httpPort, `/preview/${name}?to=%2F`, { cookie: sessionCookie });
  expect(back.status).toBe(302);
  const enter = new URL(back.headers.get("location") as string);
  expect(enter.host).toBe(`${name}.${PREVIEW}`);
  const set = await visit(port, enter.pathname + enter.search);
  expect(set.status).toBe(302);
  expect(set.headers.get("location")).toBe("/");
  const cookie = set.headers.get("set-cookie") as string;
  expect(cookie).toMatch(/^__Host-fleetd_preview=.+; Max-Age=3600; Path=\/; Secure; HttpOnly; SameSite=Lax$/);
  return cookie.split(";")[0] as string;
}

beforeAll(async () => {
  standIn(plugs, "browserSession", async (_service, request) => browsers.get(request.headers.get("cookie") ?? ""));
  db = await database();
  const config = { previewDomain: PREVIEW };
  const areas = [...AREAS, { name: "suspended", admit: (_service: unknown, team: string) => (suspended.has(team) ? SUSPENDED : undefined) }];
  one = await instance(db, "one", { clock, config, areas });
  two = await instance(db, "two", { clock, config, areas });
  clock.at = NOW;
  t = await fresh(db, "sl", [one.httpPort, two.httpPort], one);
  node = new FakeNode(t.at(1).link, { machineId: "m1", enrollToken: await t.code("m1"), capabilities: [] });
  await until(async () => (await t.machine("m1"))?.status === "online", "m1 online");
  await project(db, t.id, "m1", "p1");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${t.id}, ${PERSON}, 'Ada', 'admin', 0)`;
  sessionCookie = await signedIn(t.id, PERSON, "ada@example.com");
  // A dev server as Vite is one: a page, a module, and its hot reload's socket under the `vite-hmr` subprotocol.
  dev = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname === "/hmr") {
        return server.upgrade(request, { headers: { "sec-websocket-protocol": "vite-hmr" }, data: undefined }) ? undefined : new Response("no", { status: 400 });
      }
      if (url.pathname === "/echo" && request.method === "POST") return new Response(request.body);
      return new Response(`<h1>dev ${url.pathname}</h1> host=${request.headers.get("host")} cookie=${request.headers.get("cookie") ?? ""}`, { headers: { "content-type": "text/html" } });
    },
    websocket: {
      open: (ws) => void ws.send(JSON.stringify({ type: "connected" })),
      message: (ws, m) => void ws.send(`echo ${m}`),
    },
  });
  void answerDials();
  const made = (await LEAD_CALLS.share_port(one.service, t.id, caller, { op: "share_port", port: dev.port, label: "The app" })) as { link: { name: string } };
  name = made.link.name;
});
afterAll(async () => {
  mock.restore();
  node.close();
  dev.stop(true);
  await t.stop();
  await stopCluster(db, one, two);
});

test("a signed-out visitor is sent to sign in, then back with a one-time code that becomes the link's own cookie", async () => {
  const first = await visit(one.httpPort, "/page?x=1", { "sec-fetch-mode": "navigate" });
  expect(first.status).toBe(302);
  expect(first.headers.get("location")).toBe(`https://app.${BASE_DOMAIN}/preview/${name}?to=${encodeURIComponent("/page?x=1")}`);
  // The web app's way in, signed out: its sign-in, which comes back here.
  const out = await app(one.httpPort, `/preview/${name}?to=%2F`);
  expect(out.status).toBe(302);
  expect(out.headers.get("location")).toBe(`/web/sign-in?return=${encodeURIComponent(`/preview/${name}?to=%2F`)}`);
  // Arriving from another site (the link's own host, a mail, the sign-in service's way back), a browser leaves the
  // Strict session cookie off: the page loads itself again from the web app's own, which carries it, rather than
  // sending a signed-in person through sign-in again and again.
  const crossSite = await app(one.httpPort, `/preview/${name}?to=%2F`, { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" });
  expect(crossSite.status).toBe(200);
  const html = await crossSite.text();
  expect(html).toContain(`<meta http-equiv="refresh" content="0;url=/preview/${name}?to=%2F">`);
  expect(crossSite.headers.get("content-security-policy")).toContain("default-src 'none'");
  // Loaded from its own page and still with no session: signed out, so the sign-in.
  const own = await app(one.httpPort, `/preview/${name}?to=%2F`, { "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate" });
  expect(own.headers.get("location")).toBe(`/web/sign-in?return=${encodeURIComponent(`/preview/${name}?to=%2F`)}`);
  // Signed in: a code, used once.
  expect((await app(one.httpPort, `/preview/${name}?to=%2F`, { cookie: sessionCookie, "sec-fetch-site": "cross-site" })).headers.get("location")).toContain("/.fleetd/preview?code=");
  const back = await app(one.httpPort, `/preview/${name}?to=%2F`, { cookie: sessionCookie });
  const enter = new URL(back.headers.get("location") as string);
  expect(enter.pathname).toBe("/.fleetd/preview");
  expect((await visit(two.httpPort, enter.pathname + enter.search)).status).toBe(302);
  const again = await visit(two.httpPort, enter.pathname + enter.search);
  expect(again.headers.get("location")).toStartWith(`https://app.${BASE_DOMAIN}/preview/${name}`);
  expect(again.headers.get("set-cookie")).toBeNull();
  const opened = await db.admin`select 1 from audit_log where team_id = ${t.id} and kind = 'share_link.open' and person_id = ${PERSON}`;
  expect(opened).toHaveLength(1);
});

test("the shared app answers /version and /healthz on its own host, never fleetd", async () => {
  const cookie = await previewCookie();
  for (const path of ["/version", "/healthz", "/phone-errors"]) {
    const answered = await visit(one.httpPort, path, { cookie });
    expect([path, await answered.text()]).toEqual([path, expect.stringContaining(`<h1>dev ${path}</h1>`)]);
    // Signed out, they are the link's like every other path.
    expect((await visit(one.httpPort, path, { "sec-fetch-mode": "navigate" })).status).toBe(302);
  }
  // Anywhere else they stay fleetd's.
  expect(await (await app(one.httpPort, "/healthz")).text()).toBe("ok");
  expect(await (await app(one.httpPort, "/version")).json()).toHaveProperty("fleetd");
});

test("the link's stored secret alone signs no cookie: its key is made with the service's own", async () => {
  const [row] = await db.admin<{ secret: string }[]>`select secret from share_links where team_id = ${t.id} and name = ${name}`;
  const forged = `__Host-fleetd_preview=${sign(row?.secret as string, name, PERSON, clock.at + 3600_000)}`;
  const refused = await visit(one.httpPort, "/", { cookie: forged, "sec-fetch-mode": "navigate" });
  expect(refused.status).toBe(302);
  expect(refused.headers.get("location")).toStartWith(`https://app.${BASE_DOMAIN}/preview/${name}`);
  // The cookie the service gave opens the link on either instance.
  const cookie = await previewCookie();
  for (const port of [one.httpPort, two.httpPort]) expect((await visit(port, "/", { cookie })).status).toBe(200);
});

test("a non-member is refused, and a member removed since loses the link", async () => {
  const other = await fresh(db, "elsewhere", [one.httpPort], one);
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${other.id}, 'P-bo', 'Bo', 'admin', 0)`;
  const theirs = await signedIn(other.id, "P-bo", "bo@example.com");
  const refused = await app(one.httpPort, `/preview/${name}?to=%2F`, { cookie: theirs });
  expect(refused.status).toBe(403);
  // Kept from reverse-proxy email obfuscation, which would replace the address with "[email protected]" on this script-less page.
  expect(await refused.text()).toContain('<!--email_off--><p>bo@example.com isn&#39;t a member of the workspace this preview belongs to');
  await other.stop();

  const cookie = await previewCookie();
  await db.admin`update people set removed_ms = 1 where team_id = ${t.id} and person_id = ${PERSON}`;
  clock.at += 6_000;
  const gone = await visit(one.httpPort, "/", { cookie, "sec-fetch-mode": "navigate" });
  expect(gone.status).toBe(302);
  expect(gone.headers.get("location")).toStartWith(`https://app.${BASE_DOMAIN}/preview/`);
  expect((await app(one.httpPort, `/preview/${name}?to=%2F`, { cookie: sessionCookie })).status).toBe(403);
  await db.admin`update people set removed_ms = null where team_id = ${t.id} and person_id = ${PERSON}`;
});

test("a revoked link ends at once on the instance that revoked it, and within seconds on the other", async () => {
  const cookie = await previewCookie();
  expect((await visit(two.httpPort, "/", { cookie })).status).toBe(200);
  const person = { keyId: "K", kind: "human", name: "Ada's Mac", prefix: "", grants: [{ role: "operate", machines: "*" }], createdAt: "", person: { personId: PERSON, name: "Ada" } } as never;
  const { revoke } = await import("../../src/share_links/tools.ts");
  await one.service.db.transaction(t.id, (tx) => revoke(one.service, tx, t.id, person, { name }));
  expect((await visit(one.httpPort, "/", { cookie })).status).toBe(410);
  clock.at += 6_000;
  expect((await visit(two.httpPort, "/", { cookie })).status).toBe(410);
  const kinds = await db.admin<{ kind: string }[]>`select kind from audit_log where team_id = ${t.id} and kind = 'share_link.revoke' and target = ${name}`;
  expect(kinds).toHaveLength(1);
});

test("a suspended workspace's previews don't open", async () => {
  const made = (await LEAD_CALLS.share_port(one.service, t.id, caller, { op: "share_port", port: dev.port })) as { link: { name: string } };
  const saved = name;
  name = made.link.name;
  try {
    const cookie = await previewCookie();
    expect((await visit(one.httpPort, "/", { cookie })).status).toBe(200);
    suspended.add(t.id);
    const held = await visit(one.httpPort, "/", { cookie });
    expect(held.status).toBe(403);
    expect(await held.text()).toContain("This workspace is suspended.");
  } finally {
    suspended.delete(t.id);
    name = saved;
  }
});

// Share links end to end on a workspace: an agent shares its dev server's port, a member's device opens it through the
// one-time code and gets the link's cookie, HTTP and the hot-reload WebSocket reach the dev server over the machine's
// dial-back (the node's own code, node/share), and the gate refuses the signed-out, non-members, ended and stopped
// links, and links while the switch is off. Each step lands in the audit log.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import type { Server } from "bun";
import type { AuditListOutput, ShareLink, ShareLinkOpenOutput, SharePortOutput } from "../src/shared/contracts.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { leadCalls } from "../src/hub/lead_calls/index.ts";
import type { SocketData } from "../src/hub/http/route.ts";
import { people } from "../src/hub/people/store.ts";
import { sign } from "../src/hub/share_links/cookie.ts";
import { start } from "../src/hub/share_links/loops.ts";
import { keptOn } from "../src/hub/share_links/kept.ts";
import { shareLinks } from "../src/hub/share_links/store.ts";
import { dial, type Reach } from "../src/node/share/index.ts";
import net from "node:net";
import { refusal, testHub } from "./people-kit.ts";
import { addMachine, agent, FakeLink } from "./screens_helpers.ts";

const dev = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  // No idle cut of its own, as Vite has none.
  idleTimeout: 0,
  fetch(req, server): Response | undefined {
    if (new URL(req.url).pathname === "/hmr") {
      return server.upgrade(req, { headers: { "sec-websocket-protocol": "vite-hmr" } }) ? undefined : new Response("no", { status: 400 });
    }
    return new Response(`<h1>app ${new URL(req.url).pathname}</h1> host=${req.headers.get("host")} cookie=${req.headers.get("cookie") ?? ""}`, {
      headers: { "content-type": "text/html" },
    });
  },
  websocket: {
    message: (ws, m) => void ws.send(`pong ${m}`),
  },
});
afterAll(() => dev.stop(true));
const DEV = dev.port!;

// Whether the agent's session runs in a hosted box, and the box's own ports: by default none is boxed.
let boxed: { up: boolean; ports: Record<number, number> } | undefined;
const reach: Reach = {
  boxed: (thread) => thread === "th7" && boxed !== undefined,
  boxDial: (_thread, port) => {
    if (!boxed?.up) return undefined;
    const to = boxed.ports[port];
    if (to === undefined) return Promise.reject(new Error("ECONNREFUSED"));
    const s = net.connect(to, "127.0.0.1");
    return new Promise((resolve, reject) => (s.once("connect", () => resolve(s)), s.once("error", reject)));
  },
};
let t: ReturnType<typeof rig>;
let server: Server<SocketData>;
beforeEach(() => {
  t = rig();
  server = serve(t.hub, t.tools, 0);
  t.fake.onSend = (_machine, f) => {
    if (f.t === "preview_dial") void dial(`http://127.0.0.1:${server.port}`, String(f.token), Number(f.port), f.thread as string | undefined, reach);
  };
  t.hub.db.conn.query("INSERT INTO share_link_settings (key, value) VALUES ('preview_url', ?)").run(`http://localhost:${server.port}`);
});
afterEach(async () => {
  boxed = undefined;
  await stop(server);
  t.hub.shutdown.abort();
});

function rig() {
  const k = testHub();
  // The workspace's own box key, which a hub with a home keeps there.
  k.hub.area("box_key", () => crypto.getRandomValues(new Uint8Array(32)));
  const fake = k.hub.area("link", () => new FakeLink() as never) as unknown as FakeLink;
  addMachine(k.hub, "devbox");
  fake.link("devbox", []);
  k.hub.db.conn.query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) VALUES (7, 'devbox', 'p1', 'W1', 'running', 'th7', '{}')").run();
  start(k.hub);
  const ownerId = people(k.hub).list(false)[0]!.personId;
  const owner = k.device(undefined, ownerId, "desk");
  const bob = people(k.hub).create("Bob", "member");
  const bobsPhone = k.device([{ role: "operate", machines: "*" }], bob.personId, "phone");
  return { ...k, fake, owner, ownerId, bob, bobsPhone };
}

/** A request to the link's own host, as a browser at `<name>.localhost` sends it. */
const at = (l: ShareLink, path: string, headers: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${server.port}${path}`, { headers: { host: new URL(l.url).host, ...headers }, redirect: "manual" });

async function agentShares(port = DEV): Promise<SharePortOutput & { block: Record<string, unknown> }> {
  const handler = leadCalls(t.hub).handler("share_port")!;
  return (await handler(agent("devbox", "p1", "T7"), { op: "share_port", port, label: "The shop" })) as SharePortOutput & { block: Record<string, unknown> };
}

/** The member's way in: a code from their device, then the cookie it sets. */
async function signIn(l: ShareLink): Promise<string> {
  const { url } = await t.call<ShareLinkOpenOutput>(t.bobsPhone, "share_link_open", { name: l.name, to: "/cart?x=1" });
  const entered = await at(l, new URL(url!).pathname + new URL(url!).search);
  expect(entered.status).toBe(302);
  expect(entered.headers.get("location")).toBe("/cart?x=1");
  const set = entered.headers.get("set-cookie")!;
  // The test's preview address is http on localhost: the cookie without __Host- and Secure, which Safari drops there.
  expect(set).toMatch(/^fleetd_preview=/);
  expect(set).toContain("HttpOnly; SameSite=Lax");
  expect(set).not.toContain("Domain");
  return set.split(";")[0]!;
}

const audit = async () => (await t.call<AuditListOutput>(t.owner, "audit_list", { kind: "share_link" })).events.map((e) => [e.kind, e.actor.name, e.summary]);

test("reconnect keeps only this machine's active agent ports", () => {
  const links = shareLinks(t.hub);
  const now = t.hub.clock.now();
  const common = { machineId: "devbox", threadId: "th7", createdBy: { kind: "agent" as const, name: "agent" }, expiresMs: now + 60_000 };
  links.create({ ...common, port: 4000 });
  links.create({ ...common, port: 4001, machineId: "other" });
  links.create({ ...common, port: 4002, threadId: "th8" });
  links.create({ ...common, port: 4003, expiresMs: now });
  links.create({ ...common, port: 4004, createdBy: { kind: "person", name: "owner" } });
  links.revoke(links.create({ ...common, port: 4005 }).name);
  expect(keptOn(t.hub, "devbox")).toEqual(links.open().filter((link) => [4000, 4002].includes(link.port))
    .map((link) => ({ thread: link.threadId!, port: link.port, untilMs: common.expiresMs })));
  links.set("enabled", "0");
  expect(keptOn(t.hub, "devbox")).toEqual([]);
});

test("the link's stored secret alone signs no cookie: its key is made with the workspace's own", async () => {
  const { link } = await agentShares();
  const row = t.hub.db.conn.query<{ secret: string }, [string]>("SELECT secret FROM share_links WHERE name = ?").get(link.name)!;
  const bare = `fleetd_preview=${sign(row.secret, link.name, t.bob.personId, t.hub.clock.now() + 3600_000)}`;
  expect((await at(link, "/", { cookie: bare })).status).toBe(401);
  // The cookie the workspace gave opens the link.
  expect((await at(link, "/", { cookie: await signIn(link) })).status).toBe(200);
});

test("an agent's link opens for a signed-in member, HTTP and hot reload alike", async () => {
  const { link, block } = await agentShares();
  expect(link.url).toBe(`http://${link.name}.localhost:${server.port}`);
  expect(link.threadRef).toEqual({ machineId: "devbox", threadId: "th7" });
  expect(block).toEqual({ v: 1, kind: "preview", name: link.name, port: DEV, label: "The shop" });
  // Signed out: the sign-in page, never the app, whatever the path (the workspace's own routes too).
  for (const path of ["/", "/healthz", "/mcp"]) {
    const out = await at(link, path);
    expect(out.status).toBe(401);
    expect(await out.text()).toContain(`fleetd://preview?url=${encodeURIComponent(link.url + path)}`);
  }
  const cookie = await signIn(link);
  const page = await at(link, "/cart", { cookie: `${cookie}; theirs=1` });
  expect(page.status).toBe(200);
  // The dev server sees a visit from its own machine, without the preview's cookie.
  expect(await page.text()).toBe(`<h1>app /cart</h1> host=localhost:${DEV} cookie=theirs=1`);
  // A code is good once.
  const { url } = await t.call<ShareLinkOpenOutput>(t.bobsPhone, "share_link_open", { name: link.name });
  expect((await at(link, new URL(url!).pathname + new URL(url!).search)).status).toBe(302);
  expect((await at(link, new URL(url!).pathname + new URL(url!).search)).status).toBe(401);
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/hmr`, { headers: { host: new URL(link.url).host, cookie }, protocols: ["vite-hmr"] } as never);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  expect(ws.protocol).toBe("vite-hmr");
  // Stopping the link closes its hot reload and every later visit.
  const closed = new Promise((r) => (ws.onclose = r));
  await t.call(t.owner, "share_link_revoke", { name: link.name });
  await closed;
  expect((await at(link, "/", { cookie })).status).toBe(410);
  expect(await audit()).toEqual([
    ["share_link.revoke", expect.any(String), `Stopped the share link of port ${DEV} on devbox`],
    ["share_link.open", "Bob", `Opened the share link of port ${DEV} on devbox`],
    ["share_link.open", "Bob", `Opened the share link of port ${DEV} on devbox`],
    ["share_link.create", "An agent", `Shared port ${DEV} on devbox for 120 minutes`],
  ]);
});

test("a device opens, and lists, the links of the machines it reads", async () => {
  const mine = await agentShares();
  addMachine(t.hub, "box2");
  const other = shareLinks(t.hub).create({ machineId: "box2", port: DEV, createdBy: { kind: "agent", name: "An agent" }, expiresMs: t.clock.now() + 60_000 });
  const reader = t.device([{ role: "read", machines: ["devbox"] }], t.bob.personId, "tablet");
  const names = async (caller: typeof reader) => (await t.call<{ links: ShareLink[] }>(caller, "share_links_list")).links.map((l) => l.name).sort();
  expect(await names(reader)).toEqual([mine.link.name]);
  expect(await names(t.bobsPhone)).toEqual([mine.link.name, other.name].sort());
  expect((await t.call<ShareLinkOpenOutput>(reader, "share_link_open", { name: mine.link.name })).url).toContain(mine.link.url.split("//")[1]!);
  const no = await refusal(t.call(reader, "share_link_open", { name: other.name }));
  expect([no.code, no.message]).toEqual(["forbidden", "This key has no read grant on machine box2."]);
});

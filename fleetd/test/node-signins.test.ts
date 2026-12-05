// A bot's browser sign-ins kept in the workspace (node/browser/signins.ts, hub/browser/signins.ts): a session on a
// real Chrome signs in to a test site, ends, and the bot's next session, on this machine or another, its lead's or an
// agent's, is still signed in; two sessions at once merge per cookie, newest winning; a Forget since a session started
// keeps it from saving them back; a long session saves as it goes, and only what changed; an agent's CDP connection
// never reads their cookies back. The workspace here is a stand-in that keeps the set as the real one does
// (shared/signins.ts's merge), sealed both ways.
import { afterEach, expect, test } from "bun:test";
import { registerLeadCalls, signinsKept } from "../src/hub/browser/signins.ts";
import { leadCalls, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { SAVE_EVERY_MS } from "../src/shared/signins.ts";
import { chrome, driver, forms, rig, type Rig, type SigninsWorkspace, signinsWorkspace, uploaded, wireSignins } from "./browser_rig.ts";
import { noSharedPlaywright } from "./helpers.ts";
import { PROJECT, vaultHub } from "./vault-kit.ts";

noSharedPlaywright();

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const COOKIE = "c00kie-7f3a-ada";
const TOKEN = "t0ken-91be-ada";

/**
 * A site that signs a browser in: /login?as=<who> sets a lasting cookie (and its token in localStorage), / says
 * whether it has one and whose. Its cookie is `name` (cookies aren't kept per port: two sites here need two names).
 */
function site(name = "session") {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      const who = new RegExp(`${name}=([^;]+)`).exec(req.headers.get("cookie") ?? "")?.[1];
      const headers: Record<string, string> = { "content-type": "text/html" };
      let title = who ? `Welcome back ${who === COOKIE ? "ada" : who}` : "Signed out";
      let script = "";
      if (url.pathname === "/login") {
        const as = url.searchParams.get("as") ?? COOKIE;
        headers["set-cookie"] = `${name}=${as}; Max-Age=86400; Path=/; HttpOnly`;
        title = "Signed in";
        script = `<script>localStorage.setItem("token", ${JSON.stringify(as === COOKIE ? TOKEN : `t-${as}`)})</script>`;
      }
      return new Response(`<html><head><title>${title}</title>${script}</head><body>hello</body></html>`, { headers });
    },
  });
  cleanups.push(() => void server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

/** Opens a session for `thread`, visits `url`, waits for `title`; the driver, its page and the session's id. */
async function visit(r: Rig, thread: string, url: string, title: string) {
  const started = await r.call("session_start", { purpose: "a visit" }, thread);
  if (started.error) throw new Error(started.error.message);
  const d = await driver(String(started.result!.cdp));
  cleanups.push(() => d.close());
  const page = await d.page();
  await d.ok("Page.navigate", { url }, page);
  await d.until(page, "document.title", title);
  return { d, page, sessionId: String(started.result!.sessionId) };
}

async function machine(ws: SigninsWorkspace) {
  const r = await rig();
  cleanups.push(r.done);
  wireSignins(r, ws);
  return r;
}

test.skipIf(!chrome)("a bot signs in once, and its next session, on this machine or another, its lead's or an agent's, is still signed in", async () => {
  const ws = signinsWorkspace();
  const url = site();
  const a = await machine(ws);
  const b = await machine(ws);
  expect(a.broker.boxKey().publicKey()).not.toBe(b.broker.boxKey().publicKey());

  // The bot's lead signs in on machine A, and ends its session.
  const first = await visit(a, "t-lead", `${url}/login`, "Signed in");
  await first.d.until(first.page, "localStorage.getItem('token')", TOKEN);
  expect((await a.call("session_end", {}, "t-lead")).error).toBeUndefined();
  expect(ws.state.puts).toBe(1);
  expect(ws.state.set?.cookies.map((c) => [c.name, c.value, c.httpOnly])).toEqual([["session", COOKIE, true]]);
  expect(ws.state.set?.origins).toEqual([{ origin: url, items: [["token", TOKEN]], at: expect.any(Number) }]);

  // On main before this, the next session was signed out. Now an agent of the bot on machine B is signed in, with
  // the site's storage too.
  const second = await visit(b, "t-worker", url, "Welcome back ada");
  await second.d.until(second.page, "localStorage.getItem('token')", TOKEN);
  // Nothing changed: its end saves nothing.
  expect((await b.call("session_end", {}, "t-worker")).error).toBeUndefined();
  expect(ws.state.puts).toBe(1);
  // And the lead's next session on machine A.
  await visit(a, "t-lead", url, "Welcome back ada");
  await a.call("session_end", {}, "t-lead");

  // The values went to the workspace sealed, and nowhere else: not in a call, nor in the recordings.
  for (const r of [a, b]) {
    const said = JSON.stringify(r.link.calls) + JSON.stringify(r.link.sent);
    for (const value of [COOKIE, TOKEN]) for (const form of forms(value)) expect(said).not.toContain(form);
    for (const c of r.link.calls.filter((c) => c.op === "browser_session")) {
      const id = String(c.args.sessionId);
      for (const file of ["actions", "dom"]) expect(uploaded(r.link, id, file)).not.toContain(COOKIE);
    }
  }
}, 60_000);

test.skipIf(!chrome)("an agent's browser has the bot's sign-ins, and never reads their cookies back, by a call or an event", async () => {
  const ws = signinsWorkspace();
  const url = site();
  const a = await machine(ws);
  const b = await machine(ws);
  await visit(a, "t-lead", `${url}/login`, "Signed in");
  await a.call("session_end", {}, "t-lead");
  // On another machine, an agent of the bot is signed in, but CDP's cookie reads are refused, httpOnly ones included.
  const { d, page } = await visit(b, "t-worker", url, "Welcome back ada");
  await d.ok("Network.enable", {}, page);
  const said: string[] = [];
  for (const [method, params] of [
    ["Network.getCookies", { urls: [`${url}/`] }],
    ["Network.getAllCookies", {}],
  ] as const) {
    const answer = await d.send(method, params, page);
    expect(answer.error?.message).toContain("saved sign-ins");
    said.push(JSON.stringify(answer));
  }
  for (const form of forms(COOKIE)) expect(said.join("")).not.toContain(form);
  // Nor through the network events it may enable: a reload sends the cookie, and its events say only that it did.
  await d.ok("Page.reload", {}, page);
  await d.until(page, "document.title", "Welcome back ada");
  const events = d.got.filter((m) => typeof m.method === "string" && m.method.startsWith("Network."));
  expect(events.some((m) => m.method === "Network.requestWillBeSentExtraInfo")).toBe(true);
  for (const form of forms(COOKIE)) expect(JSON.stringify(d.got)).not.toContain(form);
  await b.call("session_end", {}, "t-worker");
}, 60_000);

test.skipIf(!chrome)("two sessions of a bot at once merge per cookie: the newest wins, and neither drops the other's sign-ins", async () => {
  const ws = signinsWorkspace();
  const shop = site("shop");
  const mail = site("mail");
  const a = await machine(ws);
  const b = await machine(ws);
  const one = await visit(a, "t-one", `${shop}/login?as=ada`, "Signed in");
  const two = await visit(b, "t-two", `${mail}/login?as=ada`, "Signed in");
  expect(one.sessionId).not.toBe(two.sessionId);
  await a.call("session_end", {}, "t-one");
  await b.call("session_end", {}, "t-two");
  // The second session's end kept the first's sign-in.
  expect((ws.state.set?.cookies ?? []).map((c) => c.name).sort()).toEqual(["mail", "shop"]);
  expect(ws.state.set?.origins.map((o) => o.origin).sort()).toEqual([shop, mail].sort());

  // Both start with ada's; one signs in as bob, and ends after the other, which only held ada's: bob's stays.
  const old = await visit(a, "t-old", shop, "Welcome back ada");
  const fresh = await visit(b, "t-new", `${shop}/login?as=bob`, "Signed in");
  await b.call("session_end", {}, "t-new");
  expect(old.sessionId).toBeTruthy();
  await a.call("session_end", {}, "t-old");
  await visit(a, "t-check", shop, "Welcome back bob");
  await a.call("session_end", {}, "t-check");
  expect(fresh.sessionId).toBeTruthy();
}, 60_000);

test.skipIf(!chrome)("a long session saves as it goes, only what changed; one whose sign-ins were forgotten meanwhile saves nothing back", async () => {
  const ws = signinsWorkspace();
  const url = site();
  const a = await machine(ws);
  await visit(a, "t-long", `${url}/login`, "Signed in");
  // The minute's housekeeping before the interval: nothing yet.
  await a.broker.housekeep(Date.now() + 1000);
  expect(ws.state.puts).toBe(0);
  await a.broker.housekeep(Date.now() + SAVE_EVERY_MS);
  expect(ws.state.puts).toBe(1);
  expect(ws.state.set?.cookies.map((c) => c.value)).toEqual([COOKIE]);
  // Nothing changed since: the next interval sends nothing.
  await a.broker.housekeep(Date.now() + 2 * SAVE_EVERY_MS);
  expect(ws.state.puts).toBe(1);

  // Forgotten while it runs: its end saves nothing back, and the next session starts signed out.
  ws.forget();
  await visit(a, "t-long-2", `${url}/login?as=eve`, "Signed in");
  await a.call("session_end", {}, "t-long");
  expect(ws.state.set).toBeUndefined();
  await a.call("session_end", {}, "t-long-2");
  expect(ws.state.set?.cookies.map((c) => c.value)).toEqual(["eve"]);
  ws.forget();
  await visit(a, "t-after", url, "Signed out");
  await a.call("session_end", {}, "t-after");
}, 60_000);

test.skipIf(!chrome)("with a workspace that keeps no sign-ins, a session starts fresh and saves nothing", async () => {
  const r = await rig();
  cleanups.push(r.done);
  const url = site();
  await visit(r, "t-a", `${url}/login`, "Signed in");
  await r.call("session_end", {}, "t-a");
  await visit(r, "t-a", url, "Signed out");
  await r.call("session_end", {}, "t-a");
  expect(r.link.calls.filter((c) => c.op === "browser_signins_put")).toEqual([]);
}, 60_000);

test.skipIf(!chrome)("through the workspace's own store: signed in on one machine, still signed in on another", async () => {
  const k = vaultHub();
  cleanups.push(k.done);
  await k.v.load();
  registerLeadCalls(k.hub);
  const url = site();
  // Two machines of the workspace, each with its own box key, both running browser sessions of the same bot.
  const machines = await Promise.all(
    ["box-a", "box-b"].map(async (machineId) => {
      const r = await rig();
      cleanups.push(r.done);
      const at = new Date(k.clock.now()).toISOString();
      const pub = r.broker.boxKey().publicKey();
      store(k.hub).machineUpsert({ machineId, name: machineId, nodeVersion: "1", status: "online", lastSeenAt: at, boxPubKey: pub } as never);
      // The node link's lead call, in the bot's name, from this machine.
      for (const op of ["browser_signins_get", "browser_signins_put"]) {
        r.answers.set(op, async (args) => {
          const caller: LeadCaller = { projectRef: PROJECT, by: "lead:devbox/p1", agent: { kind: "lead" }, threadId: "t-lead", via: machineId };
          return (await leadCalls(k.hub).handler(op)!(caller, { op, ...args } as never)) as Record<string, unknown>;
        });
      }
      return r;
    }),
  );
  const [a, b] = machines as [Rig, Rig];
  await visit(a, "t-lead", `${url}/login`, "Signed in");
  await a.call("session_end", {}, "t-lead");
  expect(signinsKept(k.hub, PROJECT)).toBe(true);
  // At rest in the workspace: sealed, never the value.
  const [row] = k.hub.db.all<{ sealed: Uint8Array }>("SELECT sealed FROM browser_signins");
  expect(Buffer.from(row!.sealed).toString("latin1")).not.toContain(COOKIE);
  const second = await visit(b, "t-worker", url, "Welcome back ada");
  await second.d.until(second.page, "localStorage.getItem('token')", TOKEN);
  await b.call("session_end", {}, "t-worker");
}, 60_000);

// A bot's browser sign-ins kept in the workspace (node/browser/signins.ts, hub/browser/signins.ts): a session on a
// real Chrome signs in to a test site, ends, and the bot's next session, on this machine or another, its lead's or an
// agent's, is still signed in; two sessions at once merge per cookie, newest winning; a Forget since a session started
// keeps it from saving them back; a long session saves as it goes, and only what changed; an agent's CDP connection
// never reads their cookies back. The workspace here is a stand-in that keeps the set as the real one does
// (shared/signins.ts's merge), sealed both ways.
import { afterEach, expect, test } from "bun:test";
import { chrome, driver, forms, rig, type Rig, type SigninsWorkspace, signinsWorkspace, uploaded, wireSignins } from "./browser_rig.ts";
import { SessionSignins, siteOf, startWords } from "../src/node/browser/signins.ts";
import { noSharedPlaywright } from "./helpers.ts";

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

/** Opens a session for `thread`, visits `url`, waits for `title`; the driver, its page, the session's id and what its
 * start said of the bot's sign-ins. */
async function visit(r: Rig, thread: string, url: string, title: string) {
  const started = await r.call("session_start", { purpose: "a visit" }, thread);
  if (started.error) throw new Error(started.error.message);
  const d = await driver(String(started.result!.cdp));
  cleanups.push(() => d.close());
  const page = await d.page();
  await d.ok("Page.navigate", { url }, page);
  await d.until(page, "document.title", title);
  return { d, page, sessionId: String(started.result!.sessionId), said: String(started.result!.signins) };
}

/** Ends `thread`'s session: what its end said of the bot's sign-ins. */
async function end(r: Rig, thread: string): Promise<string> {
  const ended = await r.call("session_end", {}, thread);
  if (ended.error) throw new Error(ended.error.message);
  return String(ended.result!.signins);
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

  // The bot's lead signs in on machine A, and ends its session. Its start said the bot had none to bring; its end,
  // that this one is saved.
  const first = await visit(a, "t-lead", `${url}/login`, "Signed in");
  expect(first.said).toBe("Your bot has no saved sign-ins yet: a site you sign in to now opens signed in in its next sessions.");
  await first.d.until(first.page, "localStorage.getItem('token')", TOKEN);
  expect(await end(a, "t-lead")).toBe("Its sign-ins are saved: your bot's next sessions open signed in to them.");
  expect(ws.state.puts).toBe(1);
  expect(ws.state.set?.cookies.map((c) => [c.name, c.value, c.httpOnly])).toEqual([["session", COOKIE, true]]);
  expect(ws.state.set?.origins).toEqual([{ origin: url, items: [["token", TOKEN]], at: expect.any(Number) }]);

  // On main before this, the next session was signed out. Now an agent of the bot on machine B is signed in, with
  // the site's storage too.
  const second = await visit(b, "t-worker", url, "Welcome back ada");
  expect(second.said).toStartWith("It has your bot's saved sign-ins for 1 site: a site it signed in to before opens signed in");
  await second.d.until(second.page, "localStorage.getItem('token')", TOKEN);
  // Nothing changed: its end saves nothing, and says so.
  expect(await end(b, "t-worker")).toBe("Its sign-ins had nothing new to save.");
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

test.skipIf(!chrome)("a session's end whose save loses its answer to a dropped link saves it again, and the next session is signed in", async () => {
  const ws = signinsWorkspace();
  const url = site();
  const a = await machine(ws);
  await visit(a, "t-lead", `${url}/login`, "Signed in");
  // The link drops under the end's save. On main before this, that save was given up and the sign-in was lost with
  // the browser, saying nothing: the next session opened signed out.
  ws.state.drops = 1;
  expect(await end(a, "t-lead")).toBe("Its sign-ins are saved: your bot's next sessions open signed in to them.");
  expect(ws.state.drops).toBe(0);
  expect(ws.state.puts).toBe(1);
  const next = await visit(a, "t-lead", url, "Welcome back ada");
  expect(next.said).toStartWith("It has your bot's saved sign-ins for 1 site");
  await end(a, "t-lead");
}, 60_000);

test.skipIf(!chrome)("with the vault locked, a session says it starts without the bot's sign-ins and that its end didn't save them", async () => {
  const ws = signinsWorkspace();
  const url = site();
  const a = await machine(ws);
  await visit(a, "t-lead", `${url}/login`, "Signed in");
  await end(a, "t-lead");
  ws.state.locked = true;
  // Signed out, and told why: never that it has the bot's sign-ins, nor that the bot has none.
  const locked = await visit(a, "t-lead", `${url}/login?as=bob`, "Signed in");
  expect(locked.said).toStartWith("It starts without your bot's saved sign-ins: the workspace's vault is locked");
  expect(await end(a, "t-lead")).toStartWith("Its sign-ins were not saved: the workspace's vault is locked");
  expect(ws.state.puts).toBe(1);
  // Unlocked, the bot's sign-in from before is there, not lost.
  ws.state.locked = false;
  await visit(a, "t-lead", url, "Welcome back ada");
  await end(a, "t-lead");
}, 60_000);

test("a set that doesn't open with this machine's key starts the session without it, saying so, never as a bot with none", async () => {
  const fetched = await SessionSignins.fetch(async () => ({ sealTo: Buffer.alloc(32, 1).toString("base64"), epoch: 0, sealed: "AAAA" }), () => null);
  expect(fetched?.held).toBe("they didn't open with this machine's key");
  const said = startWords({ cookies: 0, of: 0, sites: 0 }, fetched, undefined);
  expect(said.words).toBe("It starts without your bot's saved sign-ins: they didn't open with this machine's key, so a site it signed in to before asks again.");
  expect(said.log).toEqual({ loaded: false, why: "they didn't open with this machine's key" });
  // A site is what a person names one: Google's hosts are one.
  expect(["accounts.google.com", ".google.com", "mail.google.com", "127.0.0.1", ".github.com"].map(siteOf)).toEqual([
    "google.com",
    "google.com",
    "google.com",
    "127.0.0.1",
    "github.com",
  ]);
});

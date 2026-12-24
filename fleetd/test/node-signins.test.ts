// A bot's browser sign-ins kept in the workspace (node/browser/signins.ts, hub/browser/signins.ts): a session on a
// real Chrome signs in to a test site, ends, and the bot's next session, on this machine or another, its lead's or an
// agent's, is still signed in; two sessions at once merge per cookie, newest winning; a Forget since a session started
// keeps it from saving them back; a long session saves as it goes, and only what changed; an agent's CDP connection
// never reads their cookies back. The workspace here is a stand-in that keeps the set as the real one does
// (shared/signins.ts's merge), sealed both ways.
import { afterEach, expect, test } from "bun:test";
import { chrome, driver, forms, rig, type Rig, type SigninsWorkspace, signinsWorkspace, uploaded, wireSignins } from "./browser_rig.ts";
import { SessionSignins, siteOf, startWords } from "../src/node/browser/signins.ts";
import { launch } from "../src/node/browser/chrome.ts";
import { noSharedPlaywright } from "./helpers.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
async function visit(r: Rig, thread: string, url: string, title: string, asked: { clean?: boolean } = {}) {
  const started = await r.call("session_start", { purpose: "a visit", ...asked }, thread);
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

test.skipIf(!chrome)("a clean browser starts without the bot's sign-ins and saves none: not as it runs, at its end, nor when its Chrome exits", async () => {
  const ws = signinsWorkspace();
  const url = site();
  const r = await machine(ws);
  await visit(r, "t-lead", `${url}/login`, "Signed in");
  await end(r, "t-lead");
  const kept = structuredClone(ws.state);

  // The bot is signed in to the site; the clean browser isn't, and signs in there as somebody else.
  const clean = await visit(r, "t-worker", url, "Signed out", { clean: true });
  expect(clean.said).toBe("It starts without your bot's saved sign-ins: you asked for a clean browser. What you sign in to now isn't saved.");
  await clean.d.ok("Page.navigate", { url: `${url}/login?as=throwaway` }, clean.page);
  await clean.d.until(clean.page, "document.title", "Signed in");
  // Past the periodic save's time, and at its end: the workspace is neither asked for the sign-ins nor given any.
  await r.broker.housekeep(Date.now() + 6 * 60_000);
  expect(r.broker.live("t-worker")).toBeDefined();
  expect(ws.state).toEqual(kept);
  expect(await end(r, "t-worker")).toBe("Its sign-ins were not saved: it started without them: you asked for a clean browser.");
  expect(ws.state).toEqual(kept);

  // Nor when its Chrome exits under it.
  await visit(r, "t-worker", `${url}/login?as=throwaway`, "Signed in", { clean: true });
  void r.broker.sessions.get("t-worker")!.session.cdp.call(undefined, "Browser.close").catch(() => {});
  for (let i = 0; i < 200 && r.broker.live("t-worker"); i++) await Bun.sleep(20);
  expect(r.broker.live("t-worker")).toBeUndefined();
  await r.broker.finished("t-worker");
  expect(ws.state).toEqual(kept);

  // The bot's own sign-in is as it was, in the same agent's next browser too.
  await visit(r, "t-worker", url, "Welcome back ada");
  await end(r, "t-worker");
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

test.skipIf(!chrome)("every site's storage goes into a browser at once, whatever its values hold, and a site that won't open holds none of the rest up", async () => {
  const profiles = mkdtempSync(join(tmpdir(), "fleetd-signins-profiles-"));
  cleanups.push(() => rmSync(profiles, { recursive: true, force: true }));
  const browser = await launch(chrome!, profiles, false);
  cleanups.push(() => browser.close());
  const { cdp } = browser;
  const tricky: [string, string][] = [
    ["closes", "</script><script>localStorage.setItem('owned','1')</script>"],
    ["quotes", `"'\`\\ \u2028\u2029 ü 🙂`],
  ];
  const sites = ["a", "b", "c", "d", "e", "f"].map((s) => `https://${s}.signins.test`);
  // Port 6000 is one Chrome never opens: that site's storage stays out, and the rest go in.
  const origins = [{ origin: "https://never.signins.test:6000", items: [["k", "v"]] as [string, string][], at: 1 }, ...sites.map((origin) => ({ origin, items: [["site", origin], ...tricky] as [string, string][], at: 1 }))];
  const pages = async () =>
    ((await cdp.call(undefined, "Target.getTargets")) as { targetInfos: { targetId: string; type: string }[] }).targetInfos
      .filter((t) => t.type === "page")
      .map((t) => t.targetId);
  const before = await pages();
  const s = await SessionSignins.restore(cdp, { epoch: 1, sealTo: new Uint8Array(32), set: { v: 1, cookies: [], gone: [], origins } });
  expect(s.restored?.problem).toBeUndefined();
  // Its hidden pages are gone before anyone else has the browser.
  expect(await pages()).toEqual(before);
  // Read back through a page of the test's own, every request of it answered here, never sent.
  const { targetId } = (await cdp.call(undefined, "Target.createTarget", { url: "about:blank" })) as { targetId: string };
  const page = await cdp.attach(targetId);
  cdp.events((e) => {
    if (e.sessionId === page && e.method === "Fetch.requestPaused") {
      cdp.post(page, "Fetch.fulfillRequest", { requestId: e.params.requestId, responseCode: 200, responseHeaders: [{ name: "Content-Type", value: "text/html" }], body: "" });
    }
  });
  await cdp.call(page, "Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  for (const origin of sites) {
    await cdp.call(page, "Page.navigate", { url: `${origin}/` });
    const { result } = (await cdp.call(page, "Runtime.evaluate", { expression: "JSON.stringify(Object.entries(localStorage).sort())", returnByValue: true })) as { result: { value: string } };
    expect(JSON.parse(result.value)).toEqual([["site", origin], ...tricky].sort());
  }
}, 60_000);

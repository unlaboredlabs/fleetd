// A saved site's storage put back as the site is first opened (node/browser/origins.ts), on a real Chrome and made-up
// sites: the site's very first script finds itself signed in, however it is opened; a site never opened keeps its saved
// copy; a next holder goes on waiting for the rest. And a session's end that answers before its video is stored, and a
// box's Chrome started in one go.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chrome, driver, eventually, rig, type Rig, signinsWorkspace, uploaded, wireSignins } from "./browser_rig.ts";
import { noSharedPlaywright } from "./helpers.ts";
import { canHold, localBox } from "../src/node/browser/held.ts";
import { boxChrome } from "../src/node/place/box_chrome.ts";
import type { BrowserSnapshot } from "../src/node/browser/broker.ts";
import type { Recording } from "../src/node/browser/recording.ts";
import { BOX_DIR, setBoxDir } from "../src/node/sandbox/remote/bootstrap.ts";
import type { SavedOrigin } from "../src/shared/signins.ts";

noSharedPlaywright();

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const TOKEN = `t0ken-é漢🙂-</script><script>document.title="owned"</script>`;

/** A site whose first script, before anything else of the page, says in the title whether it is signed in. */
function site(other: (path: string) => string | Response | undefined = () => undefined) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      const own = other(path);
      if (own instanceof Response) return own;
      const first = `<script>window.first = localStorage.getItem("token"); document.title = (first === null ? "out" : "in") + " " + location.port</script>`;
      return new Response(`<!doctype html><html><head>${own ?? first}</head><body>hello</body></html>`, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
  cleanups.push(() => void server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, signedIn: `in ${server.port}`, signedOut: `out ${server.port}` };
}

const saved = (url: string): SavedOrigin => ({ origin: url, items: [["token", TOKEN]], at: 1 });

/** This machine as the box its agents' browsers run in, on the tests' Chrome. */
function inBox(r: Rig) {
  r.broker.boxed = () => ({ box: localBox });
  r.broker.inBox = (box, _profile, extra) => boxChrome(box, extra, { chrome: chrome! });
}

/** A browser session of a bot with `origins` saved; its Chrome in a box when `boxed`, as a hosted agent's. */
async function session(origins: SavedOrigin[], boxed = false) {
  const r = await rig();
  cleanups.push(r.done);
  if (boxed) inBox(r);
  const ws = signinsWorkspace();
  ws.state.set = { v: 1, cookies: [], gone: [], origins };
  wireSignins(r, ws);
  const { d, page } = await open(r);
  return { r, ws, d, page };
}

async function open(r: Rig, thread = "t-visit") {
  const started = await r.call("session_start", { purpose: "a visit" }, thread);
  if (started.error) throw new Error(started.error.message);
  const d = await driver(String(started.result!.cdp));
  cleanups.push(() => d.close());
  return { d, page: await d.page() };
}

type Driver = Awaited<ReturnType<typeof driver>>;
const titles = async (d: Driver) =>
  ((await d.ok("Target.getTargets")).targetInfos as { type: string; title: string }[]).filter((t) => t.type === "page").map((t) => t.title);
async function titled(d: Driver, title: string, times = 1) {
  for (const end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(20)) if ((await titles(d)).filter((t) => t === title).length === times) return;
  throw new Error(`the open pages stayed ${JSON.stringify(await titles(d))}, not ${times} of ${title}`);
}

/** The full Chrome takes a tab that stays out of its pages; Playwright's headless shell has every site's storage at the start. */
const waits = canHold() && chrome !== undefined && !chrome.includes("headless-shell") && !chrome.includes("headless_shell");

test.skipIf(!chrome)("a saved site's first script finds its storage in, opened by address, redirect, popup or in two tabs at once", async () => {
  const [direct, twice, popup, redirected] = [site(), site(), site(), site()];
  const start = site((path) => (path === "/to" ? Response.redirect(`${redirected.url}/landed`, 302) : undefined));
  const never = "https://never-opened.test";
  const { r, ws, d, page } = await session([direct, twice, popup, redirected].map((s) => saved(s.url)).concat(saved(never)));
  // The agent sees its own page alone, not the tab the storage goes in through.
  expect(await titles(d)).toHaveLength(1);

  await d.ok("Page.navigate", { url: direct.url }, page);
  await d.until(page, "document.title", direct.signedIn);
  expect(await d.evaluate(page, "first")).toBe(TOKEN);
  await d.ok("Page.navigate", { url: `${start.url}/to` }, page);
  await d.until(page, "document.title", redirected.signedIn);
  // A site with nothing saved is as it was.
  await d.ok("Page.navigate", { url: start.url }, page);
  await d.until(page, "document.title", start.signedOut);
  await Promise.all([1, 2].map(() => d.ok("Target.createTarget", { url: twice.url })));
  await titled(d, twice.signedIn, 2);
  await d.ok("Runtime.evaluate", { expression: `window.open(${JSON.stringify(popup.url)}); 1`, userGesture: true }, page);
  await titled(d, popup.signedIn);

  // What a page then changes is its own: a later visit never has the saved copy put over it.
  await d.ok("Page.navigate", { url: direct.url }, page);
  await d.until(page, "document.title", direct.signedIn);
  await d.ok("Runtime.evaluate", { expression: `localStorage.setItem("token", "newer"); 1` }, page);
  await d.ok("Page.reload", {}, page);
  await d.until(page, "first", "newer");
  const ended = await r.call("session_end", {}, "t-visit");
  expect(ended.result?.signins).toBe("Its sign-ins are saved: your bot's next sessions open signed in to them.");
  const kept = new Map(ws.state.set!.origins.map((o) => [o.origin, o.items]));
  expect(kept.get(direct.url)).toEqual([["token", "newer"]]);
  expect(kept.get(never)).toEqual([["token", TOKEN]]);
  expect(kept.get(popup.url)).toEqual([["token", TOKEN]]);
}, 60_000);

test.skipIf(!waits)("a site whose storage a driver's own request rules let through still waits for it, and a browser taken over goes on waiting for the rest", async () => {
  const [before, after] = [site(), site()];
  const { r, ws, d, page } = await session([before, after].map((s) => saved(s.url)), true);
  await d.ok("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, page);
  const rules = setInterval(() => {
    for (const m of d.got.splice(0)) if (m.method === "Fetch.requestPaused") void d.send("Fetch.continueRequest", { requestId: (m.params as { requestId: string }).requestId }, page).catch(() => {});
  }, 5);
  cleanups.push(() => clearInterval(rules));
  d.ws.send(JSON.stringify({ id: 1, method: "Page.navigate", params: { url: before.url }, sessionId: page }));
  await eventually(() => r.broker.snapshot("t-visit")?.sites?.origins.length === 1);
  clearInterval(rules);
  d.ws.send(JSON.stringify({ id: 2, method: "Fetch.disable", params: {}, sessionId: page }));
  await eventually(() => d.got.some((m) => m.id === 2));

  // The next holder: the browser's sites still waiting come with the snapshot, no value of theirs with them.
  const snapshot = JSON.parse(JSON.stringify(r.broker.snapshot("t-visit"))) as BrowserSnapshot;
  expect(snapshot.sites?.origins).toEqual([after.url]);
  expect(JSON.stringify(snapshot)).not.toContain("t0ken");
  r.broker.letGo();
  d.close();
  const next = await rig();
  cleanups.push(next.done);
  inBox(next);
  wireSignins(next, ws);
  expect(await next.broker.adopt("t-visit", snapshot)).toMatchObject({ adopted: true });
  const again = await driver(next.broker.proxy.url("t-visit"));
  cleanups.push(() => again.close());
  const itsPage = await again.page();
  await again.ok("Page.navigate", { url: before.url }, itsPage);
  await again.until(itsPage, "document.title", before.signedIn);
  await again.ok("Page.navigate", { url: after.url }, itsPage);
  await again.until(itsPage, "document.title", after.signedIn);
  expect(next.broker.snapshot("t-visit")?.sites?.origins).toEqual([]);
}, 60_000);

/** Holds the store of the next recordings until `gate` opens. */
function slowStore(r: Rig) {
  const gate = Promise.withResolvers<void>();
  const host = (r.broker as unknown as { host: { recordings: { open(meta: unknown): Promise<Recording> } } }).host;
  const store = host.recordings;
  const stored: string[] = [];
  host.recordings = {
    ...store,
    open: async (meta) => {
      const rec = await store.open(meta);
      const end = rec.end.bind(rec);
      rec.end = async (...args) => {
        await gate.promise;
        const done = await end(...args);
        stored.push((meta as { sessionId: string }).sessionId);
        return done;
      };
      return rec;
    },
  };
  return { gate, stored };
}

test.skipIf(!chrome)("a session's end answers once its sign-ins are saved; its recording is stored after, and a new session opens meanwhile", async () => {
  const s = site();
  const { r, ws } = await session([]);
  await r.call("session_end", {}, "t-visit");
  await r.broker.finished("t-visit");
  const store = slowStore(r);
  const { d: d2, page: p2 } = await open(r);
  await d2.ok("Page.navigate", { url: s.url }, p2);
  await d2.until(p2, "document.title", s.signedOut);
  await d2.ok("Runtime.evaluate", { expression: `localStorage.setItem("token", "mine"); 1` }, p2);
  const ended = await r.call("session_end", {}, "t-visit");
  expect(ended.result).toMatchObject({ files: [], signins: "Its sign-ins are saved: your bot's next sessions open signed in to them." });
  expect(ws.state.set?.origins).toMatchObject([{ origin: s.url, items: [["token", "mine"]] }]);
  expect(store.stored).toEqual([]);
  let over = false;
  const finished = r.broker.finished("t-visit").then(() => (over = true));

  // The agent's next session opens signed in while the last one's recording is still on its way.
  const { d: d3, page: p3 } = await open(r);
  await d3.ok("Page.navigate", { url: s.url }, p3);
  await d3.until(p3, "document.title", s.signedIn);
  expect(over).toBe(false);
  store.gate.resolve();
  await finished;
  expect(store.stored).toEqual([String(ended.result!.sessionId)]);
}, 60_000);

test.skipIf(!chrome)("a node that stops waits for a recording still being stored, and a host that can't keep the browser's computer has the end wait for it", async () => {
  const { r } = await session([]);
  await r.call("session_end", {}, "t-visit");
  const store = slowStore(r);
  await open(r);
  const host = (r.broker as unknown as { host: { answersEarly?: boolean } }).host;
  host.answersEarly = false;
  let answered = false;
  const waited = r.call("session_end", {}, "t-visit").then((e) => ((answered = true), e));
  await Bun.sleep(300);
  expect(answered).toBe(false);
  store.gate.resolve();
  expect(store.stored).toEqual([String((await waited).result!.sessionId)]);

  host.answersEarly = true;
  const next = slowStore(r);
  await open(r);
  const ended = await r.call("session_end", {}, "t-visit");
  let stopped = false;
  const stopping = r.broker.shutdown().then(() => (stopped = true));
  await Bun.sleep(100);
  expect(stopped).toBe(false);
  next.gate.resolve();
  await stopping;
  expect(next.stored).toEqual([String(ended.result!.sessionId)]);
}, 60_000);

test.skipIf(!chrome)("a recording without its video, of a browser that didn't close cleanly, is still stored after the end's answer, and says why", async () => {
  const s = site();
  const { r, d, page } = await session([]);
  const { broker } = r;
  await d.ok("Page.navigate", { url: s.url }, page);
  await d.until(page, "document.title", s.signedOut);
  const at = new Date().toISOString();
  const kind = { type: "command", command: "agent-browser snapshot", exitCode: 0 };
  r.node.area("items").ended("t-visit", { id: "1", status: "completed", title: "", startedAt: at, completedAt: at, updatedAt: at, kind } as never);
  const { browser } = (broker as unknown as { sessions: Map<string, { browser: { close?: () => Promise<void> } }> }).sessions.get("t-visit")!;
  const close = browser.close!.bind(browser);
  browser.close = async () => {
    await close();
    throw new Error("still closing");
  };
  const ended = await r.call("session_end", {}, "t-visit");
  expect(ended.result).toMatchObject({ files: [] });
  await broker.finished("t-visit");
  const id = String(ended.result!.sessionId);
  const said = () => r.link.calls.filter((c) => c.op === "browser_session" && c.args.sessionId === id).map((c) => c.args);
  await eventually(() => said().some((a) => a.state === "recorded"));
  expect(uploaded(r.link, id)).toContain("agent-browser snapshot");
  expect(String(said().at(-1)!.note)).toStartWith("no video: ");
}, 60_000);

test.skipIf(!chrome || !canHold())("a box's Chrome is up after two commands in its box, its bridge started with it, and nothing of Chrome's sees the bridge's cookie", async () => {
  const was = BOX_DIR;
  const dir = mkdtempSync(join(tmpdir(), "fleetd-box-"));
  setBoxDir(dir);
  cleanups.push(() => {
    setBoxDir(was);
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "fleetd"), `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "../src/main.ts")}' "$@"\n`, { mode: 0o755 });
  const runs: string[] = [];
  const box = { ...localBox, run: ((o) => (runs.push(String(o.argv.at(-1))), localBox.run(o))) as typeof localBox.run };
  const b = await boxChrome(box, [], { chrome: chrome!, rtc: { sessionId: "B1", rtc: () => {}, input: () => {} } });
  cleanups.push(() => b.close!());
  expect(b.rtcLink).toBeDefined();
  expect(runs).toHaveLength(2);
  expect(String((await b.cdp.version()).product)).toContain("Chrome/");
  const session = readFileSync(join(b.handle!.dir, "session.pid"), "utf8").trim();
  expect(readFileSync(`/proc/${session}/environ`, "utf8")).not.toContain("FLEETD_RTC_COOKIE");
}, 60_000);

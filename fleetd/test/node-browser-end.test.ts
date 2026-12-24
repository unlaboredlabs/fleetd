// A browser session's end that answers once its sign-ins are saved (node/browser/broker.ts `answersEarly`), its Chrome
// closed and its recording stored after (`finished`), on a real Chrome and a made-up site.
import { afterEach, expect, test } from "bun:test";
import { chrome, driver, eventually, rig, type Rig, signinsWorkspace, uploaded, wireSignins } from "./browser_rig.ts";
import { noSharedPlaywright } from "./helpers.ts";
import type { Recording } from "../src/node/browser/recording.ts";

noSharedPlaywright();

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** A site whose title says whether it is signed in. */
function site() {
  const page = `<!doctype html><title></title><script>document.title = localStorage.getItem("token") === null ? "out" : "in"</script>`;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } }) });
  cleanups.push(() => void server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, signedIn: "in", signedOut: "out" };
}

/** A browser session of a bot with nothing saved yet. */
async function session() {
  const r = await rig();
  cleanups.push(r.done);
  const ws = signinsWorkspace();
  wireSignins(r, ws);
  const { d, page } = await open(r);
  return { r, ws, d, page };
}

async function open(r: Rig) {
  const started = await r.call("session_start", { purpose: "a visit" }, "t-visit");
  if (started.error) throw new Error(started.error.message);
  const d = await driver(String(started.result!.cdp));
  cleanups.push(() => d.close());
  return { d, page: await d.page() };
}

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
  const { r, ws } = await session();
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
  const { r } = await session();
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
  const { r, d, page } = await session();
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

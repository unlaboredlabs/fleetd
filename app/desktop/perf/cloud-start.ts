// The web app's cold start on a real fleetd cloud, timed in Google Chrome at 2×: a fresh browser profile each run
// (an empty cache, no service worker, no kept account) holding only a saved sign-in's cookies, from navigation until
// the first chat (the lead's) shows its words. Prints a line per run (with what Cloudflare's edge answered for the
// page's files), p50 and p95, and with --waterfall each run's requests, the socket's frames and calls (sent and
// answered, by id), and when the chat was drawn: where a cold start spends its time.
//   node perf/cloud-start.ts --session <storage state .json> [--origin https://app.fleetd.dev] [--runs 22] [--waterfall]
//     [--fresh-browser] (a new Chrome per run, as a batch's first load is)
//     [--cold-edge] (each file asked with a query of its own, so Cloudflare's edge has none of them: a first load after
//     a deploy, or in a city where no one loaded the app lately)
//     [--dir <out/web>[,<another out/web>]] (the page and its files from local builds, everything else from the cloud: a
//     build not deployed yet timed against the cloud's own server, beside the deployed one's build to compare)
import fs from "node:fs";
import path from "node:path";
import { chromium, type Browser, type BrowserContext } from "@playwright/test";

const args = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : (args[at + 1] ?? fallback);
};
const origin = arg("origin", "https://app.fleetd.dev");
const RUNS = Number(arg("runs", "22"));
const sessionFile = arg("session", "");
if (sessionFile === "") throw new Error("--session <storage state .json>: the saved sign-in");
const state = JSON.parse(fs.readFileSync(sessionFile, "utf8")) as { cookies: Parameters<BrowserContext["addCookies"]>[0] };
const host = new URL(origin).hostname;
// Only the app's own cookies: the sign-in provider's play no part in a load.
const cookies = state.cookies.filter((c) => c.domain === host || (c.domain?.startsWith(".") === true && host.endsWith(c.domain)));

// Several, comma-separated: taken in turn run by run, each with its own p50 and p95, so the cloud's load at the time
// weighs on each alike.
const dirs = arg("dir", "").split(",").filter((d) => d !== "").map((d) => path.resolve(d));
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json", ".wasm": "application/wasm" };
const read = new Map<string, Buffer>();
/** A file of `dir` as the cloud answers it (plain: Playwright hands a body over as it is), or null for the cloud's own. */
const local = (dir: string, pathname: string): { status: number; headers: Record<string, string>; body: Buffer } | null => {
  if (pathname.startsWith("/web/") || pathname.startsWith("/t/")) return null;
  const want = path.join(dir, path.normalize(pathname));
  const file = want.startsWith(dir) && fs.existsSync(want) && fs.statSync(want).isFile() ? want : path.join(dir, "index.html");
  let body = read.get(file);
  if (body === undefined) {
    body = fs.readFileSync(file);
    read.set(file, body);
  }
  const headers = { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream", "cache-control": pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-store" };
  return { status: 200, headers, body };
};

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] ?? 0;
};

const launch = () => chromium.launch({ channel: "chrome", headless: true });
const browser: Browser | null = args.includes("--fresh-browser") ? null : await launch();
const shown: number[] = [];
const byDir = new Map(dirs.map((d) => [d, [] as number[]]));
for (let run = 0; run < RUNS; run++) {
  const own = browser ?? (await launch());
  const context = await own.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, serviceWorkers: "block" });
  await context.addCookies(cookies);
  const page = await context.newPage();
  if (args.includes("--cold-edge"))
    await page.route(`${origin}/assets/**`, (route) => route.continue({ url: `${route.request().url()}?edge=${String(Date.now())}-${String(run)}` }));
  const dir = dirs[run % dirs.length];
  if (dir !== undefined)
    await page.route(`${origin}/**`, async (route) => {
      const got = local(dir, new URL(route.request().url()).pathname);
      await (got === null ? route.continue() : route.fulfill(got));
    });
  await page.addInitScript(() => {
    const marks: Record<string, number> = {};
    (window as unknown as { __perf: typeof marks }).__perf = marks;
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        marks["socket asked"] ??= performance.now();
        const send = this.send.bind(this);
        this.send = (data: Parameters<WebSocket["send"]>[0]) => {
          const tool = typeof data === "string" ? (/"tool":"(\w+)"/u.exec(data)?.[1] ?? /"t":"(\w+)"/u.exec(data)?.[1] ?? "?") : "binary";
          const id = typeof data === "string" ? (/"id":"?([\w-]+)/u.exec(data)?.[1] ?? "") : "";
          marks[`sent ${tool} id=${id} #${String(Object.keys(marks).length)}`] = performance.now();
          send(data);
        };
        this.addEventListener("open", () => (marks["socket open"] ??= performance.now()));
        this.addEventListener("message", (e: MessageEvent) => {
          const t = typeof e.data === "string" ? `${/"t":"(\w+)"/u.exec(e.data)?.[1] ?? "?"} id=${/"id":"?([\w-]+)/u.exec(e.data)?.[1] ?? ""} ${String(e.data.length)}B` : "binary";
          marks[`socket ${t} #${String(Object.keys(marks).length)}`] = performance.now();
        });
      }
    };
    const frame = () => {
      const c = document.querySelector('[aria-label="Conversation with the lead"]');
      if (document.querySelector("nav") !== null) marks["drawn: nav"] ??= performance.now();
      if (c !== null) marks["drawn: conversation box"] ??= performance.now();
      if ((c?.textContent.length ?? 0) > 0) marks["drawn: conversation words"] ??= performance.now();
      if ((c?.textContent.length ?? 0) > 40) return void (marks["drawn: usable"] ??= performance.now());
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) marks[`long task ${e.duration.toFixed(0)} ms #${String(Object.keys(marks).length)}`] = e.startTime;
    }).observe({ type: "longtask", buffered: true });
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) marks[`mark ${e.name}`] ??= e.startTime;
    }).observe({ type: "mark", buffered: true });
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  const asked = new Map<string, { url: string; at: number; done?: number; kb?: number; cache?: string | undefined; ttfb?: number; proto?: string | undefined }>();
  cdp.on("Network.requestWillBeSent", (e: { requestId: string; request: { url: string }; timestamp: number }) => {
    asked.set(e.requestId, { url: e.request.url.replace(origin, ""), at: e.timestamp });
  });
  cdp.on("Network.responseReceived", (e: { requestId: string; response: { headers: Record<string, string>; protocol?: string; timing?: { sendEnd: number; receiveHeadersEnd: number } } }) => {
    const r = asked.get(e.requestId);
    if (r === undefined) return;
    const h = Object.fromEntries(Object.entries(e.response.headers).map(([k, v]) => [k.toLowerCase(), v]));
    r.cache = h["cf-cache-status"];
    r.proto = e.response.protocol;
    if (e.response.timing) r.ttfb = e.response.timing.receiveHeadersEnd - e.response.timing.sendEnd;
  });
  cdp.on("Network.loadingFinished", (e: { requestId: string; encodedDataLength: number; timestamp: number }) => {
    const r = asked.get(e.requestId);
    if (r !== undefined) Object.assign(r, { done: e.timestamp, kb: e.encodedDataLength / 1024 });
  });
  const start = Date.now();
  await page.goto(`${origin}/`, { waitUntil: "commit" });
  await page.waitForFunction(() => (document.querySelector('[aria-label="Conversation with the lead"]')?.textContent.length ?? 0) > 40, undefined, { timeout: 60_000, polling: 16 });
  const ms = Date.now() - start;
  shown.push(ms);
  byDir.get(dir ?? "")?.push(ms);
  const rows = [...asked.values()].sort((a, b) => a.at - b.at);
  const t0 = rows[0]?.at ?? 0;
  const before = rows.filter((r) => r.done !== undefined && (r.done - t0) * 1000 <= ms);
  const misses = before.filter((r) => r.cache === "MISS").length;
  const hits = before.filter((r) => r.cache === "HIT").length;
  const kb = before.reduce((s, r) => s + (r.kb ?? 0), 0);
  console.log(`run ${String(run + 1)}${dir === undefined ? "" : ` (${path.basename(dir)})`}: ${String(ms)} ms, ${String(before.length)} requests, ${kb.toFixed(0)} KB, edge ${String(hits)} hit / ${String(misses)} miss`);
  if (args.includes("--waterfall")) {
    const marks = await page.evaluate(() => (window as unknown as { __perf: Record<string, number> }).__perf);
    for (const [what, at] of Object.entries(marks).sort((a, b) => a[1] - b[1]).filter(([, at]) => at <= ms)) console.log(`  ${at.toFixed(0).padStart(5)} ms ${what}`);
    for (const r of rows.filter((x) => (x.at - t0) * 1000 <= ms))
      console.log(
        `  ${((r.at - t0) * 1000).toFixed(0).padStart(5)} → ${r.done === undefined ? "  ...." : ((r.done - t0) * 1000).toFixed(0).padStart(5)} ms ${(r.kb ?? 0).toFixed(1).padStart(6)} KB ttfb ${(r.ttfb ?? 0).toFixed(0).padStart(4)} ${(r.cache ?? "-").padEnd(7)} ${r.proto ?? ""} ${r.url.slice(0, 60)}`,
      );
  }
  await context.close();
  if (browser === null) await own.close();
}
if (dirs.length > 1)
  for (const [d, xs] of byDir) console.log(`== ${d}: p50 ${String(pct(xs, 50))} ms, p95 ${String(pct(xs, 95))} ms, max ${String(Math.max(...xs))} (${String(xs.length)} runs: ${xs.join(", ")})`);
console.log(`== cold start: p50 ${String(pct(shown, 50))} ms, p95 ${String(pct(shown, 95))} ms, max ${String(Math.max(...shown))} (${String(shown.length)} runs: ${shown.join(", ")})`);
await browser?.close();

// The web app's first load, timed in Google Chrome at 2× against a stand-in for fleetd cloud: `node perf/web.ts`
// after `pnpm build:web` and `pnpm fixtures`. The stand-in serves out/web over HTTP/2 with brotli and long-cached
// assets, as the cloud does; answers /web/session signed out or signed in (one team); and plays a fixture's hub on
// the team's socket (/t/<team>/app): `ready`, its snapshot and events at once, as the cloud signs a socket in by its
// cookie, and its answers to calls. Each case loads with
// an empty cache on a throttled line (DevTools' Fast 3G and Slow 4G, the launch sweep's), until the sign-in page shows
// Sign in, or the first chat shows its words. Prints a line per run and the medians.
//   node perf/web.ts [--runs 5] [--net fast3g,slow4g,fast] [--case signin,chat] [--fixture chat-waiting] [--settle ms]
//     [--waterfall] [--shot <path prefix>] [--serve [chat]] [--port <n>] [--dir <out/web of another build>]
//     [--calls] [--queue <workers>:<ms>]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type http from "node:http";
import http2 from "node:http2";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import { chromium } from "@playwright/test";
import { WebSocketServer } from "ws";

const desktopDir = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : (args[at + 1] ?? fallback);
};
const webDir = path.resolve(arg("dir", path.join(desktopDir, "out", "web")));
const RUNS = Number(arg("runs", "5"));
const NETS = arg("net", "fast3g,slow4g,fast").split(",");
const CASES = arg("case", "signin,chat").split(",");
const FIXTURE = arg("fixture", "chat-waiting");
/** --calls: each call on the socket, when asked and answered (from the upgrade). */
const CALLS = args.includes("--calls");
/** --queue <workers>:<ms>: calls answered as the cloud's kept connections do (FRONT_MAX of them), not at once. */
const QUEUE = ((q) => (q === "" ? null : { workers: Number(q.split(":")[0]), ms: Number(q.split(":")[1]) }))(arg("queue", ""));

/** DevTools' presets as the launch sweep set them: 1.44 Mbit/s down, 675 kbit/s up. */
const THROUGHPUT = { downloadThroughput: ((1.6 * 1024 * 1024) / 8) * 0.9, uploadThroughput: ((750 * 1024) / 8) * 0.9 };
const NETWORKS: Record<string, { latency: number; downloadThroughput: number; uploadThroughput: number } | null> = {
  fast3g: { latency: 562.5, ...THROUGHPUT },
  slow4g: { latency: 150, ...THROUGHPUT },
  fast: null,
};

const TEAM = "team_perf";
const fixture = JSON.parse(fs.readFileSync(path.join(desktopDir, "fixtures", `${FIXTURE}.json`), "utf8")) as {
  frames: Array<{ t: string; afterMs?: number } & Record<string, unknown>>;
  calls: Array<{ tool: string; input?: unknown; outcome: { ok: true; output: unknown } | { ok: false; error: Record<string, unknown> } }>;
};

/** As fixture.ts matches a call's input: every field of `part` in `whole`. */
const matches = (part: unknown, whole: unknown): boolean => {
  if (part === null || typeof part !== "object") return Object.is(part, whole);
  if (whole === null || typeof whole !== "object") return false;
  if (Array.isArray(part)) return Array.isArray(whole) && part.length === whole.length && part.every((p, i) => matches(p, whole[i]));
  return Object.entries(part).every(([k, v]) => k in whole && matches(v, (whole as Record<string, unknown>)[k]));
};

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
};
const packed = new Map<string, Buffer>();
const brotli = (file: string, body: Buffer) => {
  let out = packed.get(file);
  if (out === undefined) {
    out = brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
    packed.set(file, out);
  }
  return out;
};

// Packed before the first run, so no run waits on brotli.
const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
for (const file of walk(webDir)) if (!/\.(png|ico|woff2)$/u.test(file)) brotli(file, fs.readFileSync(file));

const certDir = fs.mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "fleetd-web-perf-"));
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-keyout", path.join(certDir, "key.pem"), "-out", path.join(certDir, "cert.pem")], { stdio: "ignore" });

let signedIn = false;
const misses = new Set<string>();
const server = http2.createSecureServer({ key: fs.readFileSync(path.join(certDir, "key.pem")), cert: fs.readFileSync(path.join(certDir, "cert.pem")), allowHTTP1: true }, (req, res) => {
  const url = new URL(req.url, "https://localhost");
  if (url.pathname === "/web/session") {
    res.writeHead(signedIn ? 200 : 401, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(signedIn ? JSON.stringify({ email: "perf@example.com", teams: [{ id: TEAM, name: "Perf", url: "https://localhost" }] }) : "{}");
    return;
  }
  const asset = path.join(webDir, path.normalize(url.pathname));
  const file = asset.startsWith(webDir) && fs.existsSync(asset) && fs.statSync(asset).isFile() ? asset : null;
  if (file === null && (url.pathname.startsWith("/t/") || url.pathname.startsWith("/web/"))) {
    misses.add(`${req.method} ${url.pathname}`);
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "not_found", message: "Not in the stand-in." }));
    return;
  }
  const at = file ?? path.join(webDir, "index.html");
  const body = fs.readFileSync(at);
  const ext = path.extname(at);
  const headers: Record<string, string> = {
    "content-type": TYPES[ext] ?? "application/octet-stream",
    "cache-control": url.pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-store",
  };
  const compress = /br/u.test(req.headers["accept-encoding"] ?? "") && !/\.(png|ico|woff2)$/u.test(at);
  if (compress) headers["content-encoding"] = "br";
  res.writeHead(200, headers);
  res.end(compress ? brotli(at, body) : body);
});

/** The fixture's hub on the team's socket, as the cloud passes it through. */
const sockets = new WebSocketServer({ noServer: true });
// With allowHTTP1, an HTTP/1.1 upgrade comes as http's own (the browser asks a socket over HTTP/1.1).
server.on("upgrade", (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
  if (!(req.url ?? "").startsWith(`/t/${TEAM}/app`)) {
    socket.destroy();
    return;
  }
  sockets.handleUpgrade(req, socket, head, (ws) => {
    const opened = Date.now();
    // --queue: the cloud's calls take a connection each from the few kept for a person's requests, first come first
    // served, and hold it for their round trips: `workers` at once, `ms` each.
    let busy = 0;
    const waiting: Array<() => void> = [];
    const queued = (reply: () => void): void => {
      if (QUEUE === null) return reply();
      if (busy >= QUEUE.workers) return void waiting.push(() => queued(reply));
      busy++;
      setTimeout(() => {
        busy--;
        reply();
        waiting.shift()?.();
      }, QUEUE.ms);
    };
    const send = (frame: object) => ws.send(JSON.stringify(frame));
    const replay = () => {
      let at = 0;
      for (const { afterMs, ...frame } of fixture.frames) {
        at += afterMs ?? 0;
        const out = (): void => {
          if (frame.t === "snapshot") send({ t: "snapshot", ...(frame["snapshot"] as object) });
          else if (frame.t === "event") send({ t: "event", ...(frame["event"] as object) });
          else if (frame.t === "live") send({ t: "live", ...(frame["frame"] as object) });
          else if (frame.t === "chat_delta") send({ t: "chat_delta", ...(frame["delta"] as object) });
        };
        if (at === 0) out();
        else setTimeout(out, at);
      }
    };
    // As fleetd cloud signs a socket in by its cookie: `ready` and the snapshot right after the upgrade, and the
    // client's `auth` and `snapshot` that follow taken as answered.
    send({ t: "ready", protocol: 1, features: [] });
    replay();
    let early: "auth" | "snapshot" | "none" = "auth";
    ws.on("message", (data: Buffer) => {
      const frame = JSON.parse(data.toString("utf8")) as { t: string; id?: string; tool?: string; input?: unknown };
      const was = early;
      early = was === "auth" && frame.t === "auth" ? "snapshot" : "none";
      if (was === "auth" && frame.t === "auth") return;
      if (was === "snapshot" && frame.t === "snapshot") return;
      if (frame.t === "auth") send({ t: "ready", protocol: 1, features: [] });
      else if (frame.t === "snapshot") replay();
      else if (frame.t === "ping") send({ t: "pong" });
      else if (frame.t === "call") {
        const answer = fixture.calls.find((c) => c.tool === frame.tool && (c.input === undefined || matches(c.input, frame.input)));
        const reply = () => {
          if (CALLS) console.log(`  ${String(Date.now() - opened).padStart(5)} ms answered ${frame.tool ?? ""}`);
          if (answer === undefined) send({ t: "error", id: frame.id, code: "not_found", message: `no answer for ${frame.tool ?? ""}` });
          else if (answer.outcome.ok) send({ t: "result", id: frame.id, output: answer.outcome.output });
          else send({ t: "error", id: frame.id, ...answer.outcome.error });
        };
        if (CALLS) console.log(`  ${String(Date.now() - opened).padStart(5)} ms asked ${frame.tool ?? ""} ${JSON.stringify(frame.input ?? {}).slice(0, 80)}`);
        if (QUEUE === null) reply();
        else queued(reply);
      }
    });
  });
});

await new Promise<void>((resolve) => server.listen(Number(arg("port", "0")), "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
const origin = `https://localhost:${port}`;

// --serve: the stand-in alone, signed out (or `--serve chat`), for Lighthouse or a person's browser; stopped by a signal.
if (args.includes("--serve")) {
  signedIn = arg("serve", "") === "chat";
  console.log(`serving ${webDir} at ${origin}/`);
  await new Promise<never>(() => undefined);
}

const browser = await chromium.launch({ channel: "chrome", args: ["--ignore-certificate-errors", "--host-resolver-rules=MAP localhost 127.0.0.1"] });
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? NaN;

for (const which of CASES) {
  signedIn = which === "chat";
  for (const net of NETS) {
    const shown: number[] = [];
    for (let run = 0; run < RUNS; run++) {
      // A fresh context each run: an empty cache, no service worker, no kept session (cache.ts).
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, serviceWorkers: "block" });
      const page = await context.newPage();
      // When the socket opened and first heard from the workspace, for --waterfall.
      await page.addInitScript(() => {
        const marks: Record<string, number> = {};
        (window as unknown as { __perf: typeof marks }).__perf = marks;
        const Native = window.WebSocket;
        window.WebSocket = class extends Native {
          constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols);
            marks["socket asked"] ??= performance.now();
            this.addEventListener("open", () => (marks["socket open"] ??= performance.now()));
            this.addEventListener("message", (e: MessageEvent) => {
              const t = /"t":"(\w+)"/u.exec(String(e.data))?.[1] ?? "?";
              marks[`socket ${t}`] ??= performance.now();
            });
          }
        };
      });
      const cdp = await context.newCDPSession(page);
      await cdp.send("Network.enable");
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: false });
      const conditions = NETWORKS[net];
      if (conditions !== undefined && conditions !== null) await cdp.send("Network.emulateNetworkConditions", { offline: false, ...conditions });
      let bytes = 0;
      let requests = 0;
      /** Each request's address, and when it was asked and done (CDP's seconds), for --waterfall. */
      const asked = new Map<string, { url: string; at: number; done?: number; kb?: number }>();
      cdp.on("Network.requestWillBeSent", (e: { requestId: string; request: { url: string }; timestamp: number }) => {
        asked.set(e.requestId, { url: e.request.url.replace(origin, ""), at: e.timestamp });
      });
      cdp.on("Network.loadingFinished", (e: { requestId: string; encodedDataLength: number; timestamp: number }) => {
        bytes += e.encodedDataLength;
        requests++;
        const r = asked.get(e.requestId);
        if (r !== undefined) Object.assign(r, { done: e.timestamp, kb: e.encodedDataLength / 1024 });
      });
      const start = Date.now();
      await page.goto(`${origin}/`, { waitUntil: "commit" });
      if (which === "signin") await page.getByRole("button", { name: "Sign in" }).first().waitFor({ state: "visible", timeout: 120_000 });
      else
        await page.waitForFunction(() => (document.querySelector('[aria-label="Conversation with the lead"]')?.textContent.length ?? 0) > 40, undefined, { timeout: 120_000, polling: 16 });
      const ms = Date.now() - start;
      // --settle <ms>: what the page loads once the chat has shown (its idle loads), counted too.
      const settle = Number(arg("settle", "0"));
      const before = { requests, bytes };
      if (settle > 0) await page.waitForTimeout(settle);
      const later = settle > 0 ? `; ${String(requests - before.requests)} requests, ${String(Math.round((bytes - before.bytes) / 1024))} KB in the ${String(settle)} ms after` : "";
      const shot = arg("shot", "");
      if (shot !== "" && run === 0) await page.screenshot({ path: `${shot}-${which}-${net}.png` });
      shown.push(ms);
      if (args.includes("--waterfall") && run === 0) {
        const rows = [...asked.values()].sort((a, b) => a.at - b.at);
        const t0 = rows[0]?.at ?? 0;
        const marks = await page.evaluate(() => (window as unknown as { __perf: Record<string, number> }).__perf);
        for (const [what, at] of Object.entries(marks)) console.log(`  ${at.toFixed(0).padStart(5)} ms ${what}`);
        for (const r of rows)
          console.log(`  ${((r.at - t0) * 1000).toFixed(0).padStart(5)} → ${r.done === undefined ? "  ...." : ((r.done - t0) * 1000).toFixed(0).padStart(5)} ms ${(r.kb ?? 0).toFixed(1).padStart(6)} KB ${r.url.slice(0, 70)}`);
      }
      console.log(`${which} ${net} run ${String(run + 1)}: ${String(ms)} ms, ${String(before.requests)} requests, ${String(Math.round(before.bytes / 1024))} KB${later}`);
      await context.close();
    }
    console.log(`== ${which} ${net}: median ${String(median(shown))} ms (${shown.join(", ")})`);
  }
}
if (misses.size > 0) console.log(`not in the stand-in: ${[...misses].join(", ")}`);
await browser.close();
server.close();
fs.rmSync(certDir, { recursive: true, force: true });

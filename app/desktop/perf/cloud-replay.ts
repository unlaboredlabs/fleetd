// A finished screen's replay opened on a real fleetd cloud, timed in Google Chrome at 2×: the web app is up (the lead's
// chat shows its words), then each recorded screen's replay is opened by its link from its project's list of screens,
// on a fresh page each time (nothing of its recording read yet), until its first picture is on screen (the
// `screen.replay` mark, timing.ts; for a build from before it, its <video>'s first picture) and until its whole video
// is here. Prints a line per replay: when its first picture showed, the recording reads (browser_recording_get) asked
// before it, and when its last piece came; with --waterfall each read, sent and answered, with its size.
//   node perf/cloud-replay.ts --session <storage state .json> [--origin https://app.fleetd.dev] [--runs 3] [--waterfall]
//     [--only <session id>[,<another>]] [--dir <out/web>] (the page and its files from a local build, everything else
//     from the cloud: a build not deployed yet against the cloud's own recordings, as cloud-start.ts does)
import fs from "node:fs";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "@playwright/test";

const args = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : (args[at + 1] ?? fallback);
};
const origin = arg("origin", "https://app.fleetd.dev");
const RUNS = Number(arg("runs", "3"));
const only = arg("only", "").split(",").filter((x) => x !== "");
const sessionFile = arg("session", "");
if (sessionFile === "") throw new Error("--session <storage state .json>: the saved sign-in");
const state = JSON.parse(fs.readFileSync(sessionFile, "utf8")) as { cookies: Parameters<BrowserContext["addCookies"]>[0] };
const host = new URL(origin).hostname;
const cookies = state.cookies.filter((c) => c.domain === host || (c.domain?.startsWith(".") === true && host.endsWith(c.domain)));
const dir = arg("dir", "") === "" ? undefined : path.resolve(arg("dir", ""));
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png", ".wasm": "application/wasm" };

type Read = { id: string; file: string; offset: number; sent: number; answered?: number; bytes?: number };
type Recording = { machineId: string; projectId: string; id: string; kind: string; files: { file: string; bytes: number }[] };

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] ?? 0;
};

const browser = await chromium.launch({ channel: "chrome", headless: true });

/** A fresh page with the app up, its socket's recording reads logged. */
async function open(): Promise<{ page: Page; context: BrowserContext }> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, serviceWorkers: "block" });
  await context.addCookies(cookies);
  const page = await context.newPage();
  if (dir !== undefined)
    await page.route(`${origin}/**`, async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname.startsWith("/web/") || pathname.startsWith("/t/")) return route.continue();
      const want = path.join(dir, path.normalize(pathname));
      const file = want.startsWith(dir) && fs.existsSync(want) && fs.statSync(want).isFile() ? want : path.join(dir, "index.html");
      await route.fulfill({ status: 200, headers: { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" }, body: fs.readFileSync(file) });
    });
  await page.addInitScript(() => {
    const w = window as unknown as { __reads: Read[]; __socks: WebSocket[]; __answers: Record<string, unknown> };
    w.__reads = [];
    w.__socks = [];
    w.__answers = {};
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        w.__socks.push(this);
        const send = this.send.bind(this);
        this.send = (data: Parameters<WebSocket["send"]>[0]) => {
          if (typeof data === "string" && data.includes('"browser_recording_get"')) {
            const f = JSON.parse(data) as { id: string; input: { file: string; offset?: number } };
            w.__reads.push({ id: f.id, file: f.input.file, offset: f.input.offset ?? 0, sent: performance.now() });
          }
          send(data);
        };
        this.addEventListener("message", (e: MessageEvent) => {
          if (typeof e.data !== "string") return;
          const id = /"id":"([\w-]+)"/u.exec(e.data)?.[1];
          if (id === undefined) return;
          if (id.startsWith("measure-")) w.__answers[id] = JSON.parse(e.data);
          const r = w.__reads.find((x) => x.id === id);
          if (r !== undefined) Object.assign(r, { answered: performance.now(), bytes: e.data.length });
        });
      }
    };
  });
  await page.goto(`${origin}/`);
  await page.waitForFunction(() => (document.querySelector('[aria-label="Conversation with the lead"]')?.textContent.length ?? 0) > 40, undefined, { timeout: 60_000 });
  return { page, context };
}

/** A tool's answer over the app's own socket. */
const call = (page: Page, tool: string, input: unknown) =>
  page.evaluate(
    async ([tool, input]) => {
      const w = window as unknown as { __socks: WebSocket[]; __answers: Record<string, { output?: unknown }> };
      const id = `measure-${Math.random().toString(36).slice(2)}`;
      w.__socks.find((s) => s.readyState === WebSocket.OPEN)?.send(JSON.stringify({ t: "call", id, tool, input }));
      while (w.__answers[id] === undefined) await new Promise((r) => setTimeout(r, 5));
      return w.__answers[id].output;
    },
    [tool, input] as const,
  );

// The recordings: every project's recorded screens.
const first = await open();
const status = (await call(first.page, "fleetd_status", {})) as { projects: { machineId: string; projectId: string }[] };
const recordings: Recording[] = [];
for (const p of status.projects) {
  const got = (await call(first.page, "browser_sessions", { projectRef: { machineId: p.machineId, projectId: p.projectId } })) as {
    sessions?: { sessionId: string; kind: string; state: string; files?: { file: string; bytes: number }[] }[];
  };
  for (const x of got.sessions ?? [])
    if (x.state === "recorded" && x.files !== undefined && (only.length === 0 || only.includes(x.sessionId)))
      recordings.push({ machineId: p.machineId, projectId: p.projectId, id: x.sessionId, kind: x.kind, files: x.files });
}
await first.context.close();
console.log(`${String(recordings.length)} recordings: ${recordings.map((r) => `${r.kind} ${r.id}`).join(", ")}`);

const shown: number[] = [];
for (const r of recordings) {
  const mine: number[] = [];
  for (let run = 0; run < RUNS; run++) {
    const { page, context } = await open();
    // From its project's list of screens, its rows read, as a click on one (or on a chat's card of it) is.
    await page.evaluate((hash) => (window.location.hash = hash), `#/project/${r.machineId}/${r.projectId}/sessions`);
    await page.waitForTimeout(2_000);
    const t0 = await page.evaluate(() => {
      const at = performance.now();
      performance.mark("measure.click");
      return at;
    });
    await page.evaluate((hash) => (window.location.hash = hash), `#/project/${r.machineId}/${r.projectId}/sessions/${r.id}`);
    // Its mark, or for a build from before it (the cloud's, to compare), a <video> with its first picture.
    const frame = (await (
      await page.waitForFunction(
        () =>
          performance.getEntriesByName("screen.replay")[0]?.startTime ??
          ([...document.querySelectorAll("video")].some((v) => v.readyState >= 2) ? performance.now() : false),
        undefined,
        { timeout: 120_000, polling: 16 },
      )
    ).jsonValue()) as number;
    // Then the rest of its video, read as it plays (or whole first, before this change).
    await page
      .waitForFunction(() => {
        const reads = (window as unknown as { __reads: Read[] }).__reads;
        return reads.length > 0 && reads.every((x) => x.answered !== undefined) && performance.now() - Math.max(...reads.map((x) => x.answered ?? 0)) > 1500;
      }, undefined, { timeout: 300_000, polling: 100 })
      .catch(() => undefined);
    const reads = (await page.evaluate(() => (window as unknown as { __reads: Read[] }).__reads)).map((x) => ({ ...x, sent: x.sent - t0, answered: (x.answered ?? Number.NaN) - t0 }));
    const ms = Math.round(frame - t0);
    const before = reads.filter((x) => x.sent <= ms);
    const last = Math.round(Math.max(...reads.map((x) => x.answered)));
    mine.push(ms);
    shown.push(ms);
    console.log(
      `${r.kind} ${r.id} run ${String(run + 1)}: first picture ${String(ms)} ms after ${String(before.length)} reads (${before.map((x) => `${x.file}@${String(x.offset / 1024)}K`).join(" ")}), all ${String(reads.length)} reads in by ${String(last)} ms`,
    );
    if (args.includes("--waterfall"))
      for (const x of reads.sort((a, b) => a.sent - b.sent))
        console.log(`  ${x.sent.toFixed(0).padStart(6)} → ${x.answered.toFixed(0).padStart(6)} ms ${((x.bytes ?? 0) / 1024).toFixed(0).padStart(5)} KB ${x.file}@${String(x.offset)}`);
    await context.close();
  }
  console.log(`== ${r.kind} ${r.id} (${r.files.map((f) => `${f.file} ${String(f.bytes)} B`).join(", ")}): first picture p50 ${String(pct(mine, 50))} ms, max ${String(Math.max(...mine))}`);
}
console.log(`== first picture over all: p50 ${String(pct(shown, 50))} ms, p95 ${String(pct(shown, 95))} ms (${String(shown.length)} replays)`);
await browser.close();

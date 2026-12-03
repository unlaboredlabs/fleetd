// Opening chats on a real fleetd cloud, recorded frame by frame in Google Chrome at 2× (1440×900, a Retina Mac's size):
// what each frame from the click on shows, and whether anything in it moves. A fresh browser profile signs in with a
// saved session's cookies and opens on its chat; then each chat of the sidebar is clicked in turn (cold: never opened
// in this page), then each again (warm), then the page reloads and each is opened again (after a reload: only what the
// browser keeps).
//
// Each open prints:
//   - first frame: when the clicked chat's title and messages were first drawn, and how many frames in between showed
//     neither the chat before nor the clicked one's messages (blank: a "Loading…" line, an empty stage);
//   - full: when the visible rows last changed (a row, a height, a picture loading), within --settle ms;
//   - moved: the most any row on screen moved between two frames from the first frame with messages on, px (CSS);
//   - last: how far the visible last message moved from where it rests, px, and whether it was there in the first frame;
//   - CLS: Chrome's layout-shift entries from the click on, counted with those after input (a click is input, and
//     Chrome leaves the next 500 ms out of its own score).
//   node perf/cloud-chat-open.ts --session <storage state .json> [--origin https://app.fleetd.dev] [--settle 2500]
//     [--only <chat name>[,<another>]] [--phases cold,warm,reload] [--hover <ms>] (the pointer rests on a chat that long
//     before the click, as a hand does; 0: Playwright's own move and click) [--shots <dir>] (each open's frames as
//     drawn, from CDP's screencast, and a filmstrip PNG of them) [--json <file>] [--dir <out/web>] (the page and its
//     files from a local build, everything else from the cloud: a build not deployed yet, as cloud-start.ts does)
import fs from "node:fs";
import path from "node:path";
import { chromium, type BrowserContext, type CDPSession, type Page } from "@playwright/test";
import { chatButtons, chatTitle, openFromSidebar, type Open } from "./frames.ts";

const args = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : (args[at + 1] ?? fallback);
};
const origin = arg("origin", "https://app.fleetd.dev");
const SETTLE = Number(arg("settle", "2500"));
const HOVER = Number(arg("hover", "0"));
const only = arg("only", "").split(",").filter((x) => x !== "");
const phases = arg("phases", "cold,warm,reload").split(",");
const shots = arg("shots", "") === "" ? undefined : path.resolve(arg("shots", ""));
const sessionFile = arg("session", "");
if (sessionFile === "") throw new Error("--session <storage state .json>: the saved sign-in");
const state = JSON.parse(fs.readFileSync(sessionFile, "utf8")) as { cookies: Parameters<BrowserContext["addCookies"]>[0] };
const host = new URL(origin).hostname;
const cookies = state.cookies.filter((c) => c.domain === host || (c.domain?.startsWith(".") === true && host.endsWith(c.domain)));
const dir = arg("dir", "") === "" ? undefined : path.resolve(arg("dir", ""));
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png", ".wasm": "application/wasm", ".webmanifest": "application/manifest+json" };

const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, serviceWorkers: "block" });
await context.addCookies(cookies);
const page: Page = await context.newPage();
if (dir !== undefined)
  await page.route(`${origin}/**`, async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.startsWith("/web/") || pathname.startsWith("/t/")) return route.continue();
    const want = path.join(dir, path.normalize(pathname));
    const file = want.startsWith(dir) && fs.existsSync(want) && fs.statSync(want).isFile() ? want : path.join(dir, "index.html");
    await route.fulfill({ status: 200, headers: { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" }, body: fs.readFileSync(file) });
  });
const ready = async () => {
  await page.goto(`${origin}/`);
  await page.waitForFunction(() => (document.querySelector('[aria-label="Conversation with the lead"]')?.textContent.length ?? 0) > 40, undefined, { timeout: 60_000 });
  await page.waitForTimeout(2000);
};
await ready();
const chats = (await page.evaluate(chatButtons)).map((c) => c.name);
const list = only.length > 0 ? chats.filter((c) => only.includes(c)) : chats;
console.log(`chats: ${list.join(", ")}`);

let cdp: CDPSession | undefined;
const shotFrames: { at: number; data: string }[] = [];
if (shots !== undefined) {
  fs.mkdirSync(shots, { recursive: true });
  cdp = await context.newCDPSession(page);
  cdp.on("Page.screencastFrame", (e) => {
    shotFrames.push({ at: (e.metadata.timestamp ?? 0) * 1000, data: e.data });
    void cdp?.send("Page.screencastFrameAck", { sessionId: e.sessionId }).catch(() => undefined);
  });
}

/**
 * Lays an open's frames out in a grid, each 640 px wide with its ms from the click, into one PNG: the frame before the
 * click, each frame drawn after it until the one after the open's last change (`fullMs`), at most 9.
 */
async function filmstrip(file: string, frames: { at: number; data: string }[], clickEpoch: number, fullMs: number): Promise<void> {
  const shown = frames.filter((f, i) => i === 0 || f.at - clickEpoch <= fullMs + 40).slice(0, 9);
  if (shown.length === 0) return;
  const strip = await browser.newPage({ viewport: { width: 3 * 652, height: 400 }, deviceScaleFactor: 1 });
  const cells = shown
    .map((f, i) => `<figure><img src="data:image/jpeg;base64,${f.data}"><figcaption>${i === 0 ? "before the click" : `${(f.at - clickEpoch).toFixed(0)} ms after the click`}</figcaption></figure>`)
    .join("");
  await strip.setContent(
    `<style>body{margin:0;padding:6px;display:grid;grid-template-columns:repeat(${String(Math.min(3, shown.length))},640px);gap:6px;background:#fff;font:16px system-ui}figure{margin:0}img{width:640px;height:400px;border:1px solid #888;display:block}figcaption{text-align:center;padding:2px}</style>${cells}`,
  );
  await strip.screenshot({ path: file, fullPage: true });
  await strip.close();
}

const results: (Open & { readonly phase: string })[] = [];
let current = await page.evaluate(chatTitle);
const open = async (chat: string, phase: string) => {
  shotFrames.length = 0;
  if (cdp !== undefined) await cdp.send("Page.startScreencast", { format: "jpeg", quality: 70, everyNthFrame: 1 });
  let clickEpoch = 0;
  const { open: opened, frames, clickAt } = await openFromSidebar(page, chat, current, { settleMs: SETTLE, hoverMs: HOVER, onPress: () => (clickEpoch = Date.now()) });
  if (cdp !== undefined && shots !== undefined) {
    await cdp.send("Page.stopScreencast");
    const slug = `${phase}-${chat.replace(/\W+/gu, "-").toLowerCase()}`;
    // From a frame before the click to the last frame that changed.
    const from = shotFrames.findLastIndex((f) => f.at < clickEpoch);
    const kept = shotFrames.slice(Math.max(0, from)).filter((f) => f.at - clickEpoch < SETTLE);
    kept.forEach((f, i) => fs.writeFileSync(path.join(shots, `${slug}-${String(i).padStart(2, "0")}-${(f.at - clickEpoch).toFixed(0)}ms.jpg`), Buffer.from(f.data, "base64")));
    await filmstrip(path.join(shots, `${slug}.png`), kept, clickEpoch, opened.fullMs);
  }
  const r = { ...opened, phase };
  current = chat;
  results.push(r);
  console.log(
    `${phase.padEnd(6)} ${chat.padEnd(16)} first ${String(r.firstMs).padStart(4)} ms, blank frames ${String(r.blank).padStart(2)}, full ${String(r.fullMs).padStart(4)} ms, moved ${String(r.movedPx).padStart(4)} px, last ${String(r.lastPx).padStart(4)} px${r.lastInFirst ? "" : " (not in the first frame)"}, CLS ${String(r.cls)}`,
  );
  if (args.includes("--frames")) {
    // Each frame that differs from the one before: its rows, id@top+height and their first words.
    let was = "";
    for (const f of frames) {
      const rows = f.rows.map((x) => `${String(x.id)}@${x.top.toFixed(0)}+${x.height.toFixed(0)} ${JSON.stringify(x.words.slice(0, 22))}`).join(" ");
      const line = `${f.screen.padEnd(12)} ${f.title.slice(0, 14).padEnd(14)} pending ${String(f.pending)} scroll ${f.scroll.join("/")} ${rows === "" ? f.stage.slice(0, 40) : rows}`;
      if (line !== was) console.log(`    ${(f.t - clickAt).toFixed(0).padStart(5)} ${line}`);
      was = line;
    }
  }
  await page.waitForTimeout(300);
};

// Each chat is opened from another: the one before it in the list (the first, from the last).
const order = (xs: readonly string[]) => xs.filter((c) => c !== current).concat(xs.filter((c) => c === current));
if (phases.includes("cold")) for (const c of order(list)) await open(c, "cold");
if (phases.includes("warm")) for (const c of order(list)) await open(c, "warm");
if (phases.includes("reload")) {
  await ready();
  current = await page.evaluate(chatTitle);
  for (const c of order(list)) await open(c, "reload");
}
for (const phase of phases) {
  const rs = results.filter((r) => r.phase === phase);
  if (rs.length === 0) continue;
  const max = (k: keyof Open) => Math.max(...rs.map((r) => Number(r[k])));
  console.log(
    `== ${phase}: ${String(rs.length)} opens; blank frames in ${String(rs.filter((r) => r.blank > 0).length)}; first frame max ${String(max("firstMs"))} ms; full max ${String(max("fullMs"))} ms; moved max ${String(max("movedPx"))} px; last message max ${String(max("lastPx"))} px; CLS max ${String(max("cls"))}`,
  );
}
if (arg("json", "") !== "") fs.writeFileSync(arg("json", ""), JSON.stringify(results, null, 2));
await browser.close();

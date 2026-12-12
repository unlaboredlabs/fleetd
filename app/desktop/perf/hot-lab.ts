// The hot-update lab: the real app (a test build, over the sessions fixture's storefront) with renderer hot updates on
// (renderer-hot-app.ts FLEETD_HOT_LAB_CERT: a key of its own and a loopback feed), through what a person does while a
// compatible page arrives. A draft in the chat, a session in a second window; the update comes in, and the person reads
// on without input past the quiet moments the earlier policy reloaded at; a third window opens; the app quits and reopens offline; then its page's files are
// tampered with and it reopens offline again. It prints, for each step, what each window painted (the lab page's
// marker, else the app's own page), its page loads since it opened, whether the draft is intact, the bytes the feed
// served and the time to a usable window, and exits non-zero on any lost draft, unsolicited reload, blank window or
// rollback of the (sound) new page.
//
//   pnpm build:test && node fixtures/build.ts && xvfb-run -a node perf/hot-lab.ts [label]
//
// HOT_LAB_KEEP=1 keeps its temporary directory (the app's state and log) for a look afterwards.
// Nothing leaves the machine: the feed is a loopback server over a temporary directory, the key is made per run, and
// the app runs on its own temporary state with the fixture's hub (perf/app.ts).
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { cpSync, existsSync, mkdirSync, watch as watchDir, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { devtoolsPort, launch, openChat, type Launched } from "./app.ts";
import { SESSION } from "../fixtures/sessions/ids.ts";

const desktopDir = path.resolve(import.meta.dirname, "..");
const label = process.argv[2] ?? "this tree";
const VERSION = "0.0.1+lab";
const MARK = "fleetd-lab-page";
const STOREFRONT = { machineId: "devbox", projectId: "dcffccea-c5a7-40a6-940d-7f70239ffa22" };
const DRAFT = "Draft kept across the update";

const work = mkdtempSync(path.join(tmpdir(), "fleetd-hot-lab-"));
const state = path.join(work, "state");
const feedDir = path.join(work, "feed");
mkdirSync(feedDir);

// The lab's own signing key; the app trusts it only through FLEETD_HOT_LAB_CERT, which only a test build reads.
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const cert = path.join(work, "cert.pem");
writeFileSync(cert, publicKey.export({ type: "spki", format: "pem" }));

// The compatible page: this build's own page with a marker, beside the same main and preload (so the same contract).
const outB = path.join(work, "out");
mkdirSync(outB);
for (const part of ["main", "preload"]) symlinkSync(path.join(desktopDir, "out", part), path.join(outB, part));
cpSync(path.join(desktopDir, "out", "renderer"), path.join(outB, "renderer"), { recursive: true });
const index = path.join(outB, "renderer", "index.html");
writeFileSync(index, readFileSync(index, "utf8").replace("<title>", `<meta name="${MARK}" content="${VERSION}" />\n    <title>`));
const staged = path.join(work, "staged");
const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: desktopDir, encoding: "utf8" }).trim();
const cli = (...args: Array<string>) =>
  execFileSync(process.execPath, ["scripts/renderer-bundle.ts", ...args], {
    cwd: desktopDir,
    encoding: "utf8",
    env: { PATH: process.env["PATH"] ?? "", UPDATES_PRIVATE_KEY_PEM: privateKey.export({ type: "pkcs8", format: "pem" }).toString() },
  });
process.stdout.write(cli("pack", outB, VERSION, staged, "--generation", "1", "--commit", commit));
cli("sign", staged);

// The feed: nothing until the update is published; every byte it serves is counted.
let served = 0;
const server = createServer((request, response) => {
  const name = path.basename(new URL(request.url ?? "/", "http://lab").pathname);
  let body: Buffer;
  try {
    body = readFileSync(path.join(feedDir, name));
  } catch {
    response.writeHead(404).end();
    return;
  }
  served += body.length;
  response.writeHead(200).end(body);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
const feed = `http://127.0.0.1:${String(typeof address === "object" && address !== null ? address.port : 0)}`;
const publish = () => {
  for (const name of readdirSync(staged)) if (name !== "payload.json") cpSync(path.join(staged, name), path.join(feedDir, name));
};

interface Window {
  readonly name: string;
  readonly page: Page;
  /** The document's performance.timeOrigin when first seen: a reload starts a new document, with another. */
  readonly origin: number;
}
const failures: Array<string> = [];
const rows: Array<Record<string, string | number | boolean>> = [];

const start = async (): Promise<{ app: Launched; browser: Browser; at: number }> => {
  const at = performance.now();
  const app = launch({ debug: true, dir: state, env: { FLEETD_FIXTURE: "sessions-preview", FLEETD_HOT_LAB_CERT: cert, FLEETD_BASE_URL: feed } });
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${String(await devtoolsPort(app))}`);
  return { app, browser, at };
};

const watch = async (name: string, page: Page): Promise<Window> => ({ name, page, origin: await page.evaluate(() => performance.timeOrigin) });

const mainPage = async (browser: Browser): Promise<Page> => {
  for (;;) {
    const page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith("app://fleetd/index.html"));
    if (page !== undefined) return page;
    await browser.contexts()[0]?.waitForEvent("page");
  }
};

/** Waits for the app's log (index.ts: FLEETD_HOME's logs/app.log, perf/app.ts) to have a line matching `pattern`, woken by its writes. */
const logged = (pattern: RegExp, timeoutMs: number): Promise<void> => {
  const dir = path.join(state, "fleetd", "logs");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "app.log");
  return new Promise((resolve, reject) => {
    const check = () => {
      if (!existsSync(file) || !pattern.test(readFileSync(file, "utf8"))) return;
      done();
      resolve();
    };
    const watcher = watchDir(dir, check);
    const timer = setTimeout(() => {
      done();
      reject(new Error(`the app logged no ${String(pattern)} within ${String(timeoutMs)} ms`));
    }, timeoutMs);
    const done = () => {
      watcher.close();
      clearTimeout(timer);
    };
    check();
  });
};

const painted = (page: Page) => page.evaluate((mark) => document.querySelector(`meta[name="${mark}"]`)?.getAttribute("content") ?? "app's own", MARK);
const blank = (page: Page) => page.evaluate(() => (document.getElementById("root")?.childElementCount ?? 0) === 0);
const draftOf = (page: Page) => page.getByLabel("Message the lead").evaluate((e) => (e instanceof HTMLTextAreaElement ? e.value : e.textContent));

const record = async (step: string, windows: ReadonlyArray<Window>, extra: Record<string, string | number | boolean> = {}) => {
  for (const w of windows) {
    const reloaded = (await w.page.evaluate(() => performance.timeOrigin)) !== w.origin;
    const row = { step, window: w.name, painted: await painted(w.page), reloaded, blank: await blank(w.page), ...extra };
    rows.push(row);
    if (row.blank) failures.push(`${step}: ${w.name} is blank`);
    if (reloaded) failures.push(`${step}: ${w.name} reloaded on its own`);
  }
};

/** Opens `session` in a window of its own (sessions/windows.ts showWindow) and waits for it to draw. */
const openSession = async (page: Page, browser: Browser, session: string): Promise<Page> => {
  const opened = browser.contexts()[0]?.waitForEvent("page");
  type App = { fleetd: { app: { sessionWindow: (r: object) => Promise<void> } } };
  await page.evaluate((r) => (globalThis as unknown as App).fleetd.app.sessionWindow(r), { ...STOREFRONT, session });
  const second = await opened;
  if (second === undefined) throw new Error("no second window");
  await second.waitForFunction(() => (document.getElementById("root")?.childElementCount ?? 0) > 0);
  return second;
};

/**
 * The person reads without touching fleetd past both of the quiet moments the earlier policy reloaded a stale window
 * at (in-use.ts RELOAD_WAIT: 60 s with a fleetd window in front, 10 s away), as the interruption review's protocol has
 * it. Not a wait for the app: nothing here depends on it but whether a window reloads in the meantime.
 */
const READ_MS = 65_000;

try {
  // 1. Online, nothing published: a draft in the chat, and a session in a second window.
  let { app, browser } = await start();
  const one = await watch("chat", await mainPage(browser));
  const { composer } = await openChat(one.page);
  await composer.click();
  await one.page.keyboard.type(DRAFT);
  const two = await watch("session", await openSession(one.page, browser, SESSION.checkout));
  await record("before the update", [one, two]);

  // 2. The update comes in while both windows are open; the second is minimized and brought back.
  publish();
  app.child.kill("SIGUSR2");
  await logged(new RegExp(`The window page ${VERSION.replace(/[.+]/gu, "\\$&")} is in`, "u"), 60_000);
  const bytes = served;
  await new Promise((resolve) => setTimeout(resolve, READ_MS));
  // 3. A new window: it loads the new page, usable without a native install.
  const asked = performance.now();
  const three = await watch("new window", await openSession(one.page, browser, SESSION.payouts));
  const newWindowMs = Math.round(performance.now() - asked);
  const draft = await draftOf(one.page);
  if (draft !== DRAFT) failures.push(`the draft reads ${JSON.stringify(draft)}`);
  await record("after the update", [one, two], { draftIntact: draft === DRAFT, feedBytes: bytes });
  await record("after the update", [three], { usableMs: newWindowMs });

  // 4. Quit, and reopen offline: the page taken last, with no network.
  await browser.close();
  await app.stop();
  server.close();
  let at: number;
  ({ app, browser, at } = await start());
  const reopened = await watch("reopened offline", await mainPage(browser));
  await openChat(reopened.page);
  await record("reopened offline", [reopened], { usableMs: Math.round(performance.now() - at) });

  // 5. Its page's files changed on disk: the app reopens offline on its own page, not a broken or mixed one.
  await browser.close();
  await app.stop();
  const store = path.join(state, "chromium", "renderer");
  for (const dir of readdirSync(store)) if (dir !== "state.json") writeFileSync(path.join(store, dir, "files", "index.html"), "<html>tampered</html>");
  ({ app, browser, at } = await start());
  const fallen = await watch("tampered, offline", await mainPage(browser));
  await openChat(fallen.page);
  await record("page tampered, offline", [fallen], { usableMs: Math.round(performance.now() - at) });
  if ((await painted(fallen.page)) !== "app's own") failures.push("a tampered page was served");
  await browser.close();
  await app.stop();
} finally {
  // What the app said about its pages: taken, switched, failed or gone back.
  const log = path.join(state, "fleetd", "logs", "app.log");
  const said = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => /window page|Windows load/u.test(line)) : [];
  for (const line of said) {
    console.log(line.replace(/^\S+ /u, ""));
    // The lab's page is sound: one sent back (a death, a failed load, an error on trial) is a false alarm to fix.
    if (/won't be taken again/u.test(line)) failures.push(`the new page was rolled back: ${line.replace(/^.*?: /u, "")}`);
  }
  server.close();
  if (process.env["HOT_LAB_KEEP"] === undefined) rmSync(work, { recursive: true, force: true });
}

console.log(`\n${label}`);
console.table(rows);
if (failures.length > 0) {
  console.log(`FAILED:\n- ${failures.join("\n- ")}`);
  process.exitCode = 1;
} else console.log("no lost draft, unsolicited reload or blank window");

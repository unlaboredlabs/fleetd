// The hot-update lab: the real app (a test build, over the sessions fixture's storefront) with renderer hot updates on
// (renderer-hot-app.ts FLEETD_HOT_LAB_CERT: a key of its own and a loopback feed), through what a person does while
// compatible pages arrive, are confirmed, withdrawn and fail. Every step asserts what each window painted, by two marks
// a lab page carries (its index.html's <meta> and a stylesheet of its own, so a page mixed from two bundles shows).
//
//   1. Online, nothing published: a draft in the chat; a live screen taken over in a window of its own (the active work).
//   2. Page A (generation 1) is published and the app checks (SIGUSR2, what its two-minute check does). The person reads
//      on without input past the quiet moments the earlier policy reloaded at: neither window reloads, the draft and the
//      control stay, and both still paint the app's own page.
//   3. A new window (the session pop-out, as in step 1) paints A, without a native install. The lab waits for the app to
//      confirm A (the window up TRIAL_STABLE_MS: state.json says so), so A is the last good page.
//   4. Quit, and reopen offline: A, with the draft.
//   5. A's files changed on disk: reopened offline, the app's own page, never a broken or mixed one (A's files are put
//      back after).
//   6. Online: page B (generation 2) comes in; then the feed's signed withdrawal list names A, while B is on trial. B is
//      broken (it throws as it loads): a new window on it sends the app back, and A, withdrawn, is not where it goes:
//      the next new window paints the app's own page.
//   7. Quit, and reopen offline: the app's own page, not A (still once good, still once on disk), with the draft.
//
// It exits non-zero on any lost draft or control, unsolicited reload, blank window, wrong or mixed page, or rollback of
// a sound page; it prints a table of each step and what the app logged about its pages.
//
//   pnpm build:test && node fixtures/build.ts && xvfb-run -a node perf/hot-lab.ts [label]     (Linux)
//   pnpm build:test && node fixtures/build.ts && node perf/hot-lab.ts [label]                 (macOS)
//
// HOT_LAB_KEEP=1 keeps its temporary directory (the app's state and log) for a look afterwards.
// Nothing leaves the machine: the feed is a loopback server over a temporary directory, the key is made per run, and
// the app runs on its own temporary state with the fixture's hub (perf/app.ts).
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { cpSync, existsSync, mkdirSync, watch as watchDir, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { devtoolsPort, launch, openChat, type Launched } from "./app.ts";
import { SESSION } from "../fixtures/sessions/ids.ts";

const desktopDir = path.resolve(import.meta.dirname, "..");
const label = process.argv[2] ?? "this tree";
const MARK = "fleetd-lab-page";
const APP_OWN = "app's own";
const STOREFRONT = { machineId: "devbox", projectId: "dcffccea-c5a7-40a6-940d-7f70239ffa22" };
const DRAFT = "Draft kept across the update";

const work = mkdtempSync(path.join(tmpdir(), "fleetd-hot-lab-"));
const state = path.join(work, "state");
const store = path.join(state, "chromium", "renderer");
const feedDir = path.join(work, "feed");
mkdirSync(feedDir);

// The lab's own signing key; the app trusts it only through FLEETD_HOT_LAB_CERT, which only a test build reads.
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const cert = path.join(work, "cert.pem");
writeFileSync(cert, publicKey.export({ type: "spki", format: "pem" }));
const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: desktopDir, encoding: "utf8" }).trim();
const cli = (...args: Array<string>) =>
  execFileSync(process.execPath, ["scripts/renderer-bundle.ts", ...args], {
    cwd: desktopDir,
    encoding: "utf8",
    env: { PATH: process.env["PATH"] ?? "", UPDATES_PRIVATE_KEY_PEM: privateKey.export({ type: "pkcs8", format: "pem" }).toString() },
  });

interface Staged {
  readonly version: string;
  readonly dir: string;
  readonly sha256: string;
}

/**
 * A compatible page: this build's own page beside the same main and preload (so the same contract), marked with
 * `version` twice (a <meta>, and a stylesheet of its own that sets --fleetd-lab-page), packed and signed as the release
 * does it. A `broken` one also loads, after the app's entry, a module that throws.
 */
const stage = (version: string, generation: number, broken = false): Staged => {
  const name = version.replace(/[^\w.-]/gu, "_");
  const out = path.join(work, `out-${name}`);
  mkdirSync(out);
  for (const part of ["main", "preload"]) symlinkSync(path.join(desktopDir, "out", part), path.join(out, part));
  cpSync(path.join(desktopDir, "out", "renderer"), path.join(out, "renderer"), { recursive: true });
  writeFileSync(path.join(out, "renderer", "assets", `lab-${name}.css`), `:root { --fleetd-lab-page: "${version}"; }\n`);
  if (broken) writeFileSync(path.join(out, "renderer", "assets", "lab-broken.js"), `throw new Error("the lab's broken page ${version}");\n`);
  const index = path.join(out, "renderer", "index.html");
  const html = readFileSync(index, "utf8")
    .replace("<title>", `<meta name="${MARK}" content="${version}" />\n    <link rel="stylesheet" href="./assets/lab-${name}.css" />\n    <title>`)
    .replace("</head>", broken ? `  <script type="module" src="./assets/lab-broken.js"></script>\n  </head>` : "</head>");
  writeFileSync(index, html);
  const dir = path.join(work, `staged-${name}`);
  process.stdout.write(cli("pack", out, version, dir, "--generation", String(generation), "--commit", commit));
  cli("sign", dir);
  const payload = JSON.parse(readFileSync(path.join(dir, "payload.json"), "utf8")) as { sha256: string };
  return { version, dir, sha256: payload.sha256 };
};
const A = stage("0.0.1+lab-good", 1);
const B = stage("0.0.2+lab-broken", 2, true);

// The feed: nothing until a page is published; every byte it serves is counted. Offline is no server at all.
let served = 0;
let server: Server | null = null;
let feed = "http://127.0.0.1:9";
const online = async (): Promise<void> => {
  server = createServer((request, response) => {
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
  const s = server;
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const address = s.address();
  feed = `http://127.0.0.1:${String(typeof address === "object" && address !== null ? address.port : 9)}`;
};
const offline = () => {
  server?.close();
  server = null;
};
const publish = (page: Staged) => {
  for (const name of readdirSync(page.dir)) if (name !== "payload.json") cpSync(path.join(page.dir, name), path.join(feedDir, name));
};
const withdraw = (pages: ReadonlyArray<Staged>) => {
  const list = path.join(work, "withdrawn.json");
  writeFileSync(list, JSON.stringify({ withdrawn: pages.map((p) => p.sha256), floor: 0 }));
  cli("sign-withdrawn", list, path.join(feedDir, "renderer-withdrawn.json"));
};

interface Window {
  readonly name: string;
  readonly page: Page;
  /** The document's performance.timeOrigin when first seen: a reload starts a new document, with another. */
  readonly origin: number;
}
const failures: Array<string> = [];
const rows: Array<Record<string, string | number | boolean>> = [];

/** The app running now, stopped in the end whatever happened (else it outlives the lab, on a closed stderr). */
const running: { now: { app: Launched; browser?: Browser } | null } = { now: null };
const start = async (): Promise<{ app: Launched; browser: Browser; at: number }> => {
  const at = performance.now();
  const app = launch({ debug: true, dir: state, env: { FLEETD_FIXTURE: "sessions-preview", FLEETD_HOT_LAB_CERT: cert, FLEETD_BASE_URL: feed } });
  running.now = { app };
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${String(await devtoolsPort(app))}`);
  running.now = { app, browser };
  return { app, browser, at };
};
const stop = async (app: Launched, browser?: Browser) => {
  running.now = null;
  await browser?.close().catch(() => undefined);
  await app.stop();
};

/** Waits for the page to draw; how many times it navigated before it did (a launch's own), which the table shows. */
const drawn = async (page: Page): Promise<number> => {
  for (let navigations = 0; ; navigations++) {
    try {
      await page.waitForFunction(() => (document.getElementById("root")?.childElementCount ?? 0) > 0, undefined, { timeout: 30_000 });
      return navigations;
    } catch (error) {
      if (navigations > 3 || !String(error).includes("Execution context was destroyed")) throw error;
      await page.waitForLoadState("domcontentloaded");
    }
  }
};
const watch = async (name: string, page: Page): Promise<Window> => {
  const early = await drawn(page);
  if (early > 0) rows.push({ step: "(opening)", window: name, navigatedBeforeDrawn: early });
  return { name, page, origin: await page.evaluate(() => performance.timeOrigin) };
};

const mainPage = async (browser: Browser): Promise<Page> => {
  for (;;) {
    const page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith("app://fleetd/index.html"));
    if (page !== undefined) return page;
    await browser.contexts()[0]?.waitForEvent("page");
  }
};

/** Waits, woken by the writes to `file`'s directory, for `test` to hold of its text. */
const until = (file: string, test: (text: string) => boolean, what: string, timeoutMs: number): Promise<void> => {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  return new Promise((resolve, reject) => {
    const check = () => {
      if (!existsSync(file) || !test(readFileSync(file, "utf8"))) return;
      done();
      resolve();
    };
    const watcher = watchDir(dir, check);
    const timer = setTimeout(() => {
      done();
      reject(new Error(`no ${what} within ${String(timeoutMs)} ms`));
    }, timeoutMs);
    const done = () => {
      watcher.close();
      clearTimeout(timer);
    };
    check();
  });
};
const appLog = path.join(state, "fleetd", "logs", "app.log");
const escape = (s: string) => s.replace(/[.+]/gu, "\\$&");
/** The app's log (index.ts: FLEETD_HOME's logs/app.log) has a line matching `pattern`. */
const logged = (pattern: RegExp, timeoutMs: number) => until(appLog, (text) => pattern.test(text), `log line ${String(pattern)}`, timeoutMs);
interface StoreState {
  readonly active: string | null;
  readonly confirmed: boolean;
  readonly revoked: ReadonlyArray<string>;
}
/** The store's state.json (renderer-store.ts) satisfies `test`. */
const stored = (test: (s: StoreState) => boolean, what: string, timeoutMs: number) =>
  until(path.join(store, "state.json"), (text) => {
    try {
      return test(JSON.parse(text) as StoreState);
    } catch {
      return false;
    }
  }, what, timeoutMs);

/** What the window painted, by both marks: its <meta>, and the stylesheet's --fleetd-lab-page ("app's own" for none). */
const painted = (page: Page) =>
  page.evaluate(
    ([mark, own]) => {
      const meta = document.querySelector(`meta[name="${mark}"]`)?.getAttribute("content") ?? own;
      const css = getComputedStyle(document.documentElement).getPropertyValue("--fleetd-lab-page").trim().replace(/^"|"$/gu, "") || own;
      return meta === css ? meta : `mixed: ${meta} / ${css}`;
    },
    [MARK, APP_OWN] as const,
  );
const blank = (page: Page) => page.evaluate(() => (document.getElementById("root")?.childElementCount ?? 0) === 0);
const draftOf = (page: Page) => page.getByLabel("Message the lead").evaluate((e) => (e instanceof HTMLTextAreaElement ? e.value : e.textContent));
/** Whether the person still has the screen they took over (SessionView: "you’re in control", and Hand back). */
const inControl = async (page: Page) => (await page.getByText("you’re in control").count()) > 0 && (await page.getByRole("button", { name: "Hand back" }).count()) > 0;

const record = async (step: string, windows: ReadonlyArray<Window>, expected: string, extra: Record<string, string | number | boolean> = {}) => {
  for (const w of windows) {
    const reloaded = (await w.page.evaluate(() => performance.timeOrigin)) !== w.origin;
    const row = { step, window: w.name, painted: await painted(w.page), reloaded, blank: await blank(w.page), ...extra };
    rows.push(row);
    if (row.blank) failures.push(`${step}: ${w.name} is blank`);
    if (reloaded) failures.push(`${step}: ${w.name} reloaded on its own`);
    if (row.painted !== expected) failures.push(`${step}: ${w.name} painted ${row.painted}, not ${expected}`);
  }
};
const expectDraft = async (step: string, page: Page): Promise<boolean> => {
  const draft = await draftOf(page);
  if (draft !== DRAFT) failures.push(`${step}: the draft reads ${JSON.stringify(draft)}`);
  return draft === DRAFT;
};

/**
 * Opens `session` in a window of its own, as its screen's "Take over in its own window" and "Show its window" do
 * (sessions/windows.ts showWindow: the preload's fleetd.app.sessionWindow), and waits for it to draw.
 */
const openSession = async (page: Page, browser: Browser, session: string): Promise<Page> => {
  const opened = browser.contexts()[0]?.waitForEvent("page");
  type App = { fleetd: { app: { sessionWindow: (r: object) => Promise<void> } } };
  await page.evaluate((r) => (globalThis as unknown as App).fleetd.app.sessionWindow(r), { ...STOREFRONT, session });
  const window = await opened;
  if (window === undefined) throw new Error("no window opened");
  await window.waitForFunction(() => (document.getElementById("root")?.childElementCount ?? 0) > 0);
  return window;
};
/** Opens a new session window and times it to a usable page. */
const newWindow = async (name: string, page: Page, browser: Browser, session: string) => {
  const asked = performance.now();
  const w = await watch(name, await openSession(page, browser, session));
  return { w, ms: Math.round(performance.now() - asked) };
};

/**
 * The person reads without touching fleetd past both of the quiet moments the earlier policy reloaded a stale window
 * at (in-use.ts RELOAD_WAIT: 60 s with a fleetd window in front, 10 s away), as the interruption review's protocol has
 * it. Not a wait for the app: nothing here depends on it but whether a window reloads in the meantime.
 */
const READ_MS = 65_000;
/** Longer than TRIAL_STABLE_MS (renderer-hot.ts), which a page must stay up for the app to confirm it. */
const CONFIRM_MS = 120_000;
const isIn = (p: Staged) => new RegExp(`The window page ${escape(p.version)} is in`, "u");
const keyed = (s: StoreState, p: Staged) => s.active !== null && s.active.endsWith(`-${p.sha256.slice(0, 16)}`);

try {
  // 1. Online, nothing published: a draft in the chat, and a live screen taken over in a window of its own.
  await online();
  let { app, browser, at } = await start();
  const chat = await watch("chat", await mainPage(browser));
  const { composer } = await openChat(chat.page);
  await composer.click();
  await chat.page.keyboard.type(DRAFT);
  const screen = await watch("screen", await openSession(chat.page, browser, SESSION.checkout));
  await screen.page.getByRole("button", { name: "Take over", exact: true }).click();
  await screen.page.getByRole("button", { name: "Hand back" }).waitFor();
  await record("1 before any update", [chat, screen], APP_OWN);

  // 2. A comes in while both windows are open, and the person reads on.
  publish(A);
  app.child.kill("SIGUSR2");
  await logged(isIn(A), 60_000);
  const bytes = served;
  await new Promise((resolve) => setTimeout(resolve, READ_MS));
  const control = await inControl(screen.page);
  if (!control) failures.push("2: the taken-over screen is no longer in the person's control");
  await record("2 A arrived, read on", [chat, screen], APP_OWN, { draft: await expectDraft("2", chat.page), inControl: control, feedBytes: bytes });

  // 3. A new window paints A; the app confirms A once that window stays up.
  const three = await newWindow("new window", chat.page, browser, SESSION.payouts);
  await record("3 new window", [three.w], A.version, { usableMs: three.ms });
  await stored((s) => keyed(s, A) && s.confirmed, `A confirmed`, CONFIRM_MS);
  await record("3 A confirmed", [chat, screen], APP_OWN, { draft: await expectDraft("3", chat.page), inControl: await inControl(screen.page) });
  await record("3 A confirmed", [three.w], A.version);

  // 4. Quit, and reopen offline: A, with the draft.
  await stop(app, browser);
  offline();
  ({ app, browser, at } = await start());
  const four = await watch("main", await mainPage(browser));
  await openChat(four.page);
  await record("4 reopened offline", [four], A.version, { usableMs: Math.round(performance.now() - at), draft: await expectDraft("4", four.page) });
  await stop(app, browser);

  // 5. A's files changed on disk: the app's own page, offline. A's files are put back after.
  const kept = path.join(work, "store-kept");
  cpSync(store, kept, { recursive: true });
  for (const dir of readdirSync(store)) if (dir !== "state.json") writeFileSync(path.join(store, dir, "files", "index.html"), "<html>tampered</html>");
  ({ app, browser, at } = await start());
  const five = await watch("main", await mainPage(browser));
  await openChat(five.page);
  await record("5 A tampered, offline", [five], APP_OWN, { usableMs: Math.round(performance.now() - at) });
  await stop(app, browser);
  rmSync(store, { recursive: true, force: true });
  cpSync(kept, store, { recursive: true });

  // 6. Online: B comes in, A is withdrawn while B is on trial, and B fails in a new window: back to the app's own, not A.
  await online();
  ({ app, browser } = await start());
  const six = await watch("main", await mainPage(browser));
  await openChat(six.page);
  await record("6 relaunched online", [six], A.version);
  publish(B);
  app.child.kill("SIGUSR2");
  await logged(isIn(B), 60_000);
  withdraw([A]);
  app.child.kill("SIGUSR2");
  await stored((s) => s.revoked.includes(A.sha256), "A's withdrawal", 60_000);
  await stored((s) => keyed(s, B), "B still the page new windows load", 1_000);
  const broken = await watch("new window on B", await openSession(six.page, browser, SESSION.share));
  await logged(new RegExp(`The window page ${escape(B.version)} logged an error; back to the app's own page`, "u"), 60_000);
  rows.push({ step: "6 B failed", window: broken.name, painted: await painted(broken.page) });
  const after = await newWindow("next new window", six.page, browser, SESSION.pricing);
  await record("6 after B failed", [after.w], APP_OWN, { usableMs: after.ms });
  await stop(app, browser);

  // 7. Quit, and reopen offline: the app's own page, not A, with the draft; A's files are gone from the store.
  offline();
  ({ app, browser, at } = await start());
  const seven = await watch("main", await mainPage(browser));
  await openChat(seven.page);
  const aOnDisk = readdirSync(store).some((d) => d.endsWith(`-${A.sha256.slice(0, 16)}`));
  if (aOnDisk) failures.push("7: A's files are still in the store");
  await record("7 reopened offline", [seven], APP_OWN, { usableMs: Math.round(performance.now() - at), draft: await expectDraft("7", seven.page), aOnDisk });
  await stop(app, browser);
} finally {
  if (running.now !== null) await stop(running.now.app, running.now.browser);
  // What the app said about its pages: taken, switched, failed or gone back.
  const said = existsSync(appLog) ? readFileSync(appLog, "utf8").split("\n").filter((line) => /window page|Windows load|window keeps|window.s page|didn.t load/u.test(line)) : [];
  for (const line of said) {
    console.log(line.replace(/^\S+ /u, ""));
    // A is sound: sent back for a death, a failed load or an error on trial, it is a false alarm to fix.
    if (new RegExp(`page ${escape(A.version)} .*won't be taken again`, "u").test(line)) failures.push(`A was rolled back: ${line.replace(/^.*?: /u, "")}`);
  }
  offline();
  if (process.env["HOT_LAB_KEEP"] === undefined) rmSync(work, { recursive: true, force: true });
  else console.log(`kept ${work}`);
}

console.log(`\n${label}`);
console.table(rows);
if (failures.length > 0) {
  console.log(`FAILED:\n- ${failures.join("\n- ")}`);
  process.exitCode = 1;
} else console.log("passed: no lost draft or control, unsolicited reload, blank window, wrong or mixed page, or sound page rolled back");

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
// It exits non-zero on any lost draft or control, unsolicited reload, blank or textless window, wrong or mixed page, or
// rollback of a sound page (the draft must be on screen as typed beside the chat's messages, and the control shown); it
// prints a table of each step and what the app logged about its pages.
//
//   pnpm build:hot-lab && node fixtures/build.ts && xvfb-run -a node perf/hot-lab.ts [label]     (Linux)
//   pnpm build:hot-lab && node fixtures/build.ts && node perf/hot-lab.ts [label]                 (macOS)
//
// Only that build (`pnpm build:test` with MAIN_VITE_FLEETD_HOT_LAB=1) trusts the lab's key, and only on the run folder
// below, in the temp folder (src/main/renderer-hot.ts labCertificate): any other test build takes no page.
//
// Its assertions and isolation (the staged pages and their signatures, the loopback feed, the app's environment, how a
// window is judged) are checked without Electron, in a second: `pnpm vitest run perf/hot-lab-kit.test.ts`.
// The run above is still the proof: on Linux and on a Mac, it fails past LAB_MS rather than hang.
//
// HOT_LAB_KEEP=1 keeps its temporary directory (the app's state and log) for a look afterwards.
// Nothing leaves the machine: the feed is a loopback server over a temporary directory, the key is made per run, and
// the app runs on its own temporary state with the fixture's hub (perf/app.ts).
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { devtoolsPort, launch, openChat, type Launched } from "./app.ts";
import {
  APP_OWN,
  failedBackToOwn,
  isPage,
  judge,
  judgeDraft,
  labEnv,
  MARK,
  NO_FEED,
  pageIn,
  paintedOf,
  publish,
  recoveries,
  rollbacks,
  serveFeed,
  stage,
  stored as storedIn,
  until,
  withdraw,
  type Feed,
  type Staged,
  type StoreState,
} from "./hot-lab-kit.ts";
import { SESSION } from "../fixtures/sessions/ids.ts";

const desktopDir = path.resolve(import.meta.dirname, "..");
const label = process.argv[2] ?? "this tree";
const STOREFRONT = { machineId: "devbox", projectId: "dcffccea-c5a7-40a6-940d-7f70239ffa22" };
const DRAFT = "Draft kept across the update";
/** The whole run's bound: past it the lab fails, stops its app and exits (a full run takes about five minutes). */
const LAB_MS = 15 * 60_000;

// The app trusts the lab's key only on state in a run folder so named (renderer-hot.ts HOT_LAB_RUN), certificate in it.
const work = mkdtempSync(path.join(tmpdir(), "fleetd-hot-lab-"));
const state = path.join(work, "state");
const store = path.join(state, "chromium", "renderer");
const feedDir = path.join(work, "feed");
mkdirSync(feedDir);

// The lab's own signing key; the app trusts it only through FLEETD_HOT_LAB_CERT, which only the lab's own build reads.
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const cert = path.join(work, "cert.pem");
writeFileSync(cert, publicKey.export({ type: "spki", format: "pem" }));
const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: desktopDir, encoding: "utf8" }).trim();
const signer = { desktopDir, work, privateKeyPem };
const built = path.join(desktopDir, "out");
const A = stage({ ...signer, built, version: "0.0.1+lab-good", generation: 1, commit });
const B = stage({ ...signer, built, version: "0.0.2+lab-broken", generation: 2, commit, broken: true });

// The feed: nothing until a page is published; every byte it serves is counted. Offline is no server at all.
let feed: Feed | null = null;
const online = async (): Promise<void> => {
  feed = await serveFeed(feedDir);
};
const offline = async () => {
  await feed?.close();
  feed = null;
};

/**
 * What a window must show, with text in it, to be usable: the chat's app (#root), or a session window's live or
 * replayed screen (SessionView.tsx), not the empty placeholder (aria-busy) it shows while that loads.
 */
const CHAT = "#root";
const SESSION_SCREEN = '[data-screen="sessions.live"], [data-screen="sessions.replay"]';

interface Window {
  readonly name: string;
  readonly page: Page;
  /** What it must show to be usable (CHAT, SESSION_SCREEN). */
  readonly shows: string;
  /** The document's performance.timeOrigin when first seen: a reload starts a new document, with another. */
  readonly origin: number;
}
const failures: Array<string> = [];
const rows: Array<Record<string, string | number | boolean>> = [];

/** The app running now, stopped in the end whatever happened (else it outlives the lab, on a closed stderr). */
const running: { now: { app: Launched; browser?: Browser } | null } = { now: null };
const start = async (): Promise<{ app: Launched; browser: Browser; at: number }> => {
  const at = performance.now();
  const app = launch({ debug: true, dir: state, env: labEnv(cert, feed?.url ?? NO_FEED) });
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

/** Whether the window shows `shows` (CHAT, SESSION_SCREEN) with text a person can read: not a frame or an empty shell. */
const usable = (shows: string) => {
  const shown = document.querySelector(shows);
  return shown instanceof HTMLElement && shown.childElementCount > 0 && shown.innerText.trim() !== "";
};
/** The document a window shows: its timeOrigin, and whether it came of a reload (its navigation's type). */
const documentNow = () => ({
  origin: performance.timeOrigin,
  reload: performance.getEntriesByType("navigation").some((n) => (n as PerformanceNavigationTiming).type === "reload"),
});
const destroyed = (error: unknown) => /Execution context was destroyed|navigat/u.test(String(error));
/**
 * Follows a new window from its first document on the app's origin until it is usable. Each new document it starts in
 * the meantime (a reload, or another load: a waitForFunction would follow it quietly) and a document that came of a
 * reload fail the lab: a window opens once (but for one on a broken page, which the app may move off at once).
 */
const watch = async (name: string, page: Page, shows: string, opensOnce = true): Promise<Window> => {
  await page.waitForURL(/^app:\/\/fleetd\//u, { waitUntil: "commit" });
  let first: ReturnType<typeof documentNow> | null = null;
  let documents = 0;
  for (let tries = 0; first === null; tries++) {
    try {
      first = await page.evaluate(documentNow);
    } catch (error) {
      if (tries > 3 || !destroyed(error)) throw error;
      documents++;
      await page.waitForLoadState("domcontentloaded");
    }
  }
  for (let tries = 0; ; tries++) {
    try {
      await page.waitForFunction(usable, shows, { timeout: 30_000 });
      break;
    } catch (error) {
      if (tries > 3 || !destroyed(error)) throw error;
      await page.waitForLoadState("domcontentloaded");
    }
  }
  const now = await page.evaluate(documentNow);
  if (now.origin !== first.origin) documents++;
  if (opensOnce && (documents > 0 || first.reload || now.reload)) {
    rows.push({ step: "(opening)", window: name, newDocuments: documents, reload: first.reload || now.reload });
    failures.push(`${name} loaded again before it was usable (${String(documents)} more document(s)${first.reload || now.reload ? ", a reload" : ""})`);
  }
  return { name, page, shows, origin: now.origin };
};

const mainPage = async (browser: Browser): Promise<Page> => {
  for (;;) {
    const page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith("app://fleetd/index.html"));
    if (page !== undefined) return page;
    await browser.contexts()[0]?.waitForEvent("page");
  }
};

const appLog = path.join(state, "fleetd", "logs", "app.log");
/** The app's log (index.ts: FLEETD_HOME's logs/app.log) has a line matching `pattern`. */
const logged = (pattern: RegExp, timeoutMs: number) => until(appLog, (text) => pattern.test(text), `log line ${String(pattern)}`, timeoutMs);
const stored = (test: (s: StoreState) => boolean, what: string, timeoutMs: number) => storedIn(store, test, what, timeoutMs);

/**
 * What the window shows: what it painted by both marks, whether it is blank (what it must show, CHAT or SESSION_SCREEN,
 * is missing or empty: a loading placeholder is blank), and the text a person sees in that.
 */
const seen = async (w: Window) => {
  const shown = await w.page.evaluate(
    ({ mark, shows }) => {
      const what = document.querySelector(shows);
      return {
        meta: document.querySelector(`meta[name="${mark}"]`)?.getAttribute("content") ?? null,
        css: getComputedStyle(document.documentElement).getPropertyValue("--fleetd-lab-page"),
        blank: !(what instanceof HTMLElement) || what.childElementCount === 0,
        text: what instanceof HTMLElement ? what.innerText.trim() : "",
        origin: performance.timeOrigin,
      };
    },
    { mark: MARK, shows: w.shows },
  );
  return { painted: paintedOf(shown.meta, shown.css), reloaded: shown.origin !== w.origin, blank: shown.blank, text: shown.text };
};
/** Whether the person still has the screen they took over, on screen (SessionView: "you’re in control", and Hand back). */
const inControl = async (page: Page) => (await page.getByText("you’re in control").isVisible()) && (await page.getByRole("button", { name: "Hand back" }).isVisible());
/** Fails the lab at `step` when the person no longer has the screen they took over; whether they have it. */
const expectControl = async (step: string, page: Page): Promise<boolean> => {
  const control = await inControl(page);
  if (!control) failures.push(`${step}: the taken-over screen is no longer in the person's control`);
  return control;
};

const record = async (step: string, windows: ReadonlyArray<Window>, expected: string, extra: Record<string, string | number | boolean> = {}) => {
  for (const w of windows) {
    const now = await seen(w);
    rows.push({ step, window: w.name, painted: now.painted, reloaded: now.reloaded, blank: now.blank, textChars: now.text.length, ...extra });
    failures.push(...judge(step, w.name, now, expected));
  }
};
/** The chat's draft, as typed and on screen, beside messages the person can read in its conversation. */
const expectDraft = async (step: string, page: Page): Promise<boolean> => {
  const composer = page.locator("[data-composer] textarea");
  const value = await composer.evaluate((e) => (e instanceof HTMLTextAreaElement ? e.value : e.textContent));
  const conversation = (await page.getByLabel("Conversation with the bot").innerText()).trim();
  const found = [...judgeDraft(step, DRAFT, value, await composer.isVisible()), ...(conversation === "" ? [`${step}: the conversation shows no messages`] : [])];
  failures.push(...found);
  return found.length === 0;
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
  return window;
};
/** Opens a new session window and times it to its session's screen, shown with text (not its loading placeholder). */
const newWindow = async (name: string, page: Page, browser: Browser, session: string) => {
  const asked = performance.now();
  const w = await watch(name, await openSession(page, browser, session), SESSION_SCREEN);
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
const keyed = (s: StoreState, p: Staged) => isPage(s.active, p);

const journey = async () => {
  // 1. Online, nothing published: a draft in the chat, and a live screen taken over in a window of its own.
  await online();
  let { app, browser } = await start();
  let at: number;
  const chat = await watch("chat", await mainPage(browser), CHAT);
  const { composer } = await openChat(chat.page);
  await composer.click();
  await chat.page.keyboard.type(DRAFT);
  const screen = await watch("screen", await openSession(chat.page, browser, SESSION.checkout), SESSION_SCREEN);
  await screen.page.getByRole("button", { name: "Take over", exact: true }).click();
  await screen.page.getByRole("button", { name: "Hand back" }).waitFor();
  await record("1 before any update", [chat, screen], APP_OWN);

  // 2. A comes in while both windows are open, and the person reads on.
  publish(A, feedDir);
  app.child.kill("SIGUSR2");
  await logged(pageIn(A.version), 60_000);
  const bytes = feed?.served() ?? 0;
  await new Promise((resolve) => setTimeout(resolve, READ_MS));
  await record("2 A arrived, read on", [chat, screen], APP_OWN, { draft: await expectDraft("2", chat.page), inControl: await expectControl("2", screen.page), feedBytes: bytes });

  // 3. A new window paints A; the app confirms A once that window stays up.
  const three = await newWindow("new window", chat.page, browser, SESSION.payouts);
  await record("3 new window", [three.w], A.version, { usableMs: three.ms, inControl: await expectControl("3 new window", screen.page) });
  await stored((s) => keyed(s, A) && s.confirmed, `A confirmed`, CONFIRM_MS);
  await record("3 A confirmed", [chat, screen], APP_OWN, { draft: await expectDraft("3", chat.page), inControl: await expectControl("3 A confirmed", screen.page) });
  await record("3 A confirmed", [three.w], A.version);

  // 4. Quit, and reopen offline: A, with the draft.
  await stop(app, browser);
  await offline();
  ({ app, browser, at } = await start());
  const four = await watch("main", await mainPage(browser), CHAT);
  await openChat(four.page);
  await record("4 reopened offline", [four], A.version, { usableMs: Math.round(performance.now() - at), draft: await expectDraft("4", four.page) });
  await stop(app, browser);

  // 5. A's files changed on disk: the app's own page, offline. A's files are put back after.
  const kept = path.join(work, "store-kept");
  cpSync(store, kept, { recursive: true });
  for (const dir of readdirSync(store)) if (dir !== "state.json") writeFileSync(path.join(store, dir, "files", "index.html"), "<html>tampered</html>");
  ({ app, browser, at } = await start());
  const five = await watch("main", await mainPage(browser), CHAT);
  await openChat(five.page);
  await record("5 A tampered, offline", [five], APP_OWN, { usableMs: Math.round(performance.now() - at) });
  await stop(app, browser);
  rmSync(store, { recursive: true, force: true });
  cpSync(kept, store, { recursive: true });

  // 6. Online: B comes in, A is withdrawn while B is on trial, and B fails in a new window: back to the app's own, not A.
  await online();
  ({ app, browser } = await start());
  const six = await watch("main", await mainPage(browser), CHAT);
  await openChat(six.page);
  await record("6 relaunched online", [six], A.version);
  publish(B, feedDir);
  app.child.kill("SIGUSR2");
  await logged(pageIn(B.version), 60_000);
  withdraw(signer, feedDir, [A]);
  app.child.kill("SIGUSR2");
  await stored((s) => s.revoked.includes(A.sha256), "A's withdrawal", 60_000);
  await stored((s) => keyed(s, B), "B still the page new windows load", 1_000);
  const broken = await watch("new window on B", await openSession(six.page, browser, SESSION.share), SESSION_SCREEN, false);
  await logged(failedBackToOwn(B.version), 60_000);
  rows.push({ step: "6 B failed", window: broken.name, painted: (await seen(broken)).painted });
  const after = await newWindow("next new window", six.page, browser, SESSION.pricing);
  await record("6 after B failed", [after.w], APP_OWN, { usableMs: after.ms });
  await stop(app, browser);

  // 7. Quit, and reopen offline: the app's own page, not A, with the draft; A's files are gone from the store.
  await offline();
  ({ app, browser, at } = await start());
  const seven = await watch("main", await mainPage(browser), CHAT);
  await openChat(seven.page);
  const aOnDisk = readdirSync(store).some((d) => isPage(d, A));
  if (aOnDisk) failures.push("7: A's files are still in the store");
  await record("7 reopened offline", [seven], APP_OWN, { usableMs: Math.round(performance.now() - at), draft: await expectDraft("7", seven.page), aOnDisk });
  await stop(app, browser);
};

let bound: NodeJS.Timeout | undefined;
try {
  await Promise.race([
    journey(),
    new Promise((_, reject) => {
      bound = setTimeout(() => reject(new Error(`the lab ran past ${String(LAB_MS / 60_000)} minutes`)), LAB_MS);
    }),
  ]);
} catch (error) {
  failures.push(`stopped: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  clearTimeout(bound);
  if (running.now !== null) await stop(running.now.app, running.now.browser);
  // What the app said about its pages: taken, switched, failed or gone back.
  const log = existsSync(appLog) ? readFileSync(appLog, "utf8") : "";
  for (const line of log.split("\n").filter((l) => /window page|Windows load|window keeps|window.s page|didn.t load/u.test(l))) console.log(line.replace(/^\S+ /u, ""));
  // A is sound: sent back for a death, a failed load or an error on trial, it is a false alarm to fix.
  for (const line of rollbacks(log, A.version)) failures.push(`A was rolled back: ${line.replace(/^.*?: /u, "")}`);
  // No window loads again on its own: the app's recovery reloading a page that died or didn't load is a disruption,
  // even one before the lab first saw the window (its next document would look like its first).
  for (const line of recoveries(log)) failures.push(`the app loaded a window again: ${line.replace(/^.*?: /u, "")}`);
  await offline();
  if (process.env["HOT_LAB_KEEP"] === undefined) rmSync(work, { recursive: true, force: true });
  else console.log(`kept ${work}`);
}

console.log(`\n${label}`);
console.table(rows);
if (failures.length > 0) {
  console.log(`FAILED:\n- ${failures.join("\n- ")}`);
  process.exitCode = 1;
} else console.log("passed: no lost draft or control, unsolicited reload, blank window, wrong or mixed page, or sound page rolled back");
// Whatever a step left pending when it failed (a wait on a window that is gone) doesn't hold the lab open.
process.exit();

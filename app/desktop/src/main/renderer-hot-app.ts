// Renderer hot updates' wiring to Electron (renderer-hot.ts says what they do): which builds take them, the checks,
// each window's page, and moving open windows off a page the windows went back from at a quiet moment.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { app, BrowserWindow, type WebContents } from "electron";
import { asError } from "../shared/scrub";
import type { AppLog } from "./applog";
import { HOT_LAB_BUILD, RELEASE_BUILD, SHELL_INPUTS } from "./build";
import { contractOf } from "./renderer-bundle";
import { HELD_QUESTION, heldBy, labCertificate, quietNow, RendererHot } from "./renderer-hot";
import { RendererStore, type Running } from "./renderer-store";
import { isOwnPage } from "./security";
import { feedUrl } from "./update-feed";
import { readJson } from "./update-release";
import { CHECK_EVERY_MS, FOCUS_GAP_MS } from "./updater";

/** While a window waits for its quiet moment, how often it looks again (besides its blur, hide and minimize). */
const SETTLE_EVERY_MS = 10_000;
const TICK_MS = 60_000;
/** How long a page has to say whether it holds something a reload would lose (updater.ts asks the same). */
const HELD_ASK_MS = 5_000;

/** net::ERR_ABORTED: a navigation replaced by another, not a failure (recovery.ts). */
const ABORTED = -3;

const download = async (url: string): Promise<Uint8Array> => {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`${url} answered ${String(response.status)}`);
  return new Uint8Array(await response.arrayBuffer());
};

let hotNow: RendererHot | null = null;

/**
 * Whether the window's page came from a renderer hot update. Its death is the bundle's, which rolls back to the
 * built-in page here, not the app's (update-guard.ts skips it). False in a build that takes none.
 */
export const onHotPage = (webContentsId: number): boolean => hotNow?.onBundle(webContentsId) ?? false;

export interface HotApp {
  readonly hot: RendererHot;
  /** Checks now, then every CHECK_EVERY_MS (updater.ts's). Call once the first window is up. */
  readonly start: () => void;
  /** A window came to the front: checks unless one ran within FOCUS_GAP_MS. */
  readonly focused: () => void;
}

/** Whether fleetd is in use now (in-use.ts): one of its windows in front, and the seconds since they last took input. */
export interface InUse {
  readonly focused: boolean;
  readonly idleSeconds: number;
}

/**
 * Renderer hot updates, for a packaged release build that holds the signing certificate (MAIN_VITE_FLEETD_RENDERER_CERT)
 * and runs no fixture; null for any other. Call once the app is ready, before the first window. `use` says whether
 * fleetd is in use, which a shown window's reload waits on.
 */
export const rendererHot = (log: AppLog, use: () => InUse): HotApp | null => {
  // The hot-update lab (perf/hot-lab.ts) runs a test build over a fixture, on state of its own, with its own certificate
  // (a PEM file) and a loopback feed (FLEETD_BASE_URL), and checks when sent SIGUSR2; any other run refuses the
  // certificate (labCertificate). Only the lab's own build (HOT_LAB_BUILD, fixed at build time) reads it: a release, and
  // every other test build, never does.
  const lab = labCertificate(HOT_LAB_BUILD, process.env, app.commandLine.getSwitchValue("user-data-dir"));
  const certificate = lab === undefined ? (import.meta.env.MAIN_VITE_FLEETD_RENDERER_CERT ?? "") : readFileSync(lab, "utf8");
  if (lab === undefined && (!RELEASE_BUILD || !app.isPackaged || certificate.trim() === "" || process.env["FLEETD_FIXTURE"] !== undefined)) return null;
  const write = (what: string, error?: unknown) => log.write({ source: "main", what, ...(error === undefined ? {} : { error: asError(error) }) });
  let running: Running | null = null;
  const runningNow = (): Running =>
    (running ??= {
      version: app.getVersion(),
      contract: contractOf({ main: import.meta.dirname, preload: join(import.meta.dirname, "../preload") }),
      electron: process.versions.electron,
    });
  const store = new RendererStore(join(app.getPath("userData"), "renderer"), certificate);
  let launched = null;
  try {
    launched = store.launch(runningNow);
  } catch (error) {
    write("The window page this app took couldn't be opened; using its own", error);
  }
  if (launched !== null) write(`Windows load the page of ${launched.payload.version} over shell inputs ${SHELL_INPUTS}`);
  const hot = new RendererHot(
    {
      store,
      running: runningNow,
      feed: feedUrl(process.env["FLEETD_BASE_URL"]),
      json: (url) => readJson(url),
      bytes: download,
      log: write,
      later: (ms, run) => void setTimeout(run, ms).unref(),
    },
    launched,
  );
  hotNow = hot;

  /** Pages being asked whether they hold something a reload would lose. */
  const asking = new Set<number>();
  /**
   * Reloads the page unless it holds what a reload loses (renderer/src/held.ts: a draft's attached files, a message
   * waiting on its upload); no answer within HELD_ASK_MS, or a page without the hook, counts as holding (heldBy). A
   * page that can't be asked (gone) holds nothing. A held page waits for the next quiet look.
   */
  const reloadUnlessHeld = async (page: WebContents): Promise<void> => {
    if (asking.has(page.id)) return;
    asking.add(page.id);
    try {
      // Only a page on a bundle the windows went back from is moved, and it may never have come up far enough to hook.
      const answer = page.executeJavaScript(HELD_QUESTION).then(
        (said: unknown) => heldBy(said, true),
        () => false,
      );
      const late = new Promise<boolean>((resolve) => void setTimeout(() => resolve(true), HELD_ASK_MS).unref());
      if (!(await Promise.race([answer, late])) && !page.isDestroyed() && hot.leaving(page.id)) page.reload();
    } finally {
      asking.delete(page.id);
    }
  };

  let settling: ReturnType<typeof setInterval> | undefined;
  /**
   * Reloads each window whose page is on a bundle the windows went back from (failed, pulled or withdrawn), when it can
   * without disturbing anyone (quietNow). A window on any other page, an older good one included, is never reloaded:
   * a newer page reaches it when it is next opened or the app next launches.
   */
  const settle = () => {
    const windows = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
    const { focused, idleSeconds } = use();
    let waiting = false;
    for (const win of windows) {
      if (!hot.leaving(win.webContents.id)) continue;
      if (quietNow({ visible: win.isVisible(), minimized: win.isMinimized() }, focused, idleSeconds)) void reloadUnlessHeld(win.webContents);
      waiting = true;
    }
    if (waiting && settling === undefined) settling = setInterval(settle, SETTLE_EVERY_MS).unref();
    if (!waiting && settling !== undefined) {
      clearInterval(settling);
      settling = undefined;
    }
  };
  hot.onSwitch(settle);

  app.on("browser-window-created", (_event, win) => {
    const page = win.webContents;
    const id = page.id;
    page.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument && isOwnPage(details.url)) hot.pageStarted(id);
    });
    // Every page of ours, the onboarding one too, finishes loading; one that then stays up without dying or logging an
    // error ends its bundle's trial (pageReady).
    page.on("did-finish-load", () => hot.pageReady(id));
    page.on("render-process-gone", (_e, details) => {
      if (details.reason !== "clean-exit") hot.pageFailed(id, `died (${details.reason})`);
    });
    page.on("did-fail-load", (_e, code, description, _url, isMainFrame) => {
      if (isMainFrame && code !== ABORTED) hot.pageFailed(id, `didn't load (${description})`);
    });
    page.once("destroyed", () => hot.pageGone(id));
    win.on("blur", settle).on("hide", settle).on("minimize", settle);
  });

  let checkedAt = 0;
  const check = () => {
    checkedAt = Date.now();
    void hot.check();
  };
  return {
    hot,
    start: () => {
      check();
      if (lab !== undefined) process.on("SIGUSR2", check);
      setInterval(() => {
        if (Date.now() - checkedAt >= CHECK_EVERY_MS) check();
      }, TICK_MS).unref();
    },
    focused: () => {
      if (Date.now() - checkedAt >= FOCUS_GAP_MS) check();
    },
  };
};

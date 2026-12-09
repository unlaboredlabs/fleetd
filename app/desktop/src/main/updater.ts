import { readFileSync } from "node:fs";
import { join } from "node:path";
import { app, shell } from "electron";
import type { AppImageUpdater, DebUpdater, MacUpdater } from "electron-updater";
import { z } from "zod";
import { DEB, type AppUpdate, type Release, type UpdatesState } from "../shared/updates";
import { compareVersions } from "../shared/pairing";
import { RELEASE_BUILD } from "./build";
import { feedUrl } from "./update-feed";
import { failureReason } from "./update-messages";
import { feedExists, fetchRelease, readJson } from "./update-release";
import { bucketOf, channelNow, pulled, rolloutId, stageChannel } from "./update-stage";
import { step, type UpdateEffect, type UpdateInput } from "./update-state";

/**
 * A background check runs when this much wall-clock time has passed since the last one. The timer only looks at the
 * clock: a timer's own clock stops while the computer sleeps, so a long interval on it alone almost never fires on a
 * laptop that sleeps between uses. A check reads a few small static files from the release's downloads (no API, no
 * rate limit), so a build reaches a running app within minutes of its feed.
 */
export const CHECK_EVERY_MS = 2 * 60 * 1000;
/** How often the timer looks: for a check that is due, and for a quiet moment to install a downloaded update in. */
const TICK_MS = 30 * 1000;
/** A window coming to the front checks too, unless a check ran this recently. */
export const FOCUS_GAP_MS = 60 * 1000;

/** The app's own update, for the page (IPC.updates*) and the app menu. */
export interface Updates {
  /** Loads electron-updater and starts the checks: now, then every 2 minutes. Call once the window is up. */
  readonly start: () => void;
  /** A window came to the front: checks unless one just ran. */
  readonly focused: () => void;
  readonly state: () => UpdatesState;
  /** A check someone asked for: "Checking…", then its answer, failure included. */
  readonly check: () => void;
  /** "Restart to update": restarts now when the update is in, or as soon as it is; the deb opens its download. */
  readonly install: () => void;
  readonly onChange: (listener: (state: UpdatesState) => void) => void;
}

/** The state, its listeners, and the machine's steps; `act` runs what a step asks of main. */
const holder = (initial: AppUpdate, deb: boolean, act: (effect: UpdateEffect) => void, release: Release | null = null) => {
  let current: AppUpdate = initial;
  let files = release;
  const listeners = new Set<(state: UpdatesState) => void>();
  const state = (): UpdatesState => ({ current: app.getVersion(), app: current, release: files });
  const changed = () => {
    const s = state();
    for (const listener of listeners) listener(s);
  };
  return {
    state,
    get: () => current,
    onChange: (listener: (state: UpdatesState) => void) => void listeners.add(listener),
    send: (input: UpdateInput) => {
      const [next, effect] = step({ app: current, deb }, input);
      if (next !== current) {
        current = next;
        changed();
      }
      act(effect);
    },
    setRelease: (next: Release) => {
      files = next;
      changed();
    },
  };
};

/** Under FLEETD_FIXTURE: the fixture's `update` section, so the QA gate shoots every state without a release feed. */
const FixtureSection = z.object({
  update: z
    .object({
      current: z.string().optional(),
      app: z.custom<AppUpdate>((v) => typeof v === "object" && v !== null && typeof (v as { kind?: unknown }).kind === "string"),
      release: z.custom<Release>((v) => typeof v === "object" && v !== null).nullish(),
    })
    .optional(),
});

const fixtureUpdates = (file: string): Updates => {
  const section = FixtureSection.parse(JSON.parse(readFileSync(file, "utf8"))).update;
  const h = holder(
    section?.app ?? { kind: "current" },
    false,
    (effect) => {
      if (effect !== null) console.info(`fixture update: ${effect}`);
    },
    section?.release ?? null,
  );
  const version = section?.current;
  return {
    start: () => undefined,
    focused: () => undefined,
    state: () => (version === undefined ? h.state() : { ...h.state(), current: version }),
    // A fixture's answer is the state it starts in.
    check: () => undefined,
    install: () => h.send({ type: "install" }),
    onChange: (listener) => h.onChange((s) => listener(version === undefined ? s : { ...s, current: version })),
  };
};

const unsupported = (): Updates => {
  const h = holder({ kind: "unsupported" }, false, () => undefined);
  return {
    start: () => undefined,
    focused: () => undefined,
    state: h.state,
    check: () => undefined,
    install: () => undefined,
    onChange: h.onChange,
  };
};

/** When a downloaded update may install itself: main's windows and the computer's idle time (quiet.ts). */
export interface QuietInstall {
  /** Now is a quiet moment: its pages are asked too. */
  readonly now: () => Promise<boolean>;
  /** The app restarts into `version` now: keep what it shows, for the relaunch to reopen as it was. */
  readonly restarting: (version: string) => void;
  /** `version`'s quiet restart didn't take once: it waits for a quit or "Restart to update" instead. */
  readonly failed: (version: string) => boolean;
}

/**
 * Checks the release feed at launch, every 2 minutes and when a window comes to the front. The packaged macOS app
 * and the AppImage download an update in the background, and install it at the next quiet moment (`quiet`, quiet.ts):
 * the app restarts into it and comes back as it was, without asking. Until then the app offers "Restart to update",
 * and the next quit installs it anyway (Squirrel.Mac requires it signed by the same team). Any other Linux install is the deb (the installer only installs the
 * AppImage), which can't update itself because dpkg needs root: it only checks, and the page offers the download and
 * the command. Dev and test builds have nothing to update to; a fixture (`fixtureFile`) stands in for the feed.
 */
export const updates = (fixtureFile: string | null, quiet?: QuietInstall): Updates => {
  if (fixtureFile !== null) return fixtureUpdates(fixtureFile);
  if (!RELEASE_BUILD || !app.isPackaged || (process.platform !== "darwin" && process.platform !== "linux")) return unsupported();
  const url = feedUrl(process.env["FLEETD_BASE_URL"]);
  const deb = process.platform === "linux" && process.env["APPIMAGE"] === undefined;
  let updater: MacUpdater | AppImageUpdater | DebUpdater | null = null;
  const h = holder({ kind: "idle" }, deb, (effect) => {
    if (effect === "quit-and-install") updater?.quitAndInstall();
    if (effect === "open-download") void shell.openExternal(`${url}/${DEB}`);
  });

  let loading: Promise<boolean> | null = null;
  /** This app's stage of the staged rollout (update-stage.ts), once the updater loaded. */
  let stage: string | null = null;
  const load = async (): Promise<boolean> => {
    const { AppImageUpdater, DebUpdater, MacUpdater } = await import("electron-updater");
    // Differential: only the blocks that changed since the build this app runs come down (update-yml.sh publishes the
    // blockmaps), one range per request, as GitHub's asset store refuses multipart ranges. The AppImage's maps are
    // inside the old and the new file. The Mac's old map is the one cached with its last download, so its first two
    // updates after an install download the whole zip. A result that doesn't match the feed's sha512 (a zip the
    // staple-later flow replaced, a stale cache) is downloaded whole instead.
    const options = { provider: "generic" as const, url, useMultipleRangeRequest: false };
    const u = process.platform === "darwin" ? new MacUpdater(options) : deb ? new DebUpdater(options) : new AppImageUpdater(options);
    stage = stageChannel(bucketOf(rolloutId(join(app.getPath("userData"), "rollout-id"))));
    u.allowDowngrade = false;
    u.autoDownload = !deb;
    u.autoInstallOnAppQuit = !deb;
    u.on("update-available", ({ version }) => {
      // The deb's update check (desktop-update-check.sh) waits for this line.
      if (deb) console.info(`update notice: fleetd ${version} is available as ${DEB}`);
      h.send({ type: "available", version });
    });
    u.on("update-not-available", () => h.send({ type: "none" }));
    // electron-updater reports every chunk; the page's percent changes at most once a second.
    let progressAt = 0;
    u.on("download-progress", ({ percent }) => {
      const now = Date.now();
      if (now - progressAt < 1000) return;
      progressAt = now;
      h.send({ type: "progress", percent });
    });
    u.on("update-downloaded", ({ version }) => h.send({ type: "downloaded", version }));
    u.on("error", (error) => h.send({ type: "error", reason: failureReason(error) }));
    updater = u;
    return true;
  };
  const loaded = (): Promise<boolean> =>
    (loading ??= load().catch((error: unknown) => {
      // Never an unhandled rejection: the app runs on without updates, and an asked-for check says why.
      console.error("couldn't load the updater:", error instanceof Error ? error.message : error);
      return false;
    }));

  let checkedAt = 0;
  const run = (manual: boolean): void => {
    checkedAt = Date.now();
    h.send({ type: "check", manual });
    // The hub's newest build, read on every check: the hub can fall behind while this app is current.
    const release = fetchRelease(url).then((r) => {
      h.setRelease(r);
      return r;
    });
    void loaded().then(async (ok) => {
      if (!ok) {
        if (manual) h.send({ type: "error", reason: "The updater didn't load. Reinstall fleetd to get updates again." });
        return;
      }
      // A ready update is checked against release.json first: electron-updater would fetch it again for nothing, but a
      // newer build than the ready one is downloaded, or the restart would install a stale one.
      const ready = h.get();
      if (ready.kind === "ready") {
        const newest = (await release).app;
        if (newest === null || compareVersions(newest, ready.version) !== 1) return;
      }
      if (updater) {
        // Its stage of the staged rollout (update-stage.ts), when that stage's feed is out, else latest; setting a
        // channel lets the updater step down, which only a pulled build may.
        updater.channel = await channelNow(stage, url, process.platform, feedExists);
        updater.allowDowngrade = pulled(await readJson(`${url}/rollout.json`), app.getVersion());
      }
      updater?.checkForUpdates().catch((error: unknown) => {
        console.warn("update check failed:", error instanceof Error ? error.message : error);
        h.send({ type: "error", reason: failureReason(error) });
      });
    });
  };

  /** A downloaded update installs itself at a quiet moment, once per run: a restart that fails leaves it to a quit. */
  let quietTried = false;
  let asking = false;
  const installQuietly = async (): Promise<void> => {
    const ready = h.get();
    if (quietTried || asking || ready.kind !== "ready" || updater === null || quiet === undefined) return;
    if (quiet.failed(ready.version)) return;
    asking = true;
    const now = await quiet.now().finally(() => (asking = false));
    // Still the same update after the pages answered.
    if (!now || h.get() !== ready) return;
    quietTried = true;
    console.info(`update: installing ${ready.version} at a quiet moment`);
    quiet.restarting(ready.version);
    // Silent, and the app opens again after (the AppImage only relaunches when asked; Squirrel.Mac always does).
    updater.quitAndInstall(true, true);
  };

  return {
    start: () => {
      run(false);
      setInterval(() => {
        if (Date.now() - checkedAt >= CHECK_EVERY_MS) run(false);
        void installQuietly().catch(() => undefined);
      }, TICK_MS).unref();
    },
    focused: () => {
      if (Date.now() - checkedAt >= FOCUS_GAP_MS) run(false);
    },
    state: h.state,
    check: () => run(true),
    install: () => h.send({ type: "install" }),
    onChange: h.onChange,
  };
};

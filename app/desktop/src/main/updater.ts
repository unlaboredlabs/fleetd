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
import { buildFeed, guardDied, guardLoaded, guardSkip, guardSkips, guardStart, type Verdict } from "./update-guard";
import { feedExists, fetchRelease, readJson } from "./update-release";
import { certificates } from "../../../../fleetd/src/update/signed_check.ts";
import { checkDownload, installOnlyChecked } from "./update-signed";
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
/** Leaving a failing build that a try couldn't get off (no download, a feed unreachable): the wait before the next try,
 * doubling up to LEAVE_RETRY_MAX_MS, for as long as the app runs on it. */
export const LEAVE_RETRY_MS = 30 * 1000;
export const LEAVE_RETRY_MAX_MS = 15 * 60 * 1000;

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

/** When a downloaded update may install itself: nobody has used the app for ten minutes and nothing in it would be lost (quiet.ts). */
export interface QuietInstall {
  /** Whether that is so now: its pages are asked too. */
  readonly now: () => Promise<boolean>;
  /** The app restarts into `version` now: keep what it shows, for the relaunch to reopen as it was. */
  readonly restarting: (version: string) => void;
  /** `version`'s quiet restart didn't take once: it waits for a quit or "Restart to update" instead. */
  readonly failed: (version: string) => boolean;
}

/**
 * Checks the release feed at launch, every 2 minutes and when a window comes to the front. The packaged macOS app
 * and the AppImage download an update in the background, and install it at the next quiet moment (`quiet`, quiet.ts):
 * the app restarts into it and comes back as it was, behind the window the person is in, without asking. Until then the app offers "Restart to update",
 * and the next quit installs it anyway (Squirrel.Mac requires it signed by the same team, and the AppImage installs
 * only a download whose SHA-256 fleetd's signed rollout lists: update-signed.ts). Any other Linux install is the deb (the installer only installs the
 * AppImage), which can't update itself because dpkg needs root: it only checks, and the page offers the download and
 * the command. Dev and test builds have nothing to update to; a fixture (`fixtureFile`) stands in for the feed.
 * `hotPage` says whether a page runs a renderer hot update (renderer-hot-app.ts): its death is that bundle's, which
 * rolls back to the built-in page, not this build's, so the guard doesn't count it.
 */
export const updates = (fixtureFile: string | null, quiet?: QuietInstall, hotPage: (webContentsId: number) => boolean = () => false): Updates => {
  if (fixtureFile !== null) return fixtureUpdates(fixtureFile);
  if (!RELEASE_BUILD || !app.isPackaged || (process.platform !== "darwin" && process.platform !== "linux")) return unsupported();
  const url = feedUrl(process.env["FLEETD_BASE_URL"]);
  const deb = process.platform === "linux" && process.env["APPIMAGE"] === undefined;
  // Who signs fleetd's releases (fleetd/src/update/release-certs.pem, inlined at build time). A fork that signs nothing
  // empties the list, and its AppImage then updates by the feed alone, as its other programs read the plain files.
  const certs = certificates(import.meta.env.MAIN_VITE_FLEETD_RELEASE_CERTS ?? "");
  const checks = process.platform === "linux" && !deb && certs.length > 0;
  /** The check of the newest download (update-signed.ts): leaving a build waits for it. The Mac's is Squirrel's own. */
  let checked: Promise<boolean> = Promise.resolve(true);
  let updater: MacUpdater | AppImageUpdater | DebUpdater | null = null;
  // The app's own stop on a bad build (update-guard.ts): judged from this start on, by its pages' deaths and loads.
  const guard = join(app.getPath("userData"), "update-guard.json");
  /** The guard said the version this app runs is bad: it leaves it for any other build, and the regular checks stop. */
  let leaving = false;
  /** Leaving's restart began. */
  let left = false;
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
    // Downloaded here, unless the guard skips the version (it went bad on this app before).
    u.autoDownload = false;
    u.autoInstallOnAppQuit = !deb;
    u.on("update-available", ({ version }) => {
      if (guardSkips(guard, version)) {
        if (!leaving) h.send({ type: "none" });
        return;
      }
      // The deb's update check (desktop-update-check.sh) waits for this line.
      if (deb) console.info(`update notice: fleetd ${version} is available as ${DEB}`);
      h.send({ type: "available", version });
      // While leaving a failing build, leaveOnce downloads, to know whether it came down.
      if (!deb && !leaving) u.downloadUpdate().catch(() => undefined); // "error" says why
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
    // The AppImage installs only the file checked here, at a quit and at a restart alike. The signed rollout is the
    // one beside the release's feed, also for a download from one build's own feed (leaving a build).
    const gate = checks ? installOnlyChecked(u as AppImageUpdater, () => (u as unknown as { installerPath: string | null }).installerPath) : null;
    const downloaded = (version: string): void => {
      if (leaving) {
        // Off the bad build at once, to whichever build came down: it is failing under the person.
        if (left || guardSkips(guard, version)) return;
        left = true;
        console.info(`update: leaving for ${version}`);
        quiet?.restarting(version);
        u.quitAndInstall(true, true);
        return;
      }
      h.send({ type: "downloaded", version });
    };
    u.on("update-downloaded", ({ version, downloadedFile }) => {
      if (gate === null) return downloaded(version);
      checked = checkDownload(url, version, downloadedFile, certs).then((c) => {
        if (c.ok) {
          gate.allow(downloadedFile, c.sha256);
          downloaded(version);
        } else if (!leaving) h.send({ type: "error", reason: c.reason });
        return c.ok;
      });
    });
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

  /**
   * The guard said this version is bad: skip it, and take any other build the feed offers, newer or older (a download
   * of a newer one already under way included: off the bad build is the point, not the build before). Only when the
   * feed offers nothing but skipped builds, the build before, `to`, from its own build's feed.
   */
  const goBack = (v: Verdict): void => {
    if (v.kind !== "back" || leaving || deb) return;
    guardSkip(guard, app.getVersion());
    leaving = true;
    console.warn(`update: ${app.getVersion()} is failing here; leaving it for another build`);
    // After the check in flight, if any: electron-updater would hand this one that check's answer, and `run` stops at
    // its next step now that leaving is set. That check's own find is downloaded and taken as well.
    void checking.then(loaded).then(async (ok) => {
      if (!ok || updater === null) return;
      const u = updater;
      // The regular checks are off while leaving: this tries until a build came down, waiting longer each time.
      for (let wait = LEAVE_RETRY_MS; !(await leaveOnce(u, v.to)); wait = Math.min(wait * 2, LEAVE_RETRY_MAX_MS)) {
        // A restart that began and failed (Squirrel.Mac's own error) may begin again.
        left = false;
        console.warn(`update: couldn't leave ${app.getVersion()} yet; trying again in ${wait / 1000} s`);
        await new Promise((done) => setTimeout(done, wait));
      }
    });
  };
  /**
   * One try at leaving the failing build: whatever the regular feed offers that isn't skipped, else the build before
   * (`to`) by its own build's feed. Whether a build came down: the app then restarts into it (update-downloaded).
   */
  const leaveOnce = async (u: MacUpdater | AppImageUpdater | DebUpdater, to: string): Promise<boolean> => {
    const take = async (feed: string): Promise<boolean> => {
      u.setFeedURL({ provider: "generic", url: feed, useMultipleRangeRequest: false });
      // Setting a channel allows a downgrade as well; it is set again here all the same.
      u.channel = "latest";
      u.allowDowngrade = true;
      const r = await u.checkForUpdates().catch((error: unknown) => {
        console.warn("leaving the build: the check failed:", error instanceof Error ? error.message : error);
        return null;
      });
      if (r?.isUpdateAvailable !== true || guardSkips(guard, r.updateInfo.version)) return false;
      // This check's download, or the one already under way (electron-updater hands back the same one). On the Mac it
      // settles only if it fails, Squirrel.Mac's install included: done, the app has restarted. The AppImage's came
      // down once its check took it too (update-downloaded, which comes before this settles).
      return u.downloadUpdate().then(
        () => checked,
        (error: unknown) => {
          console.warn("leaving the build: the download failed:", error instanceof Error ? error.message : error);
          return false;
        },
      );
    };
    if (await take(url)) return true;
    const feed = buildFeed(url, to);
    if (feed === undefined) {
      console.warn(`update: ${app.getVersion()} is failing, and ${to} has no feed of its own to go back by`);
      return false;
    }
    console.warn(`update: the feed offers no other build; going back to ${to}`);
    return take(feed);
  };
  const started = guardStart(guard, app.getVersion(), Date.now());
  let pageLoaded = false;
  app.on("web-contents-created", (_event, page) => {
    page.on("did-finish-load", () => {
      if (pageLoaded) return;
      pageLoaded = true;
      guardLoaded(guard);
    });
  });
  app.on("render-process-gone", (_event, page, details) => {
    if (details.reason !== "clean-exit" && !hotPage(page.id)) goBack(guardDied(guard, Date.now()));
  });

  let checkedAt = 0;
  /** The check in flight (never rejects): going back waits for it. */
  let checking: Promise<unknown> = Promise.resolve();
  const run = (manual: boolean): void => {
    if (leaving) return;
    checkedAt = Date.now();
    h.send({ type: "check", manual });
    // The hub's newest build, read on every check: the hub can fall behind while this app is current.
    const release = fetchRelease(url).then((r) => {
      h.setRelease(r);
      return r;
    });
    checking = loaded().then(async (ok) => {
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
        const channel = await channelNow(stage, url, process.platform, feedExists);
        const down = pulled(await readJson(`${url}/rollout.json`), app.getVersion());
        // Leaving the build began meanwhile: its feed, channel and downgrade stand.
        if (leaving) return;
        updater.channel = channel;
        updater.allowDowngrade = down;
      }
      await updater?.checkForUpdates().catch((error: unknown) => {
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
      goBack(started);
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

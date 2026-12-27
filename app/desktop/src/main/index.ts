// Before anything else: a release build refuses debugging switches before Chromium can act on them.
import "./debug-guard";
import { existsSync } from "node:fs";
import { homedir, release } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { app, BrowserWindow, clipboard, crashReporter, Menu, nativeTheme, net, powerMonitor, screen, session, shell, Tray, utilityProcess } from "electron";
import { IPC } from "../shared/channels";
import { asError } from "../shared/scrub";
import { AppLog, diagnostics } from "./applog";
import { hoursArgument } from "./clock";
import { REPORT_DETAILS_MAX, reportMail } from "../shared/support";
import { offerMoveToApplications } from "./moveToApplications";
import { dialogUp, showMessageBox } from "./dialogs";
import { macDeps, tidyDuplicate } from "./duplicateApp";
import { RELEASE_BUILD } from "./build";
import { fixtureRequest, loadFixture } from "./hub/fixture";
import { fromEnv } from "./hub/credentials";
import { osCredentialEnv } from "./hub/os";
import type { KeyStore } from "../shared/pairing";
import { Hubs, type HubsMode } from "./hub/hubs";
import { webSocketTransport } from "./hub/transport";
import { instrument } from "./instrument";
import { timedTransport } from "./instrument/perf";
import { registerIpc } from "./ipc";
import { realCloud, type Cloud } from "./cloud";
import { builtCloudConfig } from "./cloud/config";
import { FixtureCloud, readCloudSection } from "./cloud/fixture";
import { externalUrl } from "./external";
import { fixturePairingDeps } from "./pairing/fixture";
import { PairingService, realPairingDeps } from "./pairing/service";
import { editMenuTemplate } from "./editMenu";
import { installMenu } from "./menu";
import type { MacSetup } from "./macSetup";
import { MenuBar, menuTemplate, POPOVER_WIDTH } from "./menuBar";
import {
  createFixturePersonalComputer,
  PersonalComputerManager,
  resolvePackagedMacScreenHelperPath,
  spawnUtilityPersonalComputerChild,
  type PersonalComputerController,
} from "./personalComputer";
import { asTrayLike, PersonalComputerTray } from "./personalComputerTray";
import { hostName } from "./projects";
import { trayIcon } from "./trayIcon";
import { Notifier } from "./notify";
import { watchWake } from "./online";
import { claimOnFirstRun } from "./linkHandlerMain";
import { listenForLinks } from "./links";
import { Opener } from "./opener";
import { allowCliLogin } from "./cliLogin";
import { PresenceSetting, startPresence } from "./presence";
import { FAILURES_IN_A_ROW, guardWindow } from "./recovery";
import { revealWhenReady } from "./reveal";
import { harden, isOwnPage, lockSession, pageUrl } from "./security";
import { updates } from "./updater";
import { onHotPage, rendererHot } from "./renderer-hot-app";
import { OwnUse } from "./in-use";
import { isQuiet, markRestart, othersShown, restartFailed, takeRestart, type Restart } from "./quiet";
import { SessionWindows } from "./sessionWindow";
import { restorePlacement, trackPlacement } from "./windowState";
import { TRAFFIC_LIGHTS } from "../shared/frame";
import { fitWindow } from "./textSize";


// Below 1000 px wide the sidebar hides itself (renderer/screens/shell/sidebarState.ts), so half a laptop's screen (720
// of 1440) still gives the chat its full width. Not below 701, where a page takes the phone's layout (ui/lib/touch.ts).
const LIMITS = { width: 1400, height: 900, minWidth: 720, minHeight: 600 };

/**
 * The fleetd dir, shared with the CLI (app-pair.json) and the GPUI app (hub.json): `<appData>/fleetd`, i.e.
 * ~/Library/Application Support/fleetd or $XDG_CONFIG_HOME/fleetd. FLEETD_HOME moves it, for tests and the QA harness.
 */
const fleetdHome = process.env["FLEETD_HOME"];
const FLEETD_DIR = fleetdHome !== undefined && isAbsolute(fleetdHome) ? fleetdHome : join(app.getPath("appData"), "fleetd");
// Chromium's own state (caches, local storage) stays in a subdirectory, unless the caller chose one.
if (!app.commandLine.hasSwitch("user-data-dir")) app.setPath("userData", join(FLEETD_DIR, "desktop"));

// The app log and crash dumps: the OS log directory (macOS ~/Library/Logs/fleetd; Linux $XDG_STATE_HOME/fleetd, by
// default ~/.local/state/fleetd), or FLEETD_HOME/logs, so a test run never writes to the real one.
const xdgState = process.env["XDG_STATE_HOME"];
app.setAppLogsPath(
  fleetdHome !== undefined && isAbsolute(fleetdHome)
    ? join(fleetdHome, "logs")
    : process.platform === "linux"
      ? join(xdgState !== undefined && isAbsolute(xdgState) ? xdgState : join(homedir(), ".local", "state"), "fleetd")
      : undefined,
);
const appLog = new AppLog(join(app.getPath("logs"), "app.log"), { version: app.getVersion(), home: homedir() });
// A crash leaves a minidump beside the log; nothing is uploaded.
app.setPath("crashDumps", join(app.getPath("logs"), "crashes"));
crashReporter.start({ uploadToServer: false });
process.on("uncaughtException", (error) => {
  appLog.write({ source: "main", what: "Uncaught exception in main", error: asError(error) });
  console.error(error);
});
process.on("unhandledRejection", (reason) => {
  appLog.write({ source: "main", what: "Unhandled rejection in main", error: asError(reason) });
  console.error(reason);
});
let quitting = false;
app.on("before-quit", () => {
  quitting = true;
});
/** Set once the hub service exists, for Copy Diagnostics. */
let hubService: Hubs | null = null;
const diagnosticsText = (): string =>
  diagnostics({
    version: app.getVersion(),
    versions: { electron: process.versions.electron, chrome: process.versions.chrome },
    os: `${process.platform} ${release()} ${process.arch}`,
    hubs: hubService?.all().map((h) => h.state()) ?? [{ phase: "unpaired" }],
    log: appLog,
  });
const help = {
  revealLogs: () => {
    if (existsSync(appLog.file)) shell.showItemInFolder(appLog.file);
    else void shell.openPath(dirname(appLog.file));
  },
  copyDiagnostics: () => void clipboard.writeText(diagnosticsText()),
  licences: () => void shell.openPath(join(process.resourcesPath, "licenses")),
  /** A mail to support in the person's own mail app: `details` (an error card's) above the diagnostics, cut to leave
   * them room in the mail's length. */
  reportProblem: (details?: string) =>
    void shell.openExternal(reportMail([(details ?? "").slice(0, REPORT_DETAILS_MAX / 2), diagnosticsText()].filter((d) => d !== "").join("\n\n"))),
};

// Idle memory (perf/budgets.ts): the network service runs in this process, not a utility process of its own. Pages
// load only app:// and the hub socket is Node's, so it carries next to nothing.
app.commandLine.appendSwitch("enable-features", "NetworkServiceInProcess2");
harden();
const opener = new Opener();
// A second launch hands its fleetd:// link to the running instance and quits before opening anything. The lock is
// per userData directory, so this comes after it is set (and parallel QA runs, each with its own, don't collide).
const primary = listenForLinks(opener);
if (!primary) app.quit();

const fixtureDir = (): string => process.env["FLEETD_FIXTURE_DIR"] ?? join(app.getAppPath(), "fixtures");
/** The same resolution as loadFixture: a name in the fixture dir, or an absolute path. */
const fixtureFile = (name: string): string => (isAbsolute(name) ? name : join(fixtureDir(), `${name}.json`));

/** The hub, or a fixture standing in for it; `fixtureFile` is also where pairing finds the fixture's `pair` section. */
const hubMode = (): { mode: HubsMode; fixtureFile: string | null; keyStore: KeyStore } => {
  const request = fixtureRequest(process.env, RELEASE_BUILD);
  if (request.kind === "ignored") console.warn(request.reason);
  if (request.kind !== "fixture") {
    const credentials = osCredentialEnv(FLEETD_DIR, fleetdHome !== undefined);
    return {
      mode: {
        kind: "hub",
        dir: FLEETD_DIR,
        credentials,
        vars: process.env,
        transport: process.env["FLEETD_PERF"] === undefined ? webSocketTransport : timedTransport(webSocketTransport),
        cacheDir: app.getPath("userData"),
      },
      fixtureFile: null,
      keyStore: fromEnv(process.env) === null ? credentials.store : { kind: "env" },
    };
  }
  return {
    mode: { kind: "fixture", fixture: loadFixture(request.name, fixtureDir()), cloud: readCloudSection(fixtureFile(request.name))?.hub === true },
    fixtureFile: fixtureFile(request.name),
    keyStore: { kind: "os", where: "the OS keychain" },
  };
};

/** What every window of the app's page runs with: the preload, the sandbox and what the page reads at startup. */
const pagePreferences = (mode: HubsMode) => {
  const mac = process.platform === "darwin";
  return {
    preload: join(import.meta.dirname, "../preload/index.cjs"),
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webSecurity: true,
    spellcheck: false,
    additionalArguments: [
      // The version, for an error card's Copy details.
      `--fleetd-version=${app.getVersion()}`,
      // The page shows a "sample data" banner for as long as a fixture stands in for the hub.
      ...(mode.kind === "fixture" ? [`--fleetd-fixture=${mode.fixture.name}`] : []),
      // The hubs as the window opens, so the page renders at once rather than after a round trip; it asks again after.
      `--fleetd-hubs=${encodeURIComponent(JSON.stringify(hubService?.list() ?? []))}`,
      ...(mac ? ["--fleetd-vibrancy"] : []),
      ...hoursArgument(),
    ],
  };
};

const tidyDuplicateApp = async (win: BrowserWindow): Promise<void> => {
  const log = (what: string, error?: unknown) => void appLog.write({ source: "main", what, ...(error === undefined ? {} : { error: asError(error) }) });
  const line = await tidyDuplicate(macDeps({ version: app.getVersion(), trash: (path) => shell.trashItem(path), log })).catch((error: unknown) => {
    log("Looking for another copy of fleetd failed", error);
    return null;
  });
  if (line !== null && !win.isDestroyed()) win.webContents.send(IPC.appNote, line);
};

/** Move to Applications was asked this run: once, on the first window shown. */
let moveAsked = false;
/** Where the app keeps what it showed before restarting itself into an update (quiet.ts). */
const restartFile = (): string => join(app.getPath("userData"), "update-restart.json");
/** How long a page has to say whether it holds anything (renderer/src/held.ts): a page that doesn't answer in time holds. */
const HELD_ASK_MS = 5000;
/** Whether `win`'s page holds what a restart would lose. A page from before the question holds nothing it knows of. */
const pageHolds = (win: BrowserWindow): Promise<boolean> =>
  Promise.race([
    win.webContents.executeJavaScript("globalThis.fleetdHeldOnReload?.() === true").then((v: unknown) => v === true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(true), HELD_ASK_MS).unref()),
  ]).catch(() => true);

/** Back from a restart of its own, without the focus and behind the window the person is in: shown inactive, a window
 * still comes up over the others. */
const comeBack = (win: BrowserWindow, minimized: boolean): void => {
  win.showInactive();
  if (minimized) win.minimize();
  else win.blur();
};

/** `back`: the app restarted itself into an update, and the window comes back as it was: in front if it was, else
 * without the focus. */
const createWindow = (mode: HubsMode, back: Restart | null = null): BrowserWindow => {
  const mac = process.platform === "darwin";
  const placement = restorePlacement(LIMITS);
  const win = new BrowserWindow({
    ...placement.bounds,
    minWidth: LIMITS.minWidth,
    minHeight: LIMITS.minHeight,
    show: false,
    title: "fleetd",
    // Painted before the page is, so a dark system never flashes white. On macOS the window's own material shows
    // instead: the page paints everything but the sidebar, which stays clear over it.
    backgroundColor: mac ? "#00000000" : nativeTheme.shouldUseDarkColors ? "#111214" : "#ffffff",
    ...(mac
      ? {
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: TRAFFIC_LIGHTS,
          // The translucent sidebar: an NSVisualEffectView the window server composites behind the page. It is
          // static (nothing in the page repaints for it) and goes opaque on its own with Reduce transparency.
          vibrancy: "sidebar" as const,
          visualEffectState: "followWindow" as const,
        }
      : {}),
    webPreferences: pagePreferences(mode),
  });
  revealWhenReady(win, () => {
    if (placement.maximized) win.maximize();
    if (placement.fullScreen) win.setFullScreen(true);
    // Back from a quiet restart in front if it was in front, else without the focus.
    if (back === null || back.focused === true) win.show();
    else comeBack(win, back.window === "minimized");
    // Outside /Applications it can't update itself (Mac S3): asked once, as a sheet on the window just shown, which
    // returns at once, so the workspaces and the updater go on while it is open; Move quits and opens it from there.
    if (!moveAsked) {
      moveAsked = true;
      void offerMoveToApplications(win, { release: RELEASE_BUILD, fixture: process.env["FLEETD_FIXTURE"] !== undefined });
      // A second fleetd in the other Applications folder (an earlier install's, or the .dmg's): an older one that isn't
      // running goes to the Trash, and the window says so in one line (duplicateApp.ts).
      if (mac && RELEASE_BUILD && process.env["FLEETD_FIXTURE"] === undefined) void tidyDuplicateApp(win);
    }
  });
  // With no window the page can't keep the count current; a stale one would lie.
  win.once("closed", () => app.setBadgeCount(0));
  trackPlacement(win);
  // macOS hides the traffic lights in full screen: the page's top row stops making room for them (renderer/src/main.tsx).
  const sayFullScreen = () => {
    if (!win.isDestroyed()) win.webContents.send(IPC.windowFullScreen, win.isFullScreen());
  };
  win.on("enter-full-screen", sayFullScreen);
  win.on("leave-full-screen", sayFullScreen);
  win.webContents.on("did-finish-load", sayFullScreen);
  guardWindow(win, {
    log: appLog,
    load: (url) => void win.loadURL(url ?? pageUrl()),
    ask: () =>
      showMessageBox(win, {
        type: "error",
        message: "fleetd’s window keeps failing",
        detail: `It failed ${String(FAILURES_IN_A_ROW)} times in a row. Reload to try again, or copy the diagnostics for a bug report.`,
        buttons: ["Reload", "Copy Diagnostics", "Quit"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      }).then((r) => r.response),
    copyDiagnostics: help.copyDiagnostics,
    quit: () => app.quit(),
    quitting: () => quitting,
    isOwnPage,
  });
  win.webContents.on("context-menu", (_event, params) => {
    const template = editMenuTemplate(params);
    if (template !== null) Menu.buildFromTemplate(template).popup({ window: win });
  });
  opener.attach(win);
  instrument(win);
  void win.loadURL(`${pageUrl()}${back?.hash ?? ""}`);
  return win;
};

void app.whenReady().then(() => {
  if (!primary) return;
  // fleetd's own use (in-use.ts): input to any of its windows, and their focus coming or going. Updates wait on it, not
  // on the computer's idle time, so typing in another app doesn't hold one back.
  const ownUse = new OwnUse(Date.now());
  const touched = () => ownUse.touched(Date.now());
  app.on("browser-window-created", (_event, win) => {
    // Before the page's first paint, at the text size Chromium kept.
    win.webContents.on("dom-ready", () => fitWindow(win, process.platform === "darwin"));
    win.on("focus", touched).on("blur", touched);
    win.webContents.on("input-event", touched);
    // On Linux the menu bar is up only while Alt has it: always there, it is a second bar over the app's own, white on
    // a dark one.
    if (process.platform === "linux") {
      win.autoHideMenuBar = true;
      // The window came with the bar up: hiding by itself starts only once it is down.
      win.setMenuBarVisibility(false);
    }
  });
  const inUse = () => ({ focused: BrowserWindow.getFocusedWindow() !== null, idleSeconds: ownUse.idleSeconds(Date.now()) });
  // A newer page the app took on its own (renderer-hot.ts), served before the built-in one; none in dev and test builds.
  const hot = rendererHot(appLog, inUse);
  lockSession(join(import.meta.dirname, "../renderer"), hot?.hot);
  // Every window has spellcheck off; this keeps the session from setting up (and fetching) dictionaries anyway.
  session.defaultSession.setSpellCheckerEnabled(false);
  let mode: HubsMode;
  let pairing: PairingService;
  let cloud: Cloud;
  let hub: Hubs;
  let fixtureFile: string | null;
  try {
    const chosen = hubMode();
    fixtureFile = chosen.fixtureFile;
    mode = chosen.mode;
    const service = new Hubs(mode);
    hub = service;
    hubService = service;
    const connect: Parameters<typeof realPairingDeps>[1] = (url, key, target, hubName) => service.connect({ url, key }, target, hubName);
    const firstRun = () => service.firstRun();
    const listed = (url: string) => {
      const at = service.heldAt(url);
      return at === null ? null : { id: at.id, label: at.label, refused: at.service.state().phase === "refused" };
    };
    pairing = new PairingService(
      chosen.fixtureFile === null
        ? realPairingDeps(FLEETD_DIR, connect, listed, firstRun, chosen.keyStore)
        : fixturePairingDeps(chosen.fixtureFile, connect, listed, firstRun),
    );
    cloud =
      chosen.fixtureFile === null
        ? realCloud(builtCloudConfig(), service, FLEETD_DIR, !RELEASE_BUILD, async (url) => {
            const checked = externalUrl(url);
            if (!checked.ok) throw new Error(checked.message);
            await shell.openExternal(checked.url);
          })
        : new FixtureCloud(readCloudSection(chosen.fixtureFile));
  } catch (error) {
    appLog.write({ source: "main", what: "fleetd couldn't start", error: asError(error) });
    console.error(error instanceof Error ? error.message : error);
    app.exit(2);
    return;
  }
  // Came back from installing an update at a quiet moment: the first window reopens as it was (openApp).
  let back = fixtureFile === null ? takeRestart(restartFile(), app.getVersion(), Date.now()) : null;
  // onHotPage: a page on a renderer hot update dies on that bundle, which rolls back by itself; not this build's to judge.
  const updater = updates(fixtureFile, {
    now: async () => {
      const main = [appWindow, macWindow].filter((w) => w !== undefined && !w.isDestroyed()) as BrowserWindow[];
      const pages = [...main, ...sessionWindows.windows()];
      const others = othersShown(pages, BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()));
      const idle = ownUse.idleSeconds(Date.now());
      // The pages are asked only once the rest is quiet. A session window's page too: it holds only as any page does (a
      // screen taken over, words typed), as it comes back.
      if (!isQuiet({ others, held: dialogUp() }, idle)) return false;
      return isQuiet({ others, held: (await Promise.all(pages.map(pageHolds))).some((h) => h) }, idle);
    },
    restarting: (version) => {
      const main = [appWindow, macWindow].find((w) => w !== undefined && !w.isDestroyed());
      let hash = "";
      try {
        hash = main === undefined ? "" : new URL(main.webContents.getURL()).hash;
      } catch {
        // No page yet: it opens on its first screen.
      }
      const window = main === undefined ? "none" : main.isVisible() && !main.isMinimized() ? "shown" : "minimized";
      const focused = main?.isFocused() === true;
      markRestart(restartFile(), { version, at: Date.now(), window, focused, hash, sessions: sessionWindows.kept() });
    },
    failed: (version) => restartFailed(restartFile(), version),
  }, onHotPage);
  const presence = new PresenceSetting(join(app.getPath("userData"), "presence.json"));
  const sessionWindows = new SessionWindows((hash, back) => {
    const win = new BrowserWindow({
      width: 1180,
      height: 820,
      minWidth: 720,
      minHeight: 520,
      show: false,
      title: "Screen · fleetd",
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#111214" : "#ffffff",
      ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: TRAFFIC_LIGHTS } : {}),
      webPreferences: pagePreferences(mode),
    });
    revealWhenReady(win, () => {
      if (back === undefined) win.show();
      else comeBack(win, back === "minimized");
    });
    void win.loadURL(`${pageUrl()}${hash}`);
    return win;
  });
  // Set up this Mac for agents: a small window of its own on the page's `#/mac-setup`, never the full interface. On
  // the agents' Mac it is the app's only window: it opens on the Mac's status, and the app's own window never opens
  // there. Setting up from Welcome closes the app's window, so one window shows at a time; closing this one before
  // the Mac joined (or after it left) brings Welcome back.
  let macWindow: BrowserWindow | undefined;
  let appWindow: BrowserWindow | undefined;
  /** This Mac is the agents' Mac (its node.json), as last read: what a new window opens on. */
  let agentsMac = false;
  const readAgentsMac = async () => (agentsMac = (await macSetup.current?.status())?.kind === "joined");
  const openApp = () => {
    const b = back;
    back = null;
    // Its session windows come back on their sessions, whatever the app's own window does.
    if (b?.sessions !== undefined) sessionWindows.reopen(b.sessions);
    // Restarted into an update with no window open: it stays that way until the app is opened.
    if (b?.window === "none") return;
    if (agentsMac) macSetupWindow.show(b);
    else if (appWindow === undefined || appWindow.isDestroyed()) appWindow = createWindow(mode, b);
    else appWindow.focus();
  };
  const macSetupWindow = {
    /** `b`: back from a quiet restart into an update, as it was: in front if it was, else without the focus. */
    show: (b: Restart | null = null) => {
      if (appWindow !== undefined && !appWindow.isDestroyed()) appWindow.close();
      if (macWindow !== undefined && !macWindow.isDestroyed()) {
        if (macWindow.isMinimized()) macWindow.restore();
        macWindow.focus();
        return;
      }
      const win = new BrowserWindow({
        width: 460,
        height: 640,
        minWidth: 400,
        minHeight: 480,
        show: false,
        title: "fleetd",
        backgroundColor: nativeTheme.shouldUseDarkColors ? "#111214" : "#ffffff",
        titleBarStyle: "hiddenInset" as const,
        trafficLightPosition: TRAFFIC_LIGHTS,
        webPreferences: pagePreferences(mode),
      });
      win.once("ready-to-show", () => {
        if (b === null || b.focused === true) return win.show();
        comeBack(win, b.window === "minimized");
      });
      win.once("closed", () => {
        if (macWindow === win) macWindow = undefined;
        // Not (or no longer) the agents' Mac: the app's own window, Welcome until a hub is added.
        void readAgentsMac().then((joined) => {
          if (!joined && !quitting && (appWindow === undefined || appWindow.isDestroyed())) openApp();
        });
      });
      void win.loadURL(`${pageUrl()}#/mac-setup`);
      macWindow = win;
    },
    /** Back to the app's own window: after leaving, or from the code step. */
    exit: () => {
      if (macWindow === undefined || macWindow.isDestroyed()) return void readAgentsMac().then(openApp);
      macWindow.close();
    },
  };
  // The agents' Mac's menu bar: an icon once this Mac is joined as the agents' Mac, on macOS; under a fixture with
  // FLEETD_FIXTURE_MAC, on any computer, for QA (macSetupFixture.ts).
  // Set once registerIpc made it, below; the icon looks only after that.
  const macSetup: { current?: MacSetup } = {};
  const dark = () => nativeTheme.shouldUseDarkColors;
  const menuBar = new MenuBar({
    joined: async () => (await macSetup.current?.status())?.kind === "joined",
    tray: () => new Tray(trayIcon()),
    popover: () => {
      const mac = process.platform === "darwin";
      const win = new BrowserWindow({
        width: POPOVER_WIDTH,
        height: 420,
        show: false,
        frame: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        title: "fleetd",
        // On macOS a menu's own material, which the page leaves clear; elsewhere the theme's surface.
        backgroundColor: mac ? "#00000000" : dark() ? "#1c1c1f" : "#ffffff",
        ...(mac ? { type: "panel" as const, vibrancy: "menu" as const, visualEffectState: "active" as const, roundedCorners: true } : {}),
        webPreferences: pagePreferences(mode),
      });
      if (mac) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      void win.loadURL(`${pageUrl()}#/menubar`);
      return win;
    },
    area: (at) => screen.getDisplayNearestPoint(at).workArea,
    menu: (items) => Menu.buildFromTemplate(menuTemplate(items)),
    openApp: () => {
      if (agentsMac) macSetupWindow.show();
      else opener.focus();
    },
    quit: () => app.quit(),
    openAtLogin: () => app.getLoginItemSettings().openAtLogin,
    // Never under a fixture: QA leaves the machine it runs on as it was.
    setOpenAtLogin: (on) => {
      if (mode.kind !== "fixture") app.setLoginItemSettings({ openAtLogin: on });
    },
    marker: join(app.getPath("userData"), "menu-bar-login"),
  });
  const notifier = new Notifier(opener);
  const personalComputer: PersonalComputerController =
    mode.kind === "fixture"
      ? createFixturePersonalComputer(hostName(), mode.fixture.now)
      : new PersonalComputerManager({
          dir: join(FLEETD_DIR, "personal-computer"),
          platform: process.platform,
          computerName: () => hostName(),
          now: () => Date.now(),
          seal: mode.credentials.crypto,
          workspace: (id) => hub.get(id),
          macScreenHelperPath: () => resolvePackagedMacScreenHelperPath(process.resourcesPath),
          selfBundleId: "sh.fleetd.app",
          spawnChild: (config) =>
            spawnUtilityPersonalComputerChild(
              () =>
                utilityProcess.fork(join(import.meta.dirname, "personalComputerChild.js"), [], {
                  serviceName: "fleetd personal computer",
                  stdio: "ignore",
                }),
              config,
            ),
          mayRemain: (bot) => notifier.mayRemain(bot),
        });
  const headlessLinux = process.platform === "linux" && !process.env["DISPLAY"] && !process.env["WAYLAND_DISPLAY"];
  const personalComputerTray = new PersonalComputerTray({
    platform: process.platform,
    createTray: () =>
      headlessLinux
        ? { setTitle: () => undefined, setToolTip: () => undefined, setContextMenu: () => undefined, destroy: () => undefined }
        : asTrayLike(new Tray(trayIcon())),
    buildMenu: (template) => Menu.buildFromTemplate(template),
    stop: (id, runId) => personalComputer.stop(id, runId),
    openSettings: () => opener.command("settings.open"),
  });
  personalComputer.onActiveChange((active) => personalComputerTray.update(active));
  hub.onLive((id) => void personalComputer.onHubLive(id));
  hub.onChange(() => personalComputer.onHubsChanged());
  if (mode.kind === "fixture") {
    // Fixture-only QA hook (never present in release builds) to drive switch states and inspect the tray.
    (globalThis as Record<string, unknown>)["__fleetdQaPersonalComputer"] = {
      controller: personalComputer,
      tray: personalComputerTray,
    };
  }
  macSetup.current = registerIpc(hub, { opener, notifier, log: appLog, updates: updater, presence, sessionWindows, macSetupWindow, menuBar, personalComputer, reportProblem: help.reportProblem, ...(hot === null ? {} : { renderer: hot.hot }) }, pairing, cloud);
  if (process.platform === "darwin") {
    setInterval(() => {
      void macSetup.current?.status().then((status) => {
        if (status.kind === "joined") return macSetup.current?.health(status.found.hubUrl);
        return undefined;
      }).catch(() => undefined);
    }, 30_000).unref();
  }
  if (process.platform === "darwin" || (mode.kind === "fixture" && process.env["FLEETD_FIXTURE_MAC"] !== undefined)) menuBar.start();
  // QA opens the popover at once, under a fixture only: it has no menu bar to click.
  if (mode.kind === "fixture" && process.env["FLEETD_FIXTURE_MAC_OPEN"] === "1") void menuBar.look().then(() => menuBar.show({ pinned: true }));
  installMenu(opener, help, process.platform === "darwin" ? () => macSetupWindow.show() : undefined);
  claimOnFirstRun();
  // The hubs' live feeds only fill what windows show: paused while every window is hidden or minimized (or, on macOS,
  // closed with the app still running), and asked for again, in full, once one is about to show.
  const windowsShown = () => hub.windowsShown(BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.isVisible() && !w.isMinimized()));
  app.on("browser-window-created", (_event, win) => {
    hub.windowsShown(true);
    win.on("show", windowsShown).on("hide", windowsShown).on("minimize", windowsShown).on("restore", windowsShown).on("closed", windowsShown);
  });
  app.on("browser-window-focus", () => {
    hub.windowsShown(true);
    hub.windowFocused();
    updater.focused();
    hot?.focused();
  });
  const stopOnline = watchWake(powerMonitor, () => net.isOnline(), () => hub.systemResumed(), () => hub.linkInDoubt());
  const stopPresence = startPresence({
    on: () => presence.on,
    focused: () => BrowserWindow.getFocusedWindow() !== null,
    active: (seconds) => powerMonitor.getSystemIdleState(seconds) === "active",
    // Each hub hears its own project on screen, if any (Hubs.presence).
    project: () => null,
    send: (frame) => hub.presence(frame),
  });
  let pcQuitDone = false;
  app.on("before-quit", (event) => {
    if (pcQuitDone || !personalComputer.hasLiveChildren()) return;
    event.preventDefault();
    pcQuitDone = true;
    void personalComputer.dispose().finally(() => app.quit());
  });
  app.on("will-quit", () => {
    stopPresence();
    stopOnline();
    void personalComputer.dispose();
    personalComputerTray.dispose();
    hub.stop();
  });
  opener.setHooks({
    // The agents' Mac has no app window: its status window instead.
    create: openApp,
    activateApp: () => {
      if (process.platform === "darwin") app.focus({ steal: true });
    },
    login: (link) =>
      void allowCliLogin(link, {
        held: (url) => {
          const at = hub.heldAt(url);
          const keyed = at?.service.keyed() ?? null;
          return at === null || keyed === null ? null : { label: at.label, keyed };
        },
        fetch: (url, init) => net.fetch(url, init),
        ask: async (message, detail) => {
          const shown = { type: "question" as const, message, detail, buttons: ["Allow", "Don't allow"], defaultId: 1, cancelId: 1, noLink: true };
          const win = BrowserWindow.getFocusedWindow();
          return (await showMessageBox(win, shown)).response === 0;
        },
        tell: (message, detail) => void showMessageBox(null, { type: "info", message, detail, buttons: ["OK"] }),
      }),
  });
  // The hubs dial as the window opens: the hub answers while the page loads (its renderer is a process of its own
  // starting up), and the page's subscribe gets the snapshot main holds, not a round trip after it asks.
  // On the agents' Mac, its status window alone (node.json says so before any page loads); elsewhere openApp() runs
  // synchronously without waiting on macSetup's async disk check.
  hub.start();
  void personalComputer.start();
  if (process.platform === "darwin" || process.env["FLEETD_FIXTURE_MAC"] !== undefined) void readAgentsMac().then(openApp);
  else openApp();
  updater.start();
  hot?.start();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().every((w) => w.isDestroyed() || !w.isVisible())) void readAgentsMac().then(openApp);
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

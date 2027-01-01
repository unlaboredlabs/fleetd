import { app, BrowserWindow, clipboard, ipcMain, Menu, nativeTheme, shell, systemPreferences, type IpcMainInvokeEvent } from "electron";
import { AppMetrics } from "../shared/appMetrics";
import { AppReplay } from "../shared/appReplay";
import { liveGrant } from "../shared/metricsGrant";
import { IPC, type InvokeChannel } from "../shared/channels";
import type { AppLog } from "./applog";
import { artifactFrames } from "./artifactFrames";
import { parseRequest, type CallRequest, type FileRequest, type RequestArgs } from "../shared/ipc";
import type { BrowserInput } from "../shared/contracts";
import type { OpenOutcome } from "../shared/hub";
import { showMessageBox } from "./dialogs";
import { externalUrl } from "./external";
import type { Hubs } from "./hub/hubs";
import { claimLinkHandler, linkHandlerStatus } from "./linkHandlerMain";
import type { PairingService } from "./pairing/service";
import type { Cloud } from "./cloud";
import type { PresenceSetting } from "./presence";
import { cancelGithubApp, createGithubApp } from "./github";
import { cancelGithubConnect, connectGithub } from "./githubConnect";
import { signInReturn, signInStart } from "./signInReturn";
import { submitClaudeAccount, submitConnection, submitGoogleKey, submitHostAppKey, submitMcpOauthClient, submitMcpServer, submitOnePassword, submitProjectEnv, submitSandboxKey, submitSecret, submitBrowserProxy, submitToolOptions } from "./secret";
import { applyMenuState } from "./menuState";
import { authorizer, copyVaultField, proveHere, revealVaultItem, saveVaultItem, unlockVault } from "./vault";
import type { Notifier } from "./notify";
import type { Opener } from "./opener";
import { hostName, pickFolder, readDrop } from "./projects";
import { copyImage, copyPng, downloadFile, type FileIO, openFile, saveFile, showSaved } from "./files";
import { savePageFile, saveReport } from "./report";
import { appUrl } from "./hub/protocol";
import { RELEASE_BUILD } from "./build";
import { fixtureRequest } from "./hub/fixture";
import { fleetdDir, joinHere, machineFingerprint, realPorts, thisComputer } from "./joinHere";
import type { JoinHere } from "../shared/joinHere";
import { hubOrigin, MacSetup, realMacPorts, signedInPorts } from "./macSetup";
import { MAC_PERSONAL_PANE_URLS, readMacPersonalPermissions, requestMacPersonalPermission } from "./macPersonalTcc";
import type { MenuBar } from "./menuBar";
import type { PersonalComputerController } from "./personalComputer";
import { fixtureMacPorts } from "./macSetupFixture";
import { softwareCompositing } from "./compositing";
import { isOwnPage } from "./security";
import type { SessionWindows } from "./sessionWindow";
import type { Updates } from "./updater";
import { desktopPlatform, ErrorReports, reportOf, routeHub } from "../shared/errorReport";
import type { RendererHot } from "./renderer-hot";
import { buildPlatform, BuildReports, desktopBuild } from "./buildReport";

/** Only our own top-level page may call main: not a subframe, not a local file, not a page navigated elsewhere. */
const trustedSender = (event: IpcMainInvokeEvent): boolean => {
  const frame = event.senderFrame;
  return frame !== null && frame === event.sender.mainFrame && isOwnPage(frame.url);
};

/** The least time between two of a file's progress frames to its window: smooth, and no flood of IPC. */
const PROGRESS_EVERY_MS = 100;

/** Asked for as main loads, before Chromium's GPU process has started. */
const compositesInSoftware = softwareCompositing(app);

const handle = <C extends InvokeChannel>(
  channel: C,
  handler: (event: IpcMainInvokeEvent, ...args: RequestArgs<C>) => unknown,
): void => {
  ipcMain.handle(channel, (event, ...raw: Array<unknown>) => {
    if (!trustedSender(event)) throw new Error(`${channel}: refused, not the app's own page.`);
    const parsed = parseRequest(channel, raw);
    if (!parsed.ok) throw new Error(`${channel}: invalid request. ${parsed.reason}`);
    return handler(event, ...parsed.args);
  });
};

export const registerIpc = (
  hubs: Hubs,
  frame: {
    opener: Opener;
    notifier: Notifier;
    log: AppLog;
    updates: Updates;
    presence: PresenceSetting;
    sessionWindows: SessionWindows;
    /** Set up this Mac for agents' own window. */
    macSetupWindow: { show(): void; exit(): void };
    /** The agents' Mac's menu bar icon and its popover. */
    menuBar: Pick<MenuBar, "look" | "fit" | "hide" | "showMenu">;
    /** "Let bots use this computer" (main/personalComputer.ts). */
    personalComputer: PersonalComputerController;
    /** Report a problem: a mail to support with the diagnostics, and an error card's details above them. */
    reportProblem: (details?: string) => void;
    /** Renderer hot updates (renderer-hot.ts), in a release build that takes them. */
    renderer?: Pick<RendererHot, "pageError" | "pageVersion" | "version">;
  },
  pairing: PairingService,
  cloud: Cloud,
): MacSetup => {
  // A hub removed while a call was on its way answers as an unpaired one would.
  const gone = { ok: false, error: { code: "offline", message: "That workspace was removed from this app." } } as const;
  const call = (id: string) => (tool: string, input: unknown, timeoutMs?: number) =>
    hubs.get(id)?.call({ tool, input: input as CallRequest["input"], ...(timeoutMs === undefined ? {} : { timeoutMs }) }) ?? Promise.resolve(gone);
  handle(IPC.hubsList, () => hubs.list());
  // A cloud workspace's new name goes to the cloud first, which names it for everyone; refused, nothing changes here.
  handle(IPC.hubsUpdate, async (_event, id, change) => {
    const renamed = await cloud.rename(id, change.label);
    return renamed.ok ? hubs.update(id, change) : renamed;
  });
  hubs.onChange((list) => {
    for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send(IPC.hubsChanged, list);
  });
  handle(IPC.hubSubscribe, (event, id) => hubs.get(id)?.subscribe(event.sender));
  handle(IPC.hubUnsubscribe, (event, id) => hubs.get(id)?.unsubscribe(event.sender));
  handle(IPC.hubCall, (_event, id, request) => hubs.get(id)?.call(request) ?? gone);
  handle(IPC.hubChat, (_event, id, project) => hubs.get(id)?.chat(project));
  handle(IPC.hubFocus, (_event, id, workstreamId) => hubs.get(id)?.focus(workstreamId));
  handle(IPC.hubWatch, (event, id, session, video) => hubs.get(id)?.watch(event.sender, session, video));
  handle(IPC.hubThumbs, (event, id, on) => hubs.get(id)?.thumbs(event.sender, on));
  // Checked against the contract's shape above; an absent field may arrive as undefined, which JSON leaves out.
  handle(IPC.hubInput, (_event, id, session, input) => hubs.get(id)?.input(session, input as BrowserInput));
  handle(IPC.hubRtc, (_event, id, session, peer, offer) => hubs.get(id)?.rtc(session, peer, offer));
  handle(IPC.hubRtcWatch, (_event, id, session, peer) => hubs.get(id)?.rtcWatch(session, peer));
  handle(IPC.hubResync, (_event, id) => hubs.get(id)?.resync());
  handle(IPC.hubRetryNow, (_event, id) => hubs.get(id)?.retryNow());
  handle(IPC.hubCacheRead, (_event, id) => hubs.get(id)?.cacheReadAsync() ?? null);
  handle(IPC.hubCacheWrite, (_event, id, text) => hubs.get(id)?.cacheWriteAsync(text));
  handle(IPC.hubConnect, (_event, { target, ...request }) => hubs.connect(request, target));
  // Signed out there first (its key revoked), so Remove cuts this device off and doesn't only blank it.
  handle(IPC.hubForget, async (_event, id) => {
    await hubs.signOutAndRemove(id);
  });
  handle(IPC.secretSubmit, (_event, id, request) => submitSecret(request, call(id)));
  handle(IPC.projectEnvSubmit, (_event, id, request) => submitProjectEnv(request, call(id)));
  handle(IPC.mcpServerSubmit, (_event, id, request) => submitMcpServer(request, call(id)));
  handle(IPC.sandboxKeySubmit, (_event, id, request) => submitSandboxKey(request, call(id)));
  handle(IPC.browserProxySubmit, (_event, id, request) => submitBrowserProxy(request, call(id)));
  handle(IPC.mcpOauthClientSubmit, (_event, id, request) => submitMcpOauthClient(request, call(id)));
  handle(IPC.googleKeySubmit, (_event, id, request) => submitGoogleKey(request, call(id)));
  handle(IPC.hostAppKeySubmit, (_event, id, request) => submitHostAppKey(request, call(id)));
  handle(IPC.githubAppCreate, (_event, id, request) =>
    createGithubApp(request, call(id), async (url) => {
      const checked = externalUrl(url);
      if (!checked.ok) throw new Error(checked.message);
      await shell.openExternal(checked.url);
    }),
  );
  handle(IPC.githubAppCancel, () => {
    cancelGithubApp();
    cancelGithubConnect();
  });
  handle(IPC.signInReturn, (_event, id) => signInReturn(call(id)));
  handle(IPC.githubConnect, async (_event, id) => {
    const result = await connectGithub(call(id), async (url) => {
      const checked = externalUrl(url);
      if (!checked.ok) throw new Error(checked.message);
      await shell.openExternal(checked.url);
    });
    if (result.ok) metrics.update(id, "account_connected");
    return result;
  });
  handle(IPC.connectionSubmit, (_event, id, request) => submitConnection(request, call(id)));
  handle(IPC.toolOptionsSubmit, (_event, id, request) => submitToolOptions(request, call(id)));
  handle(IPC.claudeAccountSubmit, (_event, id, request) => submitClaudeAccount(request, call(id)));
  handle(IPC.onePasswordSubmit, (_event, id, request) => submitOnePassword(request, call(id)));
  // A vault value is shown or copied only once the person proves they're here (main/vault.ts proveHere): macOS's own
  // dialog on a Mac, which takes Touch ID or the Mac's password; elsewhere a native confirm the page can't answer.
  const vaultAuthorize = authorizer({
    now: () => Date.now(),
    prove: proveHere({
      platform: process.platform,
      ownerAuth: (what) => systemPreferences.promptTouchID(what),
      confirm: async (what) => {
        const verb = what.split(" ")[0] ?? "show";
        const options = {
          type: "question" as const,
          buttons: [verb.charAt(0).toUpperCase() + verb.slice(1), "Cancel"],
          defaultId: 0,
          cancelId: 1,
          message: `${what.charAt(0).toUpperCase()}${what.slice(1)}?`,
          detail: "It's shown for 30 seconds, and a copy leaves the clipboard after a minute. Every reveal is in the vault's activity.",
        };
        const win = BrowserWindow.getFocusedWindow();
        const answer = await showMessageBox(win, options);
        return answer.response === 0;
      },
    }),
  });
  handle(IPC.vaultSave, (_event, id, request) => saveVaultItem(request, call(id)));
  handle(IPC.vaultReveal, (_event, id, request) => revealVaultItem(request, call(id), vaultAuthorize, id));
  handle(IPC.vaultCopy, (_event, id, request) =>
    copyVaultField(request, call(id), vaultAuthorize, id, {
      readClipboard: () => clipboard.readText(),
      writeClipboard: (text) => clipboard.writeText(text),
      later: (fn, ms) => void setTimeout(fn, ms).unref(),
    }),
  );
  handle(IPC.vaultUnlock, (_event, id, request) => unlockVault(request, call(id)));
  handle(IPC.systemHostName, () => hostName());
  // This computer joins the hub the page's Add machine is on, and each hub keeps its own join's state. One join at a
  // time, as there is one fleetd dir here: asked again for the same hub while it runs, the page gets that one and
  // follows it on the push channel; asked for another hub, it is told to wait.
  let joining: { readonly hub: string; readonly run: Promise<JoinHere> } | undefined;
  const lastJoin = new Map<string, JoinHere>();
  const sendJoin = (id: string) => (state: JoinHere) => {
    lastJoin.set(id, state);
    for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send(IPC.machinesJoinHereChanged, id, state);
  };
  handle(IPC.machinesJoinHere, (_event, id, machineId): Promise<JoinHere> => {
    if (joining !== undefined && joining.hub !== id) {
      const other = hubs.list().find((h) => h.id === joining?.hub)?.label ?? "another workspace";
      return Promise.resolve({ machineId, state: "failed", steps: [], message: `This computer is joining ${other} now; try again once that is done.` });
    }
    if (joining === undefined) {
      const run = joinHere(realPorts(call(id)), machineId, sendJoin(id)).finally(() => {
        joining = undefined;
      });
      joining = { hub: id, run };
    }
    return joining.run;
  });
  handle(IPC.machinesJoinHereState, (_event, id) => lastJoin.get(id) ?? null);
  // Under a fixture, a computer that is neither, whatever this one holds.
  handle(IPC.machinesThisComputer, () => (fixtureRequest(process.env, RELEASE_BUILD).kind === "fixture" ? { kind: "none" } : machineFingerprint().then((fp) => thisComputer(fleetdDir(), fp))));
  // Set up this Mac for agents: one at a time, as there is one fleetd dir here. Its pane URLs are main's constants.
  // Under a fixture, a Mac that isn't there (macSetupFixture.ts).
  const macSetup = new MacSetup(
    fixtureRequest(process.env, RELEASE_BUILD).kind === "fixture"
      ? fixtureMacPorts()
      : // It trades its code over plain HTTP, as the Mac holds no key of its own. Only a hub admin's Update uses a key:
        // that of a hub this app is signed in to here (signedInPorts).
        realMacPorts(realPorts(() => Promise.resolve(gone)), {
          knownHubs: () => hubs.list().flatMap((h) => hubs.get(h.id)?.url() ?? []),
          openPane: (url) => shell.openExternal(url),
          // Only a hub this app is signed in to here: an admin's key updates it from the setup window.
          ...signedInPorts(() => hubs.list().flatMap((h) => {
            const url = hubs.get(h.id)?.url();
            return url === null || url === undefined ? [] : [{ url, call: call(h.id) }];
          })),
        }),
    (join) => {
      for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send(IPC.macSetupJoinChanged, join);
      // Joined: the menu bar's icon comes now.
      if (join.state === "done") void frame.menuBar.look();
    },
  );
  /** The hub this app is signed in to at the Mac's hub's address; under a fixture, the fixture's. */
  const hubIdFor = (hubUrl: string): string | null => {
    if (fixtureRequest(process.env, RELEASE_BUILD).kind === "fixture") return hubs.list()[0]?.id ?? null;
    const origin = hubOrigin(hubUrl);
    return hubs.list().find((h) => {
      const url = hubs.get(h.id)?.url();
      return url !== null && url !== undefined && hubOrigin(url) === origin;
    })?.id ?? null;
  };
  handle(IPC.macSetupOpen, () => {
    if (process.platform === "darwin") frame.macSetupWindow.show();
  });
  handle(IPC.macSetupRedeem, (_event, request) => macSetup.redeem(request));
  handle(IPC.macSetupJoin, () => macSetup.join());
  handle(IPC.macSetupHealth, (_event, hub) => macSetup.health(hub ?? undefined));
  handle(IPC.macSetupPane, (_event, pane) => macSetup.openPane(pane));
  handle(IPC.macSetupRestart, () => macSetup.restart());
  handle(IPC.macSetupStatus, () => macSetup.status());
  handle(IPC.macSetupCancel, () => macSetup.cancel());
  handle(IPC.macSetupUpdateHub, (_event, hub) => macSetup.updateHub(hub));
  handle(IPC.macSetupLeave, async () => {
    const left = await macSetup.leave();
    // Gone: the menu bar's icon goes with it.
    if (left.ok) void frame.menuBar.look();
    return left;
  });
  handle(IPC.macSetupExit, () => frame.macSetupWindow.exit());
  handle(IPC.macPersonalPermissions, () => readMacPersonalPermissions());
  handle(IPC.macPersonalRequest, (_event, kind) =>
    requestMacPersonalPermission(kind, { openExternal: (url) => shell.openExternal(url) }),
  );
  handle(IPC.macPersonalOpenPane, async (_event, kind) => {
    if (process.platform !== "darwin") return;
    await shell.openExternal(MAC_PERSONAL_PANE_URLS[kind]);
  });
  handle(IPC.menuBarRead, () => macSetup.menuBar(hubIdFor));
  handle(IPC.menuBarFit, (_event, height) => frame.menuBar.fit(height));
  handle(IPC.menuBarHide, () => frame.menuBar.hide());
  handle(IPC.menuBarMenu, () => frame.menuBar.showMenu());
  handle(IPC.personalComputerState, (_event, id) => frame.personalComputer.snapshot(id));
  handle(IPC.personalComputerEnable, (_event, id) => frame.personalComputer.enable(id));
  handle(IPC.personalComputerDisable, (_event, id) => frame.personalComputer.disable(id));
  handle(IPC.personalComputerStop, (_event, id, runId) => frame.personalComputer.stop(id, runId));
  handle(IPC.personalComputerActive, () => frame.personalComputer.active());
  frame.personalComputer.onChange((id, snapshot) => {
    for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send(IPC.personalComputerChanged, id, snapshot);
  });
  frame.personalComputer.onActiveChange((active) => {
    for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send(IPC.personalComputerActiveChanged, active);
  });
  // Told to every window; the app window alone listens, and takes it. With none open it waits for the next one.
  frame.personalComputer.onPermissionNeeded(() => {
    for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send(IPC.macPersonalPermissionNeeded);
  });
  handle(IPC.macPersonalTakePrompt, () => frame.personalComputer.takePermissionPrompt());
  handle(IPC.projectsPickFolder, (event) => pickFolder(event.sender));
  handle(IPC.projectsReadDrop, (_event, path) => readDrop(path));
  handle(IPC.softwareCompositing, compositesInSoftware);
  handle(IPC.copy, (_event, text) => clipboard.writeText(text));
  handle(IPC.artifactFrame, (_event, html) => artifactFrames.put(html));
  handle(IPC.pairStart, () => pairing.start());
  handle(IPC.pairProbe, (_event, address) => pairing.probe(address));
  handle(IPC.pairRedeem, (_event, request) => pairing.redeem(request));
  handle(IPC.pairLook, (_event, request) => pairing.look(request));
  handle(IPC.pairAuto, () => pairing.auto());
  handle(IPC.pairStore, () => pairing.store());
  handle(IPC.pairSetup, () => pairing.setup());
  handle(IPC.cloudState, () => cloud.state());
  handle(IPC.cloudSignIn, (_event, ...args) => cloud.signIn(args[0]?.move === true));
  handle(IPC.cloudFinish, (_event, ...[join, make]) => cloud.finish(join, make === true));
  handle(IPC.cloudNotMe, () => cloud.notMe());
  handle(IPC.cloudCancel, () => cloud.cancel());
  handle(IPC.cloudReopen, () => cloud.reopen());
  handle(IPC.cloudLink, () => cloud.link());
  // Signed out here at once; a workspace its revoke couldn't reach is named afterwards, as Settings used to name it.
  handle(IPC.cloudSignOut, () =>
    cloud.signOut((kept) => {
      const options = { type: "warning" as const, message: "Some workspaces weren't reached", detail: `${kept.join(", ")} couldn't be reached, so this device stays in its Devices until someone signs it out there.` };
      const win = BrowserWindow.getFocusedWindow();
      void showMessageBox(win, options);
    }),
  );
  handle(IPC.cloudConnectComputer, (_event, id) => cloud.connectComputer(id));
  handle(IPC.cloudMoveTargets, () => cloud.moveTargets());
  handle(IPC.cloudWorkspaces, () => cloud.workspaces());
  handle(IPC.cloudMove, (_event, from, to) => cloud.move(from, to));
  handle(IPC.cloudInvites, (_event, id) => cloud.invites(id));
  handle(IPC.cloudInvite, (_event, id, request) => cloud.invite(id, request));
  handle(IPC.cloudRevokeInvite, (_event, id, inviteId) => cloud.revokeInvite(id, inviteId));
  handle(IPC.cloudDeleteTeam, (_event, id, name) => cloud.deleteTeam(id, name));
  handle(IPC.cloudNewWorkspace, (_event, from, name) => cloud.newWorkspace(from, name));
  handle(IPC.cloudDeleteAccount, (_event, email) => cloud.deleteAccount(email));
  handle(IPC.cloudAccountPreview, () => cloud.accountPreview());
  handle(IPC.cloudInstallGithub, (_event, id) => cloud.installGithub(id));
  handle(IPC.cloudInstallHost, (_event, id, host) => cloud.installHost(id, host));
  handle(IPC.cloudPhoneLink, (_event, id) => cloud.phoneLink(id));
  handle(IPC.cloudGithubRepos, (_event, id) => cloud.githubRepos(id));
  handle(IPC.cloudStartLater, (_event, id) => cloud.startLater(id));
  handle(IPC.cloudBilling, (_event, id) => cloud.billing(id));
  handle(IPC.cloudBillingOpen, (_event, id, what) => cloud.billingOpen(id, what));
  handle(IPC.cloudBillingCap, (_event, id, capCents) => cloud.billingCap(id, capCents));
  handle(IPC.cloudBillingLimit, (_event, id, of, limitCents) => cloud.billingLimit(id, of, limitCents));
  handle(IPC.cloudBillingWarnings, (_event, id, on) => cloud.billingWarnings(id, on));
  handle(IPC.cloudSignin, (_event, id) => cloud.signin(id));
  handle(IPC.cloudSigninSet, (_event, id, { require, domainJoin }) => cloud.signinSet(id, { ...(require === undefined ? {} : { require }), ...(domainJoin === undefined ? {} : { domainJoin }) }));
  handle(IPC.cloudSigninDomain, (_event, id) => cloud.signinDomain(id));
  handle(IPC.cloudSigninCompany, (_event, id, page) => cloud.signinCompany(id, page));
  handle(IPC.cloudConnector, (_event, id, request) => cloud.connector(id, request));
  handle(IPC.appSessionWindow, (_event, request) => frame.sessionWindows.show(request));
  const openExternal = async (url: string, via?: (checked: string) => string | null): Promise<OpenOutcome> => {
    const checked = externalUrl(url);
    if (!checked.ok) return checked;
    try {
      await shell.openExternal(via?.(checked.url) ?? checked.url);
      return { ok: true };
    } catch (error) {
      return { ok: false, message: `The browser didn't open: ${String(error)}` };
    }
  };
  handle(IPC.openExternal, (_event, url) => openExternal(url));
  handle(IPC.signInOpen, (_event, returnTo, url) => openExternal(url, (checked) => (returnTo === null ? null : signInStart(returnTo, checked))));
  // A file's transfer: its hub's calls and /app address, its progress to the window that asked (a few times a second,
  // and its last), and its cancel, under the page's name for it.
  const transfers = new Map<string, AbortController>();
  const transfer = async <T>(event: IpcMainInvokeEvent, id: string, request: FileRequest, run: (io: FileIO) => Promise<T>): Promise<T> => {
    const name = request.transfer;
    const controller = new AbortController();
    if (name !== undefined) {
      transfers.get(name)?.abort();
      transfers.set(name, controller);
    }
    const url = hubs.get(id)?.url();
    const dialled = url === null || url === undefined ? undefined : appUrl(url);
    let sent = 0;
    const progress = (done: number, total: number) => {
      const now = Date.now();
      if (name === undefined || event.sender.isDestroyed() || (done < total && now - sent < PROGRESS_EVERY_MS)) return;
      sent = now;
      event.sender.send(IPC.fileProgress, name, done, total);
    };
    try {
      return await run({ call: call(id), base: dialled?.ok === true ? dialled.url : null, progress, signal: controller.signal });
    } finally {
      if (name !== undefined && transfers.get(name) === controller) transfers.delete(name);
    }
  };
  handle(IPC.fileOpen, (event, id, request) => transfer(event, id, request, (io) => openFile(io, request)));
  handle(IPC.fileSave, (event, id, request) => transfer(event, id, request, (io) => saveFile(io, request, event.sender)));
  handle(IPC.fileDownload, (event, id, request) => transfer(event, id, request, (io) => downloadFile(io, request)));
  handle(IPC.fileCancel, (_event, name) => {
    transfers.get(name)?.abort();
  });
  handle(IPC.fileShow, (_event, path) => showSaved(path));
  handle(IPC.fileCopyImage, (_event, id, request) => copyImage({ call: call(id) }, request));
  handle(IPC.reportSave, (event, request) => saveReport(request, event.sender));
  handle(IPC.pageImageCopy, (_event, bytes) => copyPng(bytes));
  handle(IPC.pageImageMenu, (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window === null) return null;
    return new Promise((resolve) => {
      Menu.buildFromTemplate([
        { label: "Save image…", click: () => resolve("save") },
        { label: "Copy image", click: () => resolve("copy") },
      ]).popup({ window, callback: () => resolve(null) });
    });
  });
  handle(IPC.pageFileSave, (event, request) => savePageFile(request, event.sender));
  handle(IPC.appReady, () => frame.opener.ready());
  handle(IPC.appNotify, (_event, request) => frame.notifier.show(request));
  // macOS shows it on the Dock icon; Linux only where the launcher supports badges (Unity), and ignores it elsewhere.
  handle(IPC.appBadge, (_event, count) => void app.setBadgeCount(count));
  handle(IPC.appTheme, (_event, mode) => {
    nativeTheme.themeSource = mode;
  });
  handle(IPC.appLinkHandler, (_event, claim) => (claim === null ? linkHandlerStatus() : claimLinkHandler(claim)));
  const granted = (id: string) => liveGrant(hubs.list().some((entry) => entry.id === id && entry.cloud === true), hubs.get(id)?.state());
  const metrics = new AppMetrics("desktop", () => frame.renderer?.version() ?? app.getVersion(), granted);
  const replays = new AppReplay("desktop", granted);
  const endReplay = () => {
    replays.stop();
    metrics.session = undefined;
  };
  handle(IPC.appMetrics, (_event, id, action) => {
    if (action === null) endReplay();
    metrics.update(id, action);
  });
  handle(IPC.appReplay, async (_event, id, action) => {
    if (action === null) {
      endReplay();
      return false;
    }
    // An end while it was on its way answers false too, so a session that is over is never named again.
    const sent = await replays.send(id, action);
    if (!sent || action.events.length > 0) metrics.session = sent ? action.session : undefined;
    return sent;
  });
  handle(IPC.appPresence, (_event, on) => (on === null ? frame.presence.on : frame.presence.set(on)));
  handle(IPC.appMenuState, (_event, enabled) => applyMenuState(Menu.getApplicationMenu(), enabled));
  handle(IPC.appReportProblem, (_event, details) => frame.reportProblem(details ?? undefined));
  handle(IPC.appLog, (event, { what, route, ...error }) => {
    frame.renderer?.pageError(event.sender.id);
    frame.log.write({ source: "window", what, route, error, page: frame.renderer?.pageVersion(event.sender.id) ?? null });
  });
  // Each error the log takes goes to the person's workspace too (shared/errorReport.ts): the one the screen names, else
  // the first. Not a fixture's, which is no workspace.
  if (fixtureRequest(process.env, RELEASE_BUILD).kind !== "fixture") {
    const reports = new ErrorReports((id, errors) => {
      const to = id !== null && hubs.get(id) !== undefined ? id : hubs.list()[0]?.id;
      if (to !== undefined) for (const error of errors) metrics.error(to, error);
      return to === undefined ? Promise.resolve() : call(to)("app_error_report", { errors });
    });
    const build = { platform: desktopPlatform(process.platform), build: app.getVersion(), os: process.getSystemVersion(), home: app.getPath("home") };
    frame.log.onWrite((entry) => {
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      const [width = 0, height = 0] = win === undefined || win.isDestroyed() ? [] : win.getContentSize();
      // The window's page dying (main/recovery.ts) is the app ending under the person.
      const fatal = /^The window's page died/u.test(entry.what);
      // A window's error names its own page's build: the renderer hot update that window runs, when it runs one (an open
      // window keeps its page when a newer one comes in, so it isn't always the one new windows load).
      const page = entry.source === "window" ? (entry.page ?? null) : null;
      reports.add(reportOf({ ...entry, window: { width, height }, fatal }, page === null ? build : { ...build, build: page }, Date.now()), routeHub(entry.route));
    });
    // Each workspace hears the build this app runs on each link, and the renderer hot update its windows run once a
    // page loads one (buildReport.ts), so when each build arrived here is known, not only once it logs an error.
    const builds = new BuildReports(
      (id, app) => call(id)("app_build_report", { app }),
      () => desktopBuild({ platform: buildPlatform(process.platform), version: app.getVersion(), page: frame.renderer?.version() ?? null }),
    );
    hubs.onLive((id) => builds.linked(id));
    app.on("browser-window-created", (_event, win) => {
      win.webContents.on("did-finish-load", () => builds.loaded(hubs.live()));
    });
  }
  handle(IPC.updatesState, () => frame.updates.state());
  handle(IPC.updatesCheck, () => frame.updates.check());
  handle(IPC.updatesInstall, () => frame.updates.install());
  frame.updates.onChange((state) => {
    for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send(IPC.updatesChanged, state);
  });
  return macSetup;
};

import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import type { LinkHandlerStatus, OpenTarget } from "../shared/app";
import { IPC } from "../shared/channels";
import type { CallOutcome, ConnectOutcome, DownloadOutcome, DropInfo, HubError, HubFrame, OpenOutcome, SaveOutcome, SecretOutcome } from "../shared/hub";
import type { VaultRevealOutcome } from "../shared/ipc";
import type { HubEntry, HubId } from "../shared/hubs";
import type { BillingCapOutcome, BillingLimitOutcome, BillingOpenOutcome, BillingOutcome, BillingWarningsOutcome, SigninDomainOutcome, SigninOutcome, CloudState, ConnectComputerOutcome, DeleteTeamOutcome, NewWorkspaceOutcome, ConnectGithubOutcome, FinishOutcome, GithubReposOutcome, InstallGithubOutcome, InstallHostOutcome, InviteOutcome, PhoneLinkOutcome, InvitesOutcome, MoveOutcome, MoveTarget, WorkspaceChoice, RevokeInviteOutcome, SignInOutcome, SignOutOutcome, AccountPreviewOutcome, DeleteAccountOutcome, ConnectorOutcome } from "../shared/cloud";
import type { JoinHere, ThisComputer } from "../shared/joinHere";
import type { MacMenuBarRead } from "../shared/macMenuBar";
import type { MacHealthRead, MacHubUpdateOutcome, MacJoin, MacLeaveOutcome, MacRedeemOutcome, MacRestartOutcome, MacSetupStatus } from "../shared/macSetup";
import type { MacPersonalPermissionPrompt, MacPersonalPermissionsStatus } from "../shared/macPersonalScreen";
import type { KeyStore, PairLook, PairOutcome, PairStart, Probe, SetupOutcome } from "../shared/pairing";
import type { PersonalComputerActionResult, PersonalComputerActive, PersonalComputerSnapshot } from "../shared/personalComputer";
import type { UpdatesState } from "../shared/updates";
import type { FleetdApi } from "./api";

/** Each hub's subscribers. */
const listeners = new Map<HubId, Set<(frame: HubFrame) => void>>();

// One IPC listener for all subscribers; the IpcRendererEvent (which carries `sender`) never reaches the page.
ipcRenderer.on(IPC.hubFrame, (_event: IpcRendererEvent, hub: HubId, frame: HubFrame) => {
  for (const listener of listeners.get(hub) ?? []) listener(frame);
});
const hubsListeners = new Set<(list: readonly HubEntry[]) => void>();
ipcRenderer.on(IPC.hubsChanged, (_event: IpcRendererEvent, list: readonly HubEntry[]) => {
  for (const listener of hubsListeners) listener(list);
});

const commandListeners = new Set<(id: string) => void>();
const openListeners = new Set<(target: OpenTarget) => void>();
let ready = false;

ipcRenderer.on(IPC.menuCommand, (_event: IpcRendererEvent, id: string) => {
  for (const listener of commandListeners) listener(id);
});
ipcRenderer.on(IPC.appOpen, (_event: IpcRendererEvent, target: OpenTarget) => {
  for (const listener of openListeners) listener(target);
});
const updateListeners = new Set<(state: UpdatesState) => void>();
ipcRenderer.on(IPC.updatesChanged, (_event: IpcRendererEvent, state: UpdatesState) => {
  for (const listener of updateListeners) listener(state);
});

/** Each hub's join listeners: a join's changes reach the page of the hub it joins only. */
const joinListeners = new Set<{ readonly hub: HubId; readonly listener: (state: JoinHere) => void }>();
ipcRenderer.on(IPC.machinesJoinHereChanged, (_event: IpcRendererEvent, hub: HubId, state: JoinHere) => {
  for (const l of joinListeners) if (l.hub === hub) l.listener(state);
});

// The last word from main, for a listener that comes after it (the page's first, as it loads).
let fullScreen = false;
const fullScreenListeners = new Set<(on: boolean) => void>();
ipcRenderer.on(IPC.windowFullScreen, (_event: IpcRendererEvent, on: boolean) => {
  fullScreen = on;
  for (const listener of fullScreenListeners) listener(on);
});

// main's one-time lines, kept for a listener that comes after (the page's, as it loads).
const notes: string[] = [];
const noteListeners = new Set<(text: string) => void>();
ipcRenderer.on(IPC.appNote, (_event: IpcRendererEvent, text: string) => {
  notes.push(text);
  for (const listener of noteListeners) listener(text);
});

/** Each file transfer's progress listeners, by the page's name for it. */
const progressListeners = new Map<string, Set<(done: number, total: number) => void>>();
ipcRenderer.on(IPC.fileProgress, (_event: IpcRendererEvent, transfer: string, done: number, total: number) => {
  for (const listener of progressListeners.get(transfer) ?? []) listener(done, total);
});

const macJoinListeners = new Set<(join: MacJoin) => void>();
ipcRenderer.on(IPC.macSetupJoinChanged, (_event: IpcRendererEvent, join: MacJoin) => {
  for (const listener of macJoinListeners) listener(join);
});

const macPersonalPermissionListeners = new Set<(prompt: MacPersonalPermissionPrompt) => void>();
// Taken only by a window that shows it: another one, or a page still loading, leaves it for the app window.
const takePermissionPrompt = async (): Promise<void> => {
  if (macPersonalPermissionListeners.size === 0) return;
  const prompt = (await ipcRenderer.invoke(IPC.macPersonalTakePrompt)) as MacPersonalPermissionPrompt | null;
  if (prompt !== null) for (const listener of macPersonalPermissionListeners) listener(prompt);
};
ipcRenderer.on(IPC.macPersonalPermissionNeeded, () => void takePermissionPrompt());
const personalComputerListeners = new Set<{ readonly hub: HubId; readonly listener: (snapshot: PersonalComputerSnapshot) => void }>();
ipcRenderer.on(IPC.personalComputerChanged, (_event: IpcRendererEvent, hub: HubId, snapshot: PersonalComputerSnapshot) => {
  for (const entry of personalComputerListeners) if (entry.hub === hub) entry.listener(snapshot);
});
const personalComputerActiveListeners = new Set<(active: PersonalComputerActive) => void>();
ipcRenderer.on(IPC.personalComputerActiveChanged, (_event: IpcRendererEvent, active: PersonalComputerActive) => {
  for (const listener of personalComputerActiveListeners) listener(active);
});

const arg = (name: string): string | null => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
const fixture = arg("fleetd-fixture");
/** The hubs main had as it made this window; empty when it couldn't say, and the page asks. */
const initialHubs = ((): readonly HubEntry[] => {
  try {
    const raw: unknown = JSON.parse(decodeURIComponent(arg("fleetd-hubs") ?? "[]"));
    const ok = (h: unknown): h is HubEntry =>
      typeof h === "object" && h !== null && typeof (h as HubEntry).id === "string" && typeof (h as HubEntry).label === "string";
    return Array.isArray(raw) && raw.every(ok) ? raw : [];
  } catch {
    return [];
  }
})();
const vibrancy = process.argv.includes("--fleetd-vibrancy");
const hours = arg("fleetd-hours");

const api: FleetdApi = {
  shell: "desktop",
  fixture,
  vibrancy,
  hours24: hours === null ? null : hours === "24",
  softwareCompositing: () => ipcRenderer.invoke(IPC.softwareCompositing) as Promise<boolean>,
  version: arg("fleetd-version") ?? "unknown",
  platform: process.platform === "darwin" || process.platform === "linux" || process.platform === "win32" ? process.platform : "other",
  copy: (text) => ipcRenderer.invoke(IPC.copy, text) as Promise<void>,
  artifactFrame: (html) => ipcRenderer.invoke(IPC.artifactFrame, html) as Promise<{ url: string; key: string }>,
  secret: {
    submit: (hub, request) => ipcRenderer.invoke(IPC.secretSubmit, hub, request) as Promise<SecretOutcome>,
    projectEnv: (hub, request) => ipcRenderer.invoke(IPC.projectEnvSubmit, hub, request) as Promise<CallOutcome>,
    mcpServer: (hub, request) => ipcRenderer.invoke(IPC.mcpServerSubmit, hub, request) as Promise<CallOutcome>,
    sandboxKey: (hub, request) => ipcRenderer.invoke(IPC.sandboxKeySubmit, hub, request) as Promise<CallOutcome>,
    browserProxy: (hub, request) => ipcRenderer.invoke(IPC.browserProxySubmit, hub, request) as Promise<CallOutcome>,
    mcpOauthClient: (hub, request) => ipcRenderer.invoke(IPC.mcpOauthClientSubmit, hub, request) as Promise<CallOutcome>,
    googleKey: (hub, request) => ipcRenderer.invoke(IPC.googleKeySubmit, hub, request) as Promise<CallOutcome>,
    hostAppKey: (hub, request) => ipcRenderer.invoke(IPC.hostAppKeySubmit, hub, request) as Promise<CallOutcome>,
    connection: (hub, request) => ipcRenderer.invoke(IPC.connectionSubmit, hub, request) as Promise<CallOutcome>,
    toolOptions: (hub, request) => ipcRenderer.invoke(IPC.toolOptionsSubmit, hub, request) as Promise<CallOutcome>,
    claudeAccount: (hub, request) => ipcRenderer.invoke(IPC.claudeAccountSubmit, hub, request) as Promise<CallOutcome>,
    onePassword: (hub, request) => ipcRenderer.invoke(IPC.onePasswordSubmit, hub, request) as Promise<CallOutcome>,
  },
  vault: {
    save: (hub, request) => ipcRenderer.invoke(IPC.vaultSave, hub, request) as Promise<CallOutcome>,
    reveal: (hub, request) => ipcRenderer.invoke(IPC.vaultReveal, hub, request) as Promise<VaultRevealOutcome>,
    copy: (hub, request) => ipcRenderer.invoke(IPC.vaultCopy, hub, request) as Promise<{ ok: true } | { ok: false; error: HubError }>,
    unlock: (hub, request) => ipcRenderer.invoke(IPC.vaultUnlock, hub, request) as Promise<CallOutcome>,
  },
  github: {
    createApp: (hub, request) => ipcRenderer.invoke(IPC.githubAppCreate, hub, request) as Promise<CallOutcome>,
    connect: (hub) => ipcRenderer.invoke(IPC.githubConnect, hub) as Promise<CallOutcome>,
    cancel: () => ipcRenderer.invoke(IPC.githubAppCancel) as Promise<void>,
  },
  signInReturn: (hub) => ipcRenderer.invoke(IPC.signInReturn, hub) as Promise<string | null>,
  signInOpen: (returnTo, url) => ipcRenderer.invoke(IPC.signInOpen, returnTo, url) as Promise<OpenOutcome>,
  openExternal: (url) => ipcRenderer.invoke(IPC.openExternal, url) as Promise<OpenOutcome>,
  files: {
    open: (hub, request) => ipcRenderer.invoke(IPC.fileOpen, hub, request) as Promise<OpenOutcome>,
    save: (hub, request) => ipcRenderer.invoke(IPC.fileSave, hub, request) as Promise<SaveOutcome>,
    download: (hub, request) => ipcRenderer.invoke(IPC.fileDownload, hub, request) as Promise<DownloadOutcome>,
    show: (path) => ipcRenderer.invoke(IPC.fileShow, path) as Promise<OpenOutcome>,
    copyImage: (hub, request) => ipcRenderer.invoke(IPC.fileCopyImage, hub, request) as Promise<OpenOutcome>,
    saveReport: (request) => ipcRenderer.invoke(IPC.reportSave, request) as Promise<SaveOutcome>,
    pageImage: {
      menu: () => ipcRenderer.invoke(IPC.pageImageMenu) as Promise<"save" | "copy" | null>,
      copyPng: (bytes) => ipcRenderer.invoke(IPC.pageImageCopy, bytes) as Promise<void>,
    },
    savePageFile: (request) => ipcRenderer.invoke(IPC.pageFileSave, request) as Promise<SaveOutcome>,
    progress: (transfer, listener) => {
      const set = progressListeners.get(transfer) ?? new Set();
      set.add(listener);
      progressListeners.set(transfer, set);
      return () => {
        set.delete(listener);
        if (set.size === 0 && progressListeners.get(transfer) === set) progressListeners.delete(transfer);
      };
    },
    cancel: (transfer) => ipcRenderer.invoke(IPC.fileCancel, transfer) as Promise<void>,
  },
  hubs: {
    initial: initialHubs,
    list: () => ipcRenderer.invoke(IPC.hubsList) as Promise<readonly HubEntry[]>,
    subscribe: (listener) => {
      hubsListeners.add(listener);
      return () => hubsListeners.delete(listener);
    },
    update: (hub, change) => ipcRenderer.invoke(IPC.hubsUpdate, hub, change) as Promise<ConnectOutcome>,
  },
  hub: {
    subscribe: (hub, listener) => {
      const set = listeners.get(hub) ?? new Set();
      listeners.set(hub, set);
      set.add(listener);
      // Every subscriber starts from a state and (when live) a fresh snapshot; earlier ones just see a resync.
      void ipcRenderer.invoke(IPC.hubSubscribe, hub);
      return () => {
        if (set.delete(listener) && set.size === 0) {
          listeners.delete(hub);
          void ipcRenderer.invoke(IPC.hubUnsubscribe, hub);
        }
      };
    },
    call: (hub, tool, input, options) =>
      ipcRenderer.invoke(IPC.hubCall, hub, {
        tool,
        input,
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options?.rid === undefined ? {} : { rid: options.rid }),
      }) as Promise<CallOutcome>,
    chat: (hub, project) => ipcRenderer.invoke(IPC.hubChat, hub, project) as Promise<void>,
    focus: (hub, workstreamId) => ipcRenderer.invoke(IPC.hubFocus, hub, workstreamId) as Promise<void>,
    watch: (hub, session, video) => ipcRenderer.invoke(IPC.hubWatch, hub, session, video) as Promise<void>,
    input: (hub, session, input) => ipcRenderer.invoke(IPC.hubInput, hub, session, input) as Promise<void>,
    rtc: (hub, session, peer, offer) => ipcRenderer.invoke(IPC.hubRtc, hub, session, peer, offer) as Promise<void>,
    rtcWatch: (hub, session, peer) => ipcRenderer.invoke(IPC.hubRtcWatch, hub, session, peer) as Promise<void>,
    thumbs: (hub, on) => ipcRenderer.invoke(IPC.hubThumbs, hub, on) as Promise<void>,
    resync: (hub) => ipcRenderer.invoke(IPC.hubResync, hub) as Promise<void>,
    retryNow: (hub) => ipcRenderer.invoke(IPC.hubRetryNow, hub) as Promise<void>,
    cache: {
      read: (hub) => ipcRenderer.invoke(IPC.hubCacheRead, hub) as Promise<string | null>,
      write: (hub, text) => ipcRenderer.invoke(IPC.hubCacheWrite, hub, text) as Promise<void>,
    },
    connect: (url, key, target) => ipcRenderer.invoke(IPC.hubConnect, { url, key, ...(target === undefined ? {} : { target }) }) as Promise<ConnectOutcome>,
    forget: (hub) => ipcRenderer.invoke(IPC.hubForget, hub) as Promise<void>,
  },
  pair: {
    start: () => ipcRenderer.invoke(IPC.pairStart) as Promise<PairStart>,
    probe: (hub) => ipcRenderer.invoke(IPC.pairProbe, hub) as Promise<Probe>,
    redeem: (request) => ipcRenderer.invoke(IPC.pairRedeem, request) as Promise<PairOutcome>,
    look: (request) => ipcRenderer.invoke(IPC.pairLook, request) as Promise<PairLook>,
    auto: () => ipcRenderer.invoke(IPC.pairAuto) as Promise<PairOutcome>,
    store: () => ipcRenderer.invoke(IPC.pairStore) as Promise<KeyStore>,
    setup: () => ipcRenderer.invoke(IPC.pairSetup) as Promise<SetupOutcome>,
  },
  cloud: {
    state: () => ipcRenderer.invoke(IPC.cloudState) as Promise<CloudState>,
    signIn: (opts) => (opts === undefined ? ipcRenderer.invoke(IPC.cloudSignIn) : ipcRenderer.invoke(IPC.cloudSignIn, opts)) as Promise<SignInOutcome>,
    finish: (join, make) => (make === true ? ipcRenderer.invoke(IPC.cloudFinish, join, true) : ipcRenderer.invoke(IPC.cloudFinish, join)) as Promise<FinishOutcome>,
    notMe: () => ipcRenderer.invoke(IPC.cloudNotMe) as Promise<void>,
    cancel: () => ipcRenderer.invoke(IPC.cloudCancel) as Promise<void>,
    reopen: () => ipcRenderer.invoke(IPC.cloudReopen) as Promise<void>,
    link: () => ipcRenderer.invoke(IPC.cloudLink) as Promise<string | null>,
    signOut: () => ipcRenderer.invoke(IPC.cloudSignOut) as Promise<SignOutOutcome>,
    connectComputer: (hub) => ipcRenderer.invoke(IPC.cloudConnectComputer, hub) as Promise<ConnectComputerOutcome>,
    moveTargets: () => ipcRenderer.invoke(IPC.cloudMoveTargets) as Promise<MoveTarget[]>,
    workspaces: () => ipcRenderer.invoke(IPC.cloudWorkspaces) as Promise<WorkspaceChoice[]>,
    move: (from, to) => ipcRenderer.invoke(IPC.cloudMove, from, to) as Promise<MoveOutcome>,
    invites: (hub) => ipcRenderer.invoke(IPC.cloudInvites, hub) as Promise<InvitesOutcome>,
    invite: (hub, request) => ipcRenderer.invoke(IPC.cloudInvite, hub, request) as Promise<InviteOutcome>,
    revokeInvite: (hub, inviteId) => ipcRenderer.invoke(IPC.cloudRevokeInvite, hub, inviteId) as Promise<RevokeInviteOutcome>,
    deleteTeam: (hub, name) => ipcRenderer.invoke(IPC.cloudDeleteTeam, hub, name) as Promise<DeleteTeamOutcome>,
    newWorkspace: (from, name) => ipcRenderer.invoke(IPC.cloudNewWorkspace, from, name) as Promise<NewWorkspaceOutcome>,
    accountPreview: () => ipcRenderer.invoke(IPC.cloudAccountPreview) as Promise<AccountPreviewOutcome>,
    deleteAccount: (email) => ipcRenderer.invoke(IPC.cloudDeleteAccount, email) as Promise<DeleteAccountOutcome>,
    installGithub: (hub) => ipcRenderer.invoke(IPC.cloudInstallGithub, hub) as Promise<InstallGithubOutcome>,
    installHost: (hub, host) => ipcRenderer.invoke(IPC.cloudInstallHost, hub, host) as Promise<InstallHostOutcome>,
    phoneLink: (hub) => ipcRenderer.invoke(IPC.cloudPhoneLink, hub) as Promise<PhoneLinkOutcome>,
    billing: (hub) => ipcRenderer.invoke(IPC.cloudBilling, hub) as Promise<BillingOutcome>,
    billingOpen: (hub, what) => ipcRenderer.invoke(IPC.cloudBillingOpen, hub, what) as Promise<BillingOpenOutcome>,
    billingCap: (hub, capCents) => ipcRenderer.invoke(IPC.cloudBillingCap, hub, capCents) as Promise<BillingCapOutcome>,
    billingLimit: (hub, of, limitCents) => ipcRenderer.invoke(IPC.cloudBillingLimit, hub, of, limitCents) as Promise<BillingLimitOutcome>,
    billingWarnings: (hub, on) => ipcRenderer.invoke(IPC.cloudBillingWarnings, hub, on) as Promise<BillingWarningsOutcome>,
    signin: (hub) => ipcRenderer.invoke(IPC.cloudSignin, hub) as Promise<SigninOutcome>,
    signinSet: (hub, change) => ipcRenderer.invoke(IPC.cloudSigninSet, hub, change) as Promise<SigninOutcome>,
    signinDomain: (hub) => ipcRenderer.invoke(IPC.cloudSigninDomain, hub) as Promise<SigninDomainOutcome>,
    signinCompany: (hub, page) => ipcRenderer.invoke(IPC.cloudSigninCompany, hub, page) as Promise<SigninDomainOutcome>,
    connector: (hub, request) => ipcRenderer.invoke(IPC.cloudConnector, hub, request) as Promise<ConnectorOutcome>,
    githubRepos: (hub) => ipcRenderer.invoke(IPC.cloudGithubRepos, hub) as Promise<GithubReposOutcome>,
    startLater: (hub) => ipcRenderer.invoke(IPC.cloudStartLater, hub) as Promise<void>,
    // GitHub's trip in one tab is the web app's: the desktop connects through 127.0.0.1 (github.connect), then installs.
    connectGithub: () => Promise.resolve<ConnectGithubOutcome>({ ok: false, failure: { code: "desktop", message: "Connect GitHub in Settings › Account › GitHub." } }),
  },
  system: {
    hostName: () => ipcRenderer.invoke(IPC.systemHostName) as Promise<string>,
  },
  macSetup: {
    open: () => ipcRenderer.invoke(IPC.macSetupOpen) as Promise<void>,
    redeem: (request) => ipcRenderer.invoke(IPC.macSetupRedeem, request) as Promise<MacRedeemOutcome>,
    join: () => ipcRenderer.invoke(IPC.macSetupJoin) as Promise<MacJoin>,
    onJoin: (listener) => {
      macJoinListeners.add(listener);
      return () => macJoinListeners.delete(listener);
    },
    health: (hub) => ipcRenderer.invoke(IPC.macSetupHealth, hub) as Promise<MacHealthRead>,
    openPane: (pane) => ipcRenderer.invoke(IPC.macSetupPane, pane) as Promise<MacRestartOutcome>,
    restart: () => ipcRenderer.invoke(IPC.macSetupRestart) as Promise<MacRestartOutcome>,
    status: () => ipcRenderer.invoke(IPC.macSetupStatus) as Promise<MacSetupStatus>,
    cancel: () => ipcRenderer.invoke(IPC.macSetupCancel) as Promise<void>,
    updateHub: (hub) => ipcRenderer.invoke(IPC.macSetupUpdateHub, hub) as Promise<MacHubUpdateOutcome>,
    leave: () => ipcRenderer.invoke(IPC.macSetupLeave) as Promise<MacLeaveOutcome>,
    exit: () => ipcRenderer.invoke(IPC.macSetupExit) as Promise<void>,
  },
  macPersonal: {
    permissions: () => ipcRenderer.invoke(IPC.macPersonalPermissions) as Promise<MacPersonalPermissionsStatus>,
    request: (kind) => ipcRenderer.invoke(IPC.macPersonalRequest, kind) as Promise<MacPersonalPermissionsStatus>,
    openPane: (kind) => ipcRenderer.invoke(IPC.macPersonalOpenPane, kind) as Promise<void>,
    onPermissionNeeded: (listener) => {
      macPersonalPermissionListeners.add(listener);
      void takePermissionPrompt();
      return () => macPersonalPermissionListeners.delete(listener);
    },
  },
  menuBar: {
    read: () => ipcRenderer.invoke(IPC.menuBarRead) as Promise<MacMenuBarRead | null>,
    fit: (height) => ipcRenderer.invoke(IPC.menuBarFit, height) as Promise<void>,
    hide: () => ipcRenderer.invoke(IPC.menuBarHide) as Promise<void>,
    menu: () => ipcRenderer.invoke(IPC.menuBarMenu) as Promise<void>,
  },
  personalComputer: {
    state: (hub) => ipcRenderer.invoke(IPC.personalComputerState, hub) as Promise<PersonalComputerSnapshot>,
    enable: (hub) => ipcRenderer.invoke(IPC.personalComputerEnable, hub) as Promise<PersonalComputerActionResult>,
    disable: (hub) => ipcRenderer.invoke(IPC.personalComputerDisable, hub) as Promise<PersonalComputerActionResult>,
    stop: (hub, runId) => ipcRenderer.invoke(IPC.personalComputerStop, hub, runId) as Promise<PersonalComputerActionResult>,
    active: () => ipcRenderer.invoke(IPC.personalComputerActive) as Promise<PersonalComputerActive>,
    subscribe: (hub, listener) => {
      const entry = { hub, listener };
      personalComputerListeners.add(entry);
      return () => personalComputerListeners.delete(entry);
    },
    subscribeActive: (listener) => {
      personalComputerActiveListeners.add(listener);
      return () => personalComputerActiveListeners.delete(listener);
    },
  },
  machines: {
    joinHere: (hub, machineId) => ipcRenderer.invoke(IPC.machinesJoinHere, hub, machineId) as Promise<JoinHere>,
    joinHereState: (hub) => ipcRenderer.invoke(IPC.machinesJoinHereState, hub) as Promise<JoinHere | null>,
    thisComputer: () => ipcRenderer.invoke(IPC.machinesThisComputer) as Promise<ThisComputer>,
    onJoinHere: (hub, listener) => {
      const entry = { hub, listener };
      joinListeners.add(entry);
      return () => joinListeners.delete(entry);
    },
  },
  projects: {
    pickFolder: () => ipcRenderer.invoke(IPC.projectsPickFolder) as Promise<string | null>,
    // The page passes the dropped File, never a path: only a File from a real drop (or file picker) has one, so the
    // page can't point main at a path of its choosing.
    readDrop: (file) => {
      const path = webUtils.getPathForFile(file);
      return path === "" ? Promise.resolve<DropInfo>({ kind: "other" }) : (ipcRenderer.invoke(IPC.projectsReadDrop, path) as Promise<DropInfo>);
    },
  },
  updates: {
    state: () => ipcRenderer.invoke(IPC.updatesState) as Promise<UpdatesState>,
    subscribe: (listener) => {
      updateListeners.add(listener);
      return () => updateListeners.delete(listener);
    },
    check: () => ipcRenderer.invoke(IPC.updatesCheck) as Promise<void>,
    install: () => ipcRenderer.invoke(IPC.updatesInstall) as Promise<void>,
  },
  app: {
    onMenuCommand: (listener) => {
      commandListeners.add(listener);
      return () => commandListeners.delete(listener);
    },
    onOpen: (listener) => {
      openListeners.add(listener);
      // Main holds a launch link until the page listens; a reload asks again and gets nothing new.
      if (!ready) {
        ready = true;
        void ipcRenderer.invoke(IPC.appReady);
      }
      return () => openListeners.delete(listener);
    },
    onFullScreen: (listener) => {
      fullScreenListeners.add(listener);
      listener(fullScreen);
      return () => fullScreenListeners.delete(listener);
    },
    onNote: (listener) => {
      noteListeners.add(listener);
      for (const text of notes) listener(text);
      return () => noteListeners.delete(listener);
    },
    notify: (request) => ipcRenderer.invoke(IPC.appNotify, request) as Promise<boolean>,
    setBadge: (count) => ipcRenderer.invoke(IPC.appBadge, count) as Promise<void>,
    sessionWindow: (request) => ipcRenderer.invoke(IPC.appSessionWindow, request) as Promise<void>,
    setTheme: (mode) => ipcRenderer.invoke(IPC.appTheme, mode) as Promise<void>,
    linkHandler: (claim) => ipcRenderer.invoke(IPC.appLinkHandler, claim) as Promise<LinkHandlerStatus>,
    metrics: (hub, action) => { void ipcRenderer.invoke(IPC.appMetrics, hub, action).catch(() => undefined); },
    replay: (hub, action) => (ipcRenderer.invoke(IPC.appReplay, hub, action) as Promise<boolean>).catch(() => false),
    presence: (on) => ipcRenderer.invoke(IPC.appPresence, on) as Promise<boolean>,
    setMenuState: (enabled) => ipcRenderer.invoke(IPC.appMenuState, enabled) as Promise<void>,
    logError: (report) => (ipcRenderer.invoke(IPC.appLog, report) as Promise<void>).catch(() => undefined),
    reportProblem: (details) => (ipcRenderer.invoke(IPC.appReportProblem, details ?? null) as Promise<void>).catch(() => undefined),
  },
};

contextBridge.exposeInMainWorld("fleetd", api);

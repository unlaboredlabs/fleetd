import type { MetricsAction, ReplayAction } from "../shared/metricsGrant";
import type { LinkHandlerClaim, LinkHandlerStatus, NotifyRequest, OpenTarget } from "../shared/app";
import type { MenuCommand } from "../shared/menu";
import type { BrowserInput, HostAppHost, ProjectRef } from "../shared/contracts";
import type { CallOutcome, ConnectOutcome, DownloadOutcome, DropInfo, HubError, HubFrame, OpenOutcome, SaveOutcome, SecretOutcome } from "../shared/hub";
import type { HubColor, HubEntry, HubId, PairTarget } from "../shared/hubs";
import type { LimitOf } from "../shared/billing";
import type { SigninChange, SigninCompanyPage } from "../shared/signin";
import type { BillingCapOutcome, BillingLimitOutcome, BillingOpen, BillingOpenOutcome, BillingOutcome, BillingWarningsOutcome, SigninDomainOutcome, SigninOutcome, CloudState, ConnectComputerOutcome, DeleteTeamOutcome, NewWorkspaceOutcome, ConnectGithubOutcome, FinishOutcome, GithubReposOutcome, InstallGithubOutcome, InstallHostOutcome, InviteOutcome, PhoneLinkOutcome, InviteRequest, InvitesOutcome, MoveOutcome, MoveTarget, WorkspaceChoice, RevokeInviteOutcome, SignInOutcome, SignOutOutcome, AccountPreviewOutcome, DeleteAccountOutcome, ConnectorOutcome } from "../shared/cloud";
import type { ConnectorRequest } from "../shared/connector";
import type { UnsentIo } from "../shared/cache";
import type { BrowserProxyRequest, ChatScope, ClaudeAccountRequest, ConnectionRequest, ErrorReport, FileRequest, GithubAppRequest, GoogleKeyRequest, HostAppKeyRequest, McpOauthClientRequest, McpServerRequest, OnePasswordRequest, OrderFocus, PageFileRequest, ProjectEnvRequest, ReportRequest, SandboxKeyRequest, SecretRequest, SessionWindowRequest, ToolOptionsRequest, VaultCopyRequest, VaultRevealOutcome, VaultRevealRequest, VaultSaveRequest, VaultUnlockRequest } from "../shared/ipc";
import type { JoinHere, ThisComputer } from "../shared/joinHere";
import type { MacHealthRead, MacHubUpdateOutcome, MacJoin, MacLeaveOutcome, MacPane, MacRedeemOutcome, MacRedeemRequest, MacRestartOutcome, MacSetupStatus } from "../shared/macSetup";
import type { MacPersonalPermissionKind, MacPersonalPermissionPrompt, MacPersonalPermissionsStatus } from "../shared/macPersonalScreen";
import type { MacMenuBarRead } from "../shared/macMenuBar";
import type { KeyStore, PairLook, PairOutcome, PairRequest, PairStart, Probe, SetupOutcome } from "../shared/pairing";
import type { PersonalComputerActionResult, PersonalComputerActive, PersonalComputerSnapshot } from "../shared/personalComputer";
import type { UpdatesState } from "../shared/updates";

/** An artifact's version, as artifact_get names it. */
export interface ArtifactSource {
  readonly projectRef: ProjectRef;
  readonly name: string;
  readonly version: number;
}

/** `window.fleetd`: everything the renderer can ask of main. There is no other bridge. */
export interface FleetdApi {
  /**
   * Which shell the page runs in: the desktop app (this preload), or a browser (fleetd cloud's web app, src/web/shell.ts),
   * where the desktop-only parts answer that they need the app and the screens hide them (renderer/src/web.ts).
   */
  readonly shell: "desktop" | "web";
  readonly platform: "darwin" | "linux" | "win32" | "other";
  /** The fixture standing in for the hub (FLEETD_FIXTURE), or null. The shell shows a banner while it's set. */
  readonly fixture: string | null;
  /** The window draws a translucent sidebar (macOS vibrancy): the page leaves the sidebar's background clear. */
  readonly vibrancy: boolean;
  /** The system's own clock setting, 24-hour or 12-hour; null where the page's locale tells (the web app). */
  readonly hours24: boolean | null;
  /**
   * Whether Chromium composites without a GPU, so every backdrop blur is drawn on the CPU each frame and the page's
   * glass goes solid. It answers once Chromium knows, which can be after the page has loaded (main/compositing.ts).
   */
  softwareCompositing(): Promise<boolean>;
  /** The app's version, for an error card's Copy details. */
  readonly version: string;
  /** Writes text to the clipboard (the page has no clipboard permission of its own). */
  copy(text: string): Promise<void>;
  /**
   * Hands main an HTML artifact; the address of the sandboxed page to frame (no network, no reach into the app). `hub`:
   * the team it is from, whose own address serves the page on the web; the desktop needs none. `source`: which artifact
   * it is, so the web's team frames it by reference rather than taking the page uploaded back.
   */
  artifactFrame(html: string, hub?: HubId, source?: ArtifactSource): Promise<{ url: string; key: string }>;
  readonly secret: {
    /** Main seals `value` to `boxPubKey` and submits it to `hub`; the value is never sent back or shown again. */
    submit(hub: HubId, request: SecretRequest): Promise<SecretOutcome>;
    /**
     * A project's environment changes: main seals each secret's value to `boxPubKey` and calls project_env_set. The
     * output lists the project's variables, a secret's by fingerprint only.
     */
    projectEnv(hub: HubId, request: ProjectEnvRequest): Promise<CallOutcome>;
    /**
     * An MCP server to save: main seals each secret value to every machine in `boxes` and calls mcp_server_set. The
     * output has the server as the hub keeps it, a secret's by the machines holding it only.
     */
    mcpServer(hub: HubId, request: McpServerRequest): Promise<CallOutcome>;
    /**
     * The team's own key at a hosted sandbox provider: main seals it to `boxPubKey`, the hub's own key, and calls
     * sandbox_connect. The output has its first test; nothing returns the key.
     */
    sandboxKey(hub: HubId, request: SandboxKeyRequest): Promise<CallOutcome>;
    /**
     * "Your own proxy" for the workspace's browsers: main checks the URL, seals it to `boxPubKey`, the hub's own key, and
     * calls browser_egress_set. Nothing returns the URL.
     */
    browserProxy(hub: HubId, request: BrowserProxyRequest): Promise<CallOutcome>;
    /**
     * The person's own OAuth client for an MCP server's sign-in: main seals its secret to `boxPubKey`, the hub's own
     * key, and calls mcp_oauth_start with it. The output has the sign-in page to open; nothing returns the secret.
     */
    mcpOauthClient(hub: HubId, request: McpOauthClientRequest): Promise<CallOutcome>;
    /**
     * A self-hosted workspace's own Composio key: main seals it to the hub's own key and calls google_key_set, which
     * tries it first. Nothing returns the key.
     */
    googleKey(hub: HubId, request: GoogleKeyRequest): Promise<CallOutcome>;
    /**
     * The private key of the workspace's own app on GitCafe or Origin, with the app's ids: main seals it to the hub's
     * own key and calls host_app_key_set. The output has the app; nothing returns the key.
     */
    hostAppKey(hub: HubId, request: HostAppKeyRequest): Promise<CallOutcome>;
    /** Main seals an endpoint's key to each machine in `boxes`, then adds the endpoint or changes it. The hub tests it first and saves nothing that fails. */
    connection(hub: HubId, request: ConnectionRequest): Promise<CallOutcome>;
    /** Main seals each typed variable's value to each machine in `boxes`, then saves a coding tool's flags and variables. The hub starts the tool with them first and saves nothing that fails; nothing returns a value. */
    toolOptions(hub: HubId, request: ToolOptionsRequest): Promise<CallOutcome>;
    /**
     * A Claude account's key or token: main seals it to every machine in `boxes` and calls claude_hub_api_set or
     * claude_subscription_set. The output has where it is sealed, by fingerprint only; nothing returns the value.
     */
    claudeAccount(hub: HubId, request: ClaudeAccountRequest): Promise<CallOutcome>;
    /**
     * The person's 1Password service account token: main seals it to every machine in `boxes` and calls
     * onepassword_set. The output has where it is sealed, by fingerprint only; nothing returns the value.
     */
    onePassword(hub: HubId, request: OnePasswordRequest): Promise<CallOutcome>;
  };
  /** The vault's values (main/vault.ts): sealed on the way in, shown only after the computer's own check (main/vault.ts proveHere). */
  readonly vault: {
    /** Main seals the typed fields to the hub's own key and calls vault_save. The output is the item's metadata. */
    save(hub: HubId, request: VaultSaveRequest): Promise<CallOutcome>;
    /** After that check, the fields asked for, opened in main. Show them briefly; never keep them. */
    reveal(hub: HubId, request: VaultRevealRequest): Promise<VaultRevealOutcome>;
    /** After that check, main copies the field and empties the clipboard a minute later; the page never sees it. */
    copy(hub: HubId, request: VaultCopyRequest): Promise<{ ok: true } | { ok: false; error: HubError }>;
    /** A passphrase-mode vault after a restart: main seals the passphrase to the hub's own key and calls vault_unlock. */
    unlock(hub: HubId, request: VaultUnlockRequest): Promise<CallOutcome>;
  };
  readonly github: {
    /**
     * Creates the hub's own GitHub App: main posts its manifest to GitHub from a page on 127.0.0.1, catches GitHub's
     * code there and calls github_app_create, answering as it does. Error code `cancelled` after `cancel()`.
     */
    createApp(hub: HubId, request: GithubAppRequest): Promise<CallOutcome>;
    /**
     * Connects the person's own GitHub through the hub's App: main opens GitHub's sign-in in the browser, catches the
     * answer on 127.0.0.1 and calls github_connect, answering as it does. Error code `cancelled` after `cancel()`.
     */
    connect(hub: HubId): Promise<CallOutcome>;
    /** Stops waiting for GitHub. */
    cancel(): Promise<void>;
  };
  /**
   * An address of this app's on 127.0.0.1 for one sign-in to a connected service to end on, to pass to mcp_oauth_start
   * or google_connect as `returnTo`: a self-hosted workspace sends the browser on to it, and main finishes the sign-in
   * there with this device's key. Null where nothing listens (the web app, whose cloud knows the browser itself).
   */
  signInReturn(hub: HubId): Promise<string | null>;
  /**
   * Opens a sign-in's page `url` in the browser. With `returnTo` (signInReturn's), it opens through this app's own
   * address, good once, so that only the browser opened here finishes the sign-in; with null, `url` itself.
   */
  signInOpen(returnTo: string | null, url: string): Promise<OpenOutcome>;
  /**
   * Opens an https link to github.com (or a subdomain) or fleetd.sh in the user's browser. Anything else comes back
   * as `{ ok: false, message }` saying why; it never rejects.
   */
  openExternal(url: string): Promise<OpenOutcome>;
  /**
   * A chat's file on this computer: main reads it from the hub, keeps it under a name of its type, and opens it in the
   * app for that type, or saves it where the person picks (a cancelled save is ok too, with no path). `download` saves it straight to
   * the Downloads folder under its name, a number added when that is taken, and `show` shows a file so saved in its
   * folder. `copyImage` puts a picture on the clipboard. Never rejects. A request named with `transfer` reports its
   * progress to `progress`'s listeners under that name (the bytes come of the total, or a share of 1 when the workspace
   * sends the file in pieces), and `cancel` stops it: it then answers `{ ok: false, cancelled: true }`.
   */
  readonly files: {
    open(hub: HubId, request: FileRequest): Promise<OpenOutcome>;
    save(hub: HubId, request: FileRequest): Promise<SaveOutcome>;
    download(hub: HubId, request: FileRequest): Promise<DownloadOutcome>;
    show(path: string): Promise<OpenOutcome>;
    copyImage(hub: HubId, request: FileRequest): Promise<OpenOutcome>;
    /**
     * Saves a report as a file anyone can open: a `document` as a PDF here and as a page for any browser on the web, a
     * `page` as itself. Never rejects.
     */
    saveReport(request: ReportRequest): Promise<SaveOutcome>;
    /** Saves a file a bot's page made, under the page's name for it. */
    savePageFile(request: PageFileRequest): Promise<SaveOutcome>;
    /** Listens to a transfer's progress; returns the way to stop. */
    progress(transfer: string, listener: (done: number, total: number) => void): () => void;
    cancel(transfer: string): Promise<void>;
  };
  /** The hubs this app is paired with, in sidebar order; never empty. */
  readonly hubs: {
    /** The hubs as main had them when it made this window, so the page renders without waiting; `list()` is current. */
    readonly initial: readonly HubEntry[];
    list(): Promise<readonly HubEntry[]>;
    /** Every change after the first `list()`: a hub added, renamed or removed, or first paired. Returns the unsubscribe. */
    subscribe(listener: (list: readonly HubEntry[]) => void): () => void;
    /** A new label (free text, trimmed) and colour; null takes the colour away. */
    update(hub: HubId, change: { label: string; color: HubColor | null }): Promise<ConnectOutcome>;
  };
  /** One hub's connection: every call names the hub first. */
  readonly hub: {
    /**
     * Frames start with the current state; when connected, a fresh snapshot follows, then events and live frames.
     * Returns the unsubscribe.
     */
    subscribe(hub: HubId, listener: (frame: HubFrame) => void): () => void;
    /** Any MCP tool, with the hub's saved key. Never rejects: failures come back as `{ ok: false, error }`. */
    call(hub: HubId, tool: string, input: unknown, options?: { timeoutMs?: number; rid?: string }): Promise<CallOutcome>;
    /** The chat whose streamed text arrives as `chat_delta` frames, or null to stop. Kept across reconnects. */
    chat(hub: HubId, project: ChatScope | null): Promise<void>;
    /** The order whose lanes stream their text in live frames, or null for none. Kept across reconnects. */
    focus(hub: HubId, workstreamId: OrderFocus | null): Promise<void>;
    /** The browser session whose frames this window shows, or null for none. Kept across reconnects. */
    /** `video` false: this window's H.264 decoder failed, so the watch asks for JPEG from now on. */
    watch(hub: HubId, session: string | null, video?: boolean): Promise<void>;
    /** A person's input to a session they took over, in its last frame's pixels; dropped while offline. */
    input(hub: HubId, session: string, input: BrowserInput): Promise<void>;
    /**
     * A peer of this window's for the watched session's frames and input (renderer/screens/sessions/rtc.ts): its SDP
     * offer, or null to close it. The node's answer, or why there is none, comes as a `browser_rtc` frame.
     */
    rtc(hub: HubId, session: string, peer: string, offer: string | null): Promise<void>;
    /** The peer the watched session's frames come on now, or null: through the hub again. */
    rtcWatch(hub: HubId, session: string, peer: string | null): Promise<void>;
    /** Whether this window shows the Screens page: each live screen's picture comes a few times a minute while one does. */
    thumbs(hub: HubId, on: boolean): Promise<void>;
    resync(hub: HubId): Promise<void>;
    /** Dials the hub now instead of at the next retry (Retry now while offline). */
    retryNow(hub: HubId): Promise<void>;
    /**
     * The last data the app saw from a hub, as the renderer wrote it (src/renderer/src/data/cache.ts). Main keeps one
     * per hub in userData, for the address it is paired with only; Forget deletes it.
     */
    readonly cache: {
      read(hub: HubId): Promise<string | null>;
      write(hub: HubId, text: string): Promise<void>;
      /** The web app's place for the messages waiting to go (web/unsent.ts); the desktop app keeps them in the cache. */
      unsent?(hub: HubId): UnsentIo | undefined;
    };
    /** Saves a key into the hub `target` names (absent: the first) and connects. */
    connect(url: string, key: string, target?: PairTarget): Promise<ConnectOutcome>;
    /** Forgets the hub's key and cache and takes it off the list; the last one stays, not paired. */
    forget(hub: HubId): Promise<void>;
  };
  readonly pair: {
    /** Whether `fleetd init` left a code on this computer (not the code), and whether a hub answers. Never rejects. */
    start(): Promise<PairStart>;
    /** The hub's version and protocol from its /healthz. Never rejects. */
    probe(hub: string): Promise<Probe>;
    /** Trades a code for a key, then saves it and connects. Never rejects: failures carry the hub's fix. */
    redeem(request: PairRequest): Promise<PairOutcome>;
    /** What an opened link leads to: an invite, or only a code. It joins nothing. Never rejects. */
    look(request: PairRequest): Promise<PairLook>;
    /** Pairs from app-pair.json in main, only while no key is saved; the code never comes here. */
    auto(): Promise<PairOutcome>;
    /** Where the hub key is kept: encrypted by the OS, or a private file (and why, and how to change that). */
    store(): Promise<KeyStore>;
    /** Opens `fleetd init` in the system terminal, or says why not and what to run. Never rejects; takes nothing. */
    setup(): Promise<SetupOutcome>;
  };
  /** fleetd cloud's Sign in (src/main/cloud). A build without the cloud's values answers `available: false`. */
  readonly cloud: {
    state(): Promise<CloudState>;
    /**
     * The browser's part of a sign-in and the service's answer, held until finish or notMe; resolves when it ends.
     * `move`: Move to the cloud's sign-in, whose answer says which of the person's teams are empty (moveTargets). Never rejects.
     */
    signIn(opts?: { move: true }): Promise<SignInOutcome>;
    /** It's them: connects the account's teams and the invitations joined, by their places in the arrival, and with `make` a team of their own the arrival offered. Never rejects. */
    finish(join: number[], make?: boolean): Promise<FinishOutcome>;
    /** Not them: drops the answer held and ends its session; nothing was connected. */
    notMe(): Promise<void>;
    cancel(): Promise<void>;
    /** Opens the sign-in page under way again. */
    reopen(): Promise<void>;
    /** The sign-in page under way, or null. */
    link(): Promise<string | null>;
    /** Drops this device's key on each of the account's hubs, then ends the session. Never rejects. */
    signOut(): Promise<SignOutOutcome>;
    /** Connect this computer to `hub`: its join line in a terminal. Never rejects. */
    connectComputer(hub: HubId): Promise<ConnectComputerOutcome>;
    /** Every cloud workspace this app holds a key for, each with whether it takes a move now: no new sign-in. Never rejects. */
    moveTargets(): Promise<MoveTarget[]>;
    /** The account's workspaces in this app for the picker after sign-in, each read with this app's key there, in the pickers' order. Never rejects. */
    workspaces(): Promise<WorkspaceChoice[]>;
    /** Moves hub `from` into the team `to`: main hands `from` the team's address and this device's key there. Never rejects. */
    move(from: HubId, to: HubId): Promise<MoveOutcome>;
    /** A cloud team's open invites by email; refused for a hub that didn't come with the account. Never rejects. */
    invites(hub: HubId): Promise<InvitesOutcome>;
    /** Invites an email to a cloud team. Never rejects. */
    invite(hub: HubId, request: InviteRequest): Promise<InviteOutcome>;
    /** Takes an invite by email back. Never rejects. */
    revokeInvite(hub: HubId, inviteId: string): Promise<RevokeInviteOutcome>;
    /** The owner deletes a cloud team for good, `name` its name typed again; on success the app forgets it (the web app goes back to its start). Never rejects. */
    deleteTeam(hub: HubId, name: string): Promise<DeleteTeamOutcome>;
    /**
     * A new empty workspace of the person's own, asked on `from` (one of their cloud workspaces; the key only says who
     * asks), named `name` or, empty, as a first one is; connected here and answered as its hub. The web app's page opens on
     * it instead (it starts again with the new workspace among its own). Never rejects.
     */
    newWorkspace(from: HubId, name: string): Promise<NewWorkspaceOutcome>;
    /** What deleting the cloud account would take: the workspaces that go (and any plan that stops), those left, those that hold it back. Never rejects. */
    accountPreview(): Promise<AccountPreviewOutcome>;
    /** The person deletes their cloud account for good, `email` theirs typed again; on success the app forgets every workspace of it (the web app goes back to its start). Never rejects. */
    deleteAccount(email: string): Promise<DeleteAccountOutcome>;
    /** Opens GitHub's install page for fleetd's App on a cloud team, as the team answers it. Never rejects. */
    installGithub(hub: HubId): Promise<InstallGithubOutcome>;
    installHost(hub: HubId, host: HostAppHost): Promise<InstallHostOutcome>;
    /** Open on your phone's QR code link: a one-time grant the cloud team mints for this person, good for two minutes. Never rejects. */
    phoneLink(hub: HubId): Promise<PhoneLinkOutcome>;
    /** A cloud team's plan, credits and use; refused for a hub that didn't come with the account. Never rejects. */
    billing(hub: HubId): Promise<BillingOutcome>;
    /** Opens Stripe's checkout (a plan, credits) or portal for a cloud team in the browser, as the team answers it. Never rejects. */
    billingOpen(hub: HubId, what: BillingOpen): Promise<BillingOpenOutcome>;
    /** Sets a cloud team's monthly spend cap in cents, null for none. Never rejects. */
    billingCap(hub: HubId, capCents: number | null): Promise<BillingCapOutcome>;
    /** Sets a person's or a bot's monthly spend limit on a cloud team in cents, null for none. Never rejects. */
    billingLimit(hub: HubId, of: LimitOf, limitCents: number | null): Promise<BillingLimitOutcome>;
    /** Turns a cloud team's spend warnings on or off. Never rejects. */
    billingWarnings(hub: HubId, on: boolean): Promise<BillingWarningsOutcome>;
    /** A cloud team's sign-in: its required method, email domains and domain join, for its owners and admins. Never rejects. */
    signin(hub: HubId): Promise<SigninOutcome>;
    /** Changes a cloud team's required sign-in method or its email-domain join. Never rejects. */
    signinSet(hub: HubId, change: SigninChange): Promise<SigninOutcome>;
    /** Opens the page that adds and verifies a cloud team's email domain in the browser. Never rejects. */
    signinDomain(hub: HubId): Promise<SigninDomainOutcome>;
    /** Opens the page that connects a cloud team's own company sign-in, or tests it, in the browser. Never rejects. */
    signinCompany(hub: HubId, page: SigninCompanyPage): Promise<SigninDomainOutcome>;
    /** The Agent connector on a cloud team: its address and connections, and making, changing and disconnecting them. Never rejects. */
    connector(hub: HubId, request: ConnectorRequest): Promise<ConnectorOutcome>;
    /** Skip for now on a cloud team's Get started, kept with the person on every device. Never rejects. */
    startLater?(hub: HubId): Promise<void>;
    /** The repositories fleetd's GitHub App reaches for a cloud team, for Get started's picker. Never rejects. */
    githubRepos(hub: HubId): Promise<GithubReposOutcome>;
    /**
     * The web app's GitHub in one trip (sign in, then install the App for an owner or admin): this tab goes to GitHub
     * and comes back to `back` (a path and route of this page). `install` asks for the install page even when the team
     * has one. The desktop connects through Settings instead. Never rejects.
     */
    connectGithub(hub: HubId, request: { readonly back: string; readonly install?: boolean }): Promise<ConnectGithubOutcome>;
  };
  readonly system: {
    /** This computer's host name (without .local). */
    hostName(): Promise<string>;
  };
  /** Add machine's "This computer" (src/main/joinHere.ts). */
  readonly machines: {
    /** Makes this computer a machine of `hub` as `machineId`; resolves with how it ended. Never rejects. */
    joinHere(hub: HubId, machineId: string): Promise<JoinHere>;
    /** Whether this computer's fleetd dir holds a hub or an enrolled node (under any id), or neither. Never rejects. */
    thisComputer(): Promise<ThisComputer>;
    /** `hub`'s join, running or last ended since the app started, if any. */
    joinHereState(hub: HubId): Promise<JoinHere | null>;
    /** Every change of `hub`'s join. Returns the unsubscribe. */
    onJoinHere(hub: HubId, listener: (state: JoinHere) => void): () => void;
  };
  /** Set up this Mac for agents (src/main/macSetup.ts): macOS only. */
  readonly macSetup: {
    /** Opens its window, or brings it forward. */
    open(): Promise<void>;
    /** Finds the hub (or uses `hub`) and trades the code. Never rejects. */
    redeem(request: MacRedeemRequest): Promise<MacRedeemOutcome>;
    /** Installs the hub's fleetd and joins with the traded code; resolves with how it ended. Never rejects. */
    join(): Promise<MacJoin>;
    /** Every change of the join. Returns the unsubscribe. */
    onJoin(listener: (join: MacJoin) => void): () => void;
    /** The node's checks as it last wrote them; with `hub`, whether it answers. */
    health(hub: string | null): Promise<MacHealthRead>;
    /** A grant: the node asks macOS for it, then its pane opens; failed when the node didn't take the ask. */
    openPane(pane: MacPane): Promise<MacRestartOutcome>;
    restart(): Promise<MacRestartOutcome>;
    /** Where this Mac's setup stands, as the window opens. */
    status(): Promise<MacSetupStatus>;
    /** Declines replacing a node after the hub took the code: it is spent, and nothing joins. */
    cancel(): Promise<void>;
    /** Starts the hub's own Update with this app's key for it, when that is an admin's. Never rejects. */
    updateHub(hub: string): Promise<MacHubUpdateOutcome>;
    /** Stop being the agents' Mac: the node leaves its hub (or, unreached, only this Mac) and its files go. Never rejects. */
    leave(): Promise<MacLeaveOutcome>;
    /** Closes this window for the app's own: Welcome, on a Mac that is no agents' Mac. */
    exit(): Promise<void>;
  };
  /** macOS Accessibility & Screen Recording permissions for "Let bots use this computer" screen/app control. */
  readonly macPersonal: {
    /** Reads live TCC permissions without prompting macOS. */
    permissions(): Promise<MacPersonalPermissionsStatus>;
    /** Prompts macOS for `kind` and opens its Privacy & Security pane if still off. */
    request(kind: MacPersonalPermissionKind): Promise<MacPersonalPermissionsStatus>;
    /** Opens System Settings › Privacy & Security at `kind`. */
    openPane(kind: MacPersonalPermissionKind): Promise<void>;
    /** Fires when a bot asks to see the screen or use an app without macOS's permission, or did before this window opened. */
    onPermissionNeeded(listener: (prompt: MacPersonalPermissionPrompt) => void): () => void;
  };
  /** The agents' Mac's menu bar popover (src/main/menuBar.ts). */
  readonly menuBar: {
    /** What the popover shows of this Mac; null until it is joined as the agents' Mac. */
    read(): Promise<MacMenuBarRead | null>;
    /** The page's height as laid out: the popover takes it. */
    fit(height: number): Promise<void>;
    hide(): Promise<void>;
    /** The icon's menu: Open fleetd, Open at Login, Quit. */
    menu(): Promise<void>;
  };
  /** "Let bots use this computer" (src/main/personalComputer.ts): desktop-only (macOS and Linux). */
  readonly personalComputer: {
    state(hub: HubId): Promise<PersonalComputerSnapshot>;
    enable(hub: HubId): Promise<PersonalComputerActionResult>;
    disable(hub: HubId): Promise<PersonalComputerActionResult>;
    stop(hub: HubId, runId: string): Promise<PersonalComputerActionResult>;
    active(): Promise<PersonalComputerActive>;
    subscribe(hub: HubId, listener: (snapshot: PersonalComputerSnapshot) => void): () => void;
    subscribeActive(listener: (active: PersonalComputerActive) => void): () => void;
  };
  readonly projects: {
    /** A native folder picker; null when cancelled. */
    pickFolder(): Promise<string | null>;
    /** What a dropped folder or link file holds for Add project; `other` for anything else (or a File with no path). */
    readDrop(file: File): Promise<DropInfo>;
  };
  /** The app's own update. */
  readonly updates: {
    state(): Promise<UpdatesState>;
    /** Every change after the first `state()`. Returns the unsubscribe. */
    subscribe(listener: (state: UpdatesState) => void): () => void;
    /** Checks now; "Checking…", then the answer, arrive through `subscribe`. */
    check(): Promise<void>;
    /** Restarts into the downloaded update, or once it's downloaded; the deb opens its download. */
    install(): Promise<void>;
  };
  readonly app: {
    /** Command ids clicked in the app menu (an accelerator runs in the renderer's keymap instead). Returns the unsubscribe. */
    onMenuCommand(listener: (id: string) => void): () => void;
    /**
     * Clicked notifications and fleetd:// links. Targets that arrived before the first listener (a link that
     * launched the app) are delivered to it. Returns the unsubscribe.
     */
    onOpen(listener: (target: OpenTarget) => void): () => void;
    /** Whether the window is full screen (macOS then hides the traffic lights): now, then on each change. Returns the unsubscribe. */
    onFullScreen(listener: (on: boolean) => void): () => void;
    /** One-time lines from main (an older fleetd moved to the Trash): those said already, then each new one. Returns the unsubscribe. */
    onNote(listener: (text: string) => void): () => void;
    /** False when this system shows no notifications. */
    notify(request: NotifyRequest): Promise<boolean>;
    /** The Dock (or launcher) badge count; 0 clears it. */
    setBadge(count: number): Promise<void>;
    /** Opens one session in a window of its own (the pop-out, for taking over), or brings that window forward. */
    sessionWindow(request: SessionWindowRequest): Promise<void>;
    /** Mirrors the app's light/dark choice to the window, so its translucent sidebar matches. */
    setTheme(mode: "system" | "light" | "dark"): Promise<void>;
    /**
     * Whether this app opens fleetd:// links. With a claim ("pair-failed" from onboarding),
     * main makes it the handler first when it should; a dev build never does.
     */
    linkHandler(claim: LinkHandlerClaim | null): Promise<LinkHandlerStatus>;
    /**
     * App presence: whether main tells the hub, once a minute, that the app is focused, the project on screen and
     * whether there was input. Null only reads; a boolean turns it on or off. On by default.
     */
    presence(on: boolean | null): Promise<boolean>;
    metrics?(hub: HubId, action: MetricsAction): void;
    /** Sends part of a masked replay (renderer/src/replay), or with no events asks whether to record; null ends it and drops what is unsent. False: stop recording. Never rejects. */
    replay?(hub: HubId, action: ReplayAction): Promise<boolean>;
    /** The menu commands enabled now; main greys out the other menu items. */
    setMenuState(enabled: ReadonlyArray<MenuCommand>): Promise<void>;
    /** Logs an error the page caught to the app log (main scrubs it). Never rejects. */
    logError(report: ErrorReport): Promise<void>;
    /** Report a problem: a mail to support in the person's mail app, `details` above the app's diagnostics; the desktop app's (the web app writes the mail itself). Never rejects. */
    reportProblem?(details?: string): Promise<void>;
  };
}

declare global {
  interface Window {
    readonly fleetd: FleetdApi;
  }
}

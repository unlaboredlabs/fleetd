// `window.fleetd` in a browser: the web app's half of the shell seam (the desktop's is the preload, src/preload). The
// renderer reaches its shell through FleetdApi alone, so this one file makes it a web app for fleetd cloud. What it
// does in place of each part of the desktop's shell:
//   the hub connection   each team's hub socket on this origin, the session's cookie its auth (hub.ts); no key
//   the offline cache    each team's in this browser, the account's only, gone at sign-out (cache.ts)
//   hubs                 the account's teams, as the session says; their names and colours kept in this browser
//   sign-in, sign-out    WorkOS's page by a navigation, and back (session.ts); the gate before the app (Gate.tsx)
//   secrets, the vault   sealed here with libsodium, as main seals them; a vault value is never shown or copied here
//   reports              the team's own address frames them (/t/<team>/web/frames), never this origin
//   files                read from the hub and saved by the browser; never opened in a tab of this origin
//   links, notifications new tabs; the browser's own notifications and a count in the tab's title
//   desktop-only         pairing, Set up this Mac, This computer, the tray, the app's update, folder pickers, GitHub's
//                        sign-in through 127.0.0.1: answered as needing the desktop app, and hidden by the screens
//                        (renderer/src/web.ts)
import type { AppMetrics } from "../shared/appMetrics";
import type { AppReplay } from "../shared/appReplay";
import { liveGrant } from "../shared/metricsGrant";
import type { FleetdApi } from "../preload/api";
import type { LinkHandlerStatus, OpenTarget } from "../shared/app";
import { fromBase64 } from "../shared/base64";
import type { CloudState, InstallGithubOutcome, InvitesOutcome } from "../shared/cloud";
import { pageFileName, reportFileName, safeFileName } from "../shared/files";
import { missingTool, type CallOutcome, type HubError, type HubState } from "../shared/hub";
import { cleanLabel, HUB_COLORS, type HubColor, type HubEntry, type HubId } from "../shared/hubs";
import type { CallRequest, FileRequest } from "../shared/ipc";
import { readFile } from "../shared/transfer";
import { emptyPersonalComputerSnapshot } from "../shared/personalComputer";
import type { UpdatesState } from "../shared/updates";
import type { KeyedTeam } from "../main/cloud/invites";

// Invites, GitHub, billing, sign-in, vault and report framing: loaded on first use so they stay out of the first chat's load.
const invites = () => import("../main/cloud/invites");
const billing = () => import("../main/cloud/billing");
const signin = () => import("../main/cloud/signin");
const connector = () => import("../main/cloud/connector");
const github = () => import("../main/cloud/github");
const phone = () => import("../main/cloud/phone");
const vault = () => import("../main/vault");
const artifactPage = () => import("../shared/artifactPage");
import { externalUrl } from "../main/external";
import type { Transport } from "../main/hub/link";
import { sessionHash } from "../shared/sessionHash";
import { ErrorReports, reportOf, routeHub } from "../shared/errorReport";
import { clearAccount, clearSignedOut, clearWebCache, keepSession, keptFor, webCache, type CacheStorage } from "./cache";
import { startScreen } from "../renderer/screens/start/kept";
import { toHash } from "../renderer/screens/shell/routes";
import { WebHub } from "./hub";
import { clearEnded, markEnded } from "./ended";
import { everyTeam, markOf, readSession, teamHubId, teamHubIds, teamPath, webCall, WEB_HEADER, type Fetch, type WebSession, type WebTeam } from "./session";

const secrets = () => import("../main/secret");

import { DELETED_PARAM, followFreshBuild, FRESH_LOAD } from "./fresh";
export { DELETED_PARAM, followFreshBuild, FRESH_LOAD };

/** What a desktop-only part answers here; the screens hide those parts, so it is a last word, not a control. */
export const NEEDS_DESKTOP = "This needs the fleetd desktop app.";
const desktopOnly: HubError = { code: "desktop_only", message: NEEDS_DESKTOP, fix: "Download it from fleetd.sh." };

/** What the shell needs of the browser; tests give fakes. */
export interface WebDeps {
  readonly fetch: Fetch;
  readonly transport: Transport;
  /** This page's origin, `https://app.fleetd.dev`. */
  readonly origin: string;
  /** This page's path and route, for Sign in to come back to. */
  readonly here: () => string;
  /** A navigation of this tab (sign-in, sign-out). */
  readonly go: (path: string) => void;
  readonly reload: () => void;
  /** A new tab; null when the browser blocked it. */
  readonly open: (url: string, name?: string) => Window | null;
  readonly copy: (text: string) => Promise<void>;
  /** Saves bytes as a download under `name`. */
  readonly save: (name: string, blob: Blob) => void;
  /** Hands a file's link to the browser's own downloader, which shows its progress and names it as the link's answer does. */
  readonly saveUrl: (url: string) => void;
  readonly copyImage: (blob: Blob) => Promise<void>;
  readonly notify: (title: string, options: { body: string; tag: string }, onClick: () => void) => Promise<boolean>;
  readonly setTitle: (count: number) => void;
  readonly random: (bytes: number) => Uint8Array;
  /** Names and colours the person gave teams in this browser, and their offline caches (cache.ts). */
  readonly storage: CacheStorage;
  /** The page's readable cookies (session.ts markOf). */
  readonly cookies: () => string;
  /** Runs `run` as the page is left (pagehide), after what was asked for before it. */
  readonly leaving: (run: () => void) => void;
  readonly platform: FleetdApi["platform"];
  readonly version: string;
}

/** The platform the keys say: ⌘ on a Mac. */
export const platformOf = (navigatorPlatform: string): FleetdApi["platform"] =>
  /^mac|iphone|ipad/iu.test(navigatorPlatform) ? "darwin" : /^win/iu.test(navigatorPlatform) ? "win32" : /linux|cros|android/iu.test(navigatorPlatform) ? "linux" : "other";

const NAMES_KEY = "fleetd.web.teams";
type Names = Record<string, { label?: string; color?: HubColor }>;

const readNames = (storage: WebDeps["storage"]): Names => {
  try {
    const raw: unknown = JSON.parse(storage.getItem(NAMES_KEY) ?? "{}");
    return typeof raw === "object" && raw !== null ? (raw as Names) : {};
  } catch {
    return {};
  }
};

/**
 * Keeps the names and colours. They come before the offline caches: with the browser's storage full, the caches go to
 * make room, and with no room at all the names stay for this page only.
 */
const saveNames = (storage: WebDeps["storage"], names: Names): void => {
  const text = JSON.stringify(names);
  try {
    storage.setItem(NAMES_KEY, text);
  } catch {
    clearWebCache(storage);
    try {
      storage.setItem(NAMES_KEY, text);
    } catch {
      // Nothing else of ours to let go.
    }
  }
};

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** A team's socket address on this origin. */
export const socketUrl = (origin: string, teamId: string): string => `${origin.replace(/^http/u, "ws")}${teamPath(teamId, "/app")}`;

/** The report frame's address the cloud answered: on another origin than this page's, or none. */
export const frameUrl = (answer: unknown, origin: string): string | null => {
  const raw = typeof answer === "object" && answer !== null ? (answer as { url?: unknown }).url : undefined;
  if (typeof raw !== "string") return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const page = new URL(origin);
  // https, or http on this machine for a stand-in: never this page's own origin, where the report could reach the session.
  const local = url.protocol === "http:" && page.protocol === "http:";
  if ((url.protocol !== "https:" && !local) || url.origin === page.origin || url.username !== "" || url.password !== "") return null;
  return url.href;
};

/** The shell for a signed-in session, and its teams' hubs (for followBrowser). */
export const createWebShell = (session: WebSession, deps: WebDeps): { readonly api: FleetdApi; readonly hubs: readonly WebHub[] } => {
  // Signed in again: a session that ended here before has nothing more to say.
  clearEnded(deps.storage);
  const teams = new Map<HubId, WebTeam>();
  const ids = teamHubIds(session.teams.map((t) => t.id));
  for (const team of session.teams) teams.set(ids.get(team.id) ?? teamHubId(team.id), team);
  // First of all: what another account kept in this browser is gone before any of it is read.
  const cache = webCache(deps.storage, session.email, everyTeam(session));
  let names = readNames(deps.storage);
  // Skip for now pressed on another device: this browser's Get started (start/kept.ts) knows it before the app starts.
  for (const team of session.teams) {
    if (team.later !== true) continue;
    const key = `fleetd.start.${ids.get(team.id) ?? teamHubId(team.id)}`;
    try {
      const was: unknown = JSON.parse(deps.storage.getItem(key) ?? "{}");
      deps.storage.setItem(key, JSON.stringify({ ...(typeof was === "object" && was !== null ? was : {}), later: true }));
    } catch {
      // A storage that keeps nothing shows Get started once more: nothing else is lost.
    }
  }
  /**
   * Nothing of the account stays in this browser (cache.ts): now, and once more as the page goes, after the screens
   * have written what they keep on their way out. `ended`: the session ended by itself, and the person's own unsent
   * words wait for them.
   */
  const forget = (ended = false) => {
    cache.clear(ended);
    deps.leaving(() => (ended ? clearSignedOut : clearAccount)(deps.storage));
  };
  const entries = (): readonly HubEntry[] =>
    [...teams].map(([id, team]) => {
      const own = names[team.id];
      return { id, label: own?.label ?? team.name, cloud: true, ...(own?.color === undefined ? {} : { color: own.color }) };
    });
  const listListeners = new Set<(list: readonly HubEntry[]) => void>();

  // A refused socket, or one that keeps failing at the upgrade (which the browser can't tell apart): signed out, the
  // tab goes to Sign in; out of a team since, the page starts again with the teams as they are now.
  let checking = false;
  let checkedAt = 0;
  // While Delete account runs: the cloud closes the sockets and ends the session before it answers, and a reload
  // then would beat its own way to the welcome page, which says the account is deleted.
  let deleting = false;
  // While Sign out runs, the same way: the sockets it closes aren't the session ending, so the gate mustn't say so.
  let signingOut = false;
  const recheck = () => {
    const now = Date.now();
    if (checking || now - checkedAt < 10_000) return;
    checking = true;
    checkedAt = now;
    void readSession(deps.fetch).then((read) => {
      checking = false;
      if (deleting || signingOut) return;
      if (!read.ok && read.signedOut === true) {
        forget(true);
        // The page starts again on the gate, which says the session ended and signs back in as this account.
        markEnded(deps.storage, session.email);
        deps.reload();
      }
      else if (read.ok && read.session.teams.map((t) => t.id).join() !== session.teams.map((t) => t.id).join()) {
        // Its company's sign-in due again: the page that starts next opens on that, not on what was kept.
        if (read.session.renew !== undefined) keepSession(deps.storage, read.session);
        deps.reload();
      }
    });
  };
  const onState = (state: HubState) => {
    if (state.phase === "refused" || state.phase === "retrying") recheck();
  };
  // Which sign-in the page is under, in place of a key: its account and its own word (markOf), none once another tab
  // signed out or signed someone else in: this browser's copy, or its word, is then no longer the page's.
  const keyId = () => (keptFor(deps.storage) === session.email && markOf(deps.cookies()) === session.mark ? `${session.email} ${session.mark ?? ""}` : undefined);
  const hubs = new Map<HubId, WebHub>();
  for (const [id, team] of teams) hubs.set(id, new WebHub(team.url, socketUrl(deps.origin, team.id), deps.transport, onState, keyId));

  const gone: CallOutcome = { ok: false, error: { code: "offline", message: "That workspace isn't in this account." } };
  const call = (id: HubId) => (tool: string, input: unknown, timeoutMs?: number) =>
    hubs.get(id)?.call({ tool, input: input as CallRequest["input"], ...(timeoutMs === undefined ? {} : { timeoutMs }) }) ?? Promise.resolve(gone);

  // The page's errors, for the person's own workspace as the desktop's go to theirs (shared/errorReport.ts): the one the
  // screen names, else the first.
  // Only an eligible screen after first paint needs the sender. A late import cannot undo an opt-out.
  let metrics: AppMetrics | undefined;
  const granted = (id: string) => liveGrant(teams.has(id), hubs.get(id)?.state);
  let replays: AppReplay | undefined;
  let replayEnds = 0;
  const endReplay = () => {
    replayEnds++;
    replays?.stop();
    if (metrics) metrics.session = undefined;
  };
  let generation = 0;
  const reports = new ErrorReports((id, errors) => {
    const to = id !== null && hubs.has(id) ? id : hubs.keys().next().value;
    if (to !== undefined) for (const error of errors) metrics?.error(to, error);
    return to === undefined ? Promise.resolve() : call(to)("app_error_report", { errors });
  });

  /** A team's own HTTP paths, as the desktop's calls to the team's address are made: the cookie stands in for the key. */
  const keyed = (id: HubId): KeyedTeam | null => {
    const team = teams.get(id);
    return team === undefined ? null : { origin: teamPath(team.id), key: "", name: names[team.id]?.label ?? team.name };
  };
  const teamFetch: Fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    headers.delete("authorization");
    for (const [k, v] of Object.entries(WEB_HEADER)) headers.set(k, v);
    return deps.fetch(input, { ...init, headers, credentials: "same-origin" });
  };
  const accountTeam = (): KeyedTeam | null => {
    const first = teams.keys().next();
    return first.done === true ? null : keyed(first.value);
  };
  const notTeam = { ok: false as const, failure: { code: "", message: "That workspace isn't in this account." } };

  // A file read in pieces counts its progress to the card that named the transfer, and stops when it cancels.
  const progressListeners = new Map<string, Set<(done: number, total: number) => void>>();
  const transfers = new Map<string, AbortController>();
  const cancelled = { ok: false as const, message: "Cancelled.", cancelled: true as const };

  const readBytes = async (
    id: HubId,
    request: FileRequest,
  ): Promise<{ ok: true; name: string; blob: Blob } | { ok: false; message: string; cancelled?: true }> => {
    const transfer = request.transfer;
    const abort = new AbortController();
    if (transfer !== undefined) transfers.set(transfer, abort);
    const progress = (share: number) => {
      for (const listener of transfer === undefined ? [] : (progressListeners.get(transfer) ?? [])) listener(share, 1);
    };
    const stopped = new Promise<typeof cancelled>((resolve) => abort.signal.addEventListener("abort", () => resolve(cancelled), { once: true }));
    const got = await Promise.race([readFile((tool, input) => call(id)(tool, input), { projectRef: request.projectRef, attachmentId: request.attachmentId }, progress), stopped]).finally(() => {
      if (transfer !== undefined && transfers.get(transfer) === abort) transfers.delete(transfer);
    });
    if ("cancelled" in got) return got;
    if (!got.ok) return { ok: false, message: `The file couldn't be read: ${got.message}` };
    const { name, mime, dataB64 } = got.file as { name?: unknown; mime?: unknown; dataB64?: unknown };
    const bytes = typeof dataB64 === "string" ? fromBase64(dataB64) : null;
    if (typeof name !== "string" || typeof mime !== "string" || bytes === null) return { ok: false, message: "The workspace sent no file." };
    // Saved, never shown in a tab here: a page or picture an agent made would run on this origin.
    return { ok: true, name: safeFileName(name, mime), blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/octet-stream" }) };
  };
  /**
   * The file's link (attachment_link), which the browser downloads itself, as fast as its connection goes and with its
   * own progress: undefined when the workspace gives none (an older one) or none the browser can fetch from here, and the
   * file is read in pieces; a failure when the file isn't there for this person.
   */
  const linkOf = async (id: HubId, request: FileRequest): Promise<{ ok: true; name: string; url: string } | { ok: false; message: string } | undefined> => {
    const out = await call(id)("attachment_link", { projectRef: request.projectRef, attachmentId: request.attachmentId });
    if (!out.ok) {
      const gone = !missingTool(out.error) && (out.error.code === "not_found" || out.error.code === "forbidden");
      return gone ? { ok: false, message: `The file couldn't be read: ${out.error.message}` } : undefined;
    }
    const { name, mime, url } = out.output as { name?: unknown; mime?: unknown; url?: unknown };
    if (typeof name !== "string" || typeof mime !== "string" || typeof url !== "string" || !/^https:\/\//u.test(url)) return undefined;
    return { ok: true, name: safeFileName(name, mime), url };
  };
  const download = async (id: HubId, request: FileRequest) => {
    const link = await linkOf(id, request);
    if (link !== undefined) {
      if (link.ok) deps.saveUrl(link.url);
      return link;
    }
    const got = await readBytes(id, request);
    if (!got.ok) return got;
    deps.save(got.name, got.blob);
    return { ok: true as const, name: got.name };
  };

  const openListeners = new Set<(target: OpenTarget) => void>();
  const opened = (target: OpenTarget) => {
    for (const listener of openListeners) listener(target);
  };

  const updates: UpdatesState = { current: deps.version, app: { kind: "unsupported" }, release: null };
  const linkHandler: LinkHandlerStatus = { packaged: false, handler: false };
  const domain = (() => {
    try {
      return new URL(session.teams[0]?.url ?? "").hostname.split(".").slice(1).join(".") || null;
    } catch {
      return null;
    }
  })();
  const cloud: CloudState = { available: true, email: session.email, domain };
  const never = <T>(): Promise<T> => Promise.reject(new Error(NEEDS_DESKTOP));

  const api: FleetdApi = {
    shell: "web",
    platform: deps.platform,
    fixture: null,
    vibrancy: false,
    hours24: null,
    softwareCompositing: () => Promise.resolve(false),
    version: deps.version,
    copy: (text) => deps.copy(text),
    artifactFrame: async (html, hub, source) => {
      const team = hub === undefined ? session.teams[0] : teams.get(hub);
      if (team === undefined) throw new Error("No workspace to show this report on.");
      const key = hex(deps.random(16));
      // By reference, the team reads the artifact and fences it itself: nothing goes up, which on a slow upload (a
      // phone, hotel wifi) took a big report past the call's time limit. A cloud without it (404), or one that fails
      // it, gets the page uploaded as before; signed out is said as such.
      const byRef = source === undefined ? null : await webCall(deps.fetch, "POST", teamPath(team.id, "/web/frames/ref"), { json: { ...source, key } });
      const answer =
        byRef !== null && (byRef.ok || byRef.signedOut === true)
          ? byRef
          : await webCall(deps.fetch, "POST", teamPath(team.id, "/web/frames"), { html: (await artifactPage()).framedPage(html, key) });
      if (!answer.ok) throw new Error(answer.signedOut === true ? "Signed out." : answer.failure.message);
      const url = frameUrl(answer.body, deps.origin);
      if (url === null) throw new Error("fleetd cloud answered with no address to show the report at.");
      return { url, key };
    },
    // Loaded on the first secret, as libsodium is: the sign-in page never needs them.
    secret: {
      submit: (hub, request) => secrets().then((s) => s.submitSecret(request, call(hub))),
      projectEnv: (hub, request) => secrets().then((s) => s.submitProjectEnv(request, call(hub))),
      mcpServer: (hub, request) => secrets().then((s) => s.submitMcpServer(request, call(hub))),
      sandboxKey: (hub, request) => secrets().then((s) => s.submitSandboxKey(request, call(hub))),
      browserProxy: (hub, request) => secrets().then((s) => s.submitBrowserProxy(request, call(hub))),
      mcpOauthClient: (hub, request) => secrets().then((s) => s.submitMcpOauthClient(request, call(hub))),
      googleKey: (hub, request) => secrets().then((s) => s.submitGoogleKey(request, call(hub))),
      hostAppKey: (hub, request) => secrets().then((s) => s.submitHostAppKey(request, call(hub))),
      connection: (hub, request) => secrets().then((s) => s.submitConnection(request, call(hub))),
      toolOptions: (hub, request) => secrets().then((s) => s.submitToolOptions(request, call(hub))),
      claudeAccount: (hub, request) => secrets().then((s) => s.submitClaudeAccount(request, call(hub))),
      onePassword: (hub, request) => secrets().then((s) => s.submitOnePassword(request, call(hub))),
    },
    vault: {
      save: (hub, request) => vault().then((v) => v.saveVaultItem(request, call(hub))),
      // A value is shown only after the device's own check, in the desktop and phone apps.
      reveal: () => Promise.resolve({ ok: false, error: desktopOnly }),
      copy: () => Promise.resolve({ ok: false, error: desktopOnly }),
      unlock: (hub, request) => vault().then((v) => v.unlockVault(request, call(hub))),
    },
    github: {
      createApp: () => Promise.resolve({ ok: false, error: desktopOnly }),
      // GitHub's sign-in comes back to 127.0.0.1, where only the desktop app listens.
      connect: () => Promise.resolve({ ok: false, error: desktopOnly }),
      cancel: () => Promise.resolve(),
    },
    // The cloud knows the browser that comes back by its own sign-in: nothing listens here.
    signInReturn: () => Promise.resolve(null),
    signInOpen: (_returnTo, url) => api.openExternal(url),
    openExternal: (url) => {
      const checked = externalUrl(url);
      if (!checked.ok) return Promise.resolve(checked);
      return Promise.resolve(deps.open(checked.url) === null ? { ok: false, message: "The browser blocked the new tab. Allow pop-ups for this site, then try again." } : { ok: true });
    },
    files: {
      open: (hub, request) => download(hub, request).then((out) => (out.ok ? { ok: true } : out)),
      save: (hub, request) => download(hub, request).then((out) => (out.ok ? { ok: true } : out)),
      download: (hub, request) => download(hub, request).then((out) => (out.ok ? { ok: true, path: "", name: out.name } : out)),
      show: () => Promise.resolve({ ok: false, message: NEEDS_DESKTOP }),
      copyImage: async (hub, request) => {
        const got = await readBytes(hub, request);
        if (!got.ok) return got;
        try {
          await deps.copyImage(got.blob);
          return { ok: true };
        } catch {
          return { ok: false, message: "This browser didn't copy the picture. Save it instead." };
        }
      },
      // A browser prints a PDF only through its own dialog, so the page itself is the file: it opens in any browser.
      saveReport: ({ title, html }) => {
        deps.save(reportFileName(title, "html"), new Blob([html], { type: "text/html" }));
        return Promise.resolve({ ok: true });
      },
      // As bytes of no type, whatever the page says they are: the browser keeps them, and never opens them as a page here.
      savePageFile: ({ name, bytes }) => {
        deps.save(pageFileName(name), new Blob([bytes], { type: "application/octet-stream" }));
        return Promise.resolve({ ok: true });
      },
      progress: (transfer, listener) => {
        const set = progressListeners.get(transfer) ?? new Set();
        set.add(listener);
        progressListeners.set(transfer, set);
        return () => {
          set.delete(listener);
          if (set.size === 0 && progressListeners.get(transfer) === set) progressListeners.delete(transfer);
        };
      },
      cancel: (transfer) => {
        transfers.get(transfer)?.abort();
        return Promise.resolve();
      },
    },
    hubs: {
      initial: entries(),
      list: () => Promise.resolve(entries()),
      subscribe: (listener) => {
        listListeners.add(listener);
        return () => listListeners.delete(listener);
      },
      update: async (hub, change) => {
        const team = teams.get(hub);
        const label = cleanLabel(change.label);
        if (team === undefined) return { ok: false, message: "That workspace isn't in this account." };
        if (label === null) return { ok: false, message: "Give it a name." };
        if (change.color !== null && !HUB_COLORS.includes(change.color)) return { ok: false, message: "Pick one of the colours." };
        const color = change.color === null ? {} : { color: change.color };
        // An owner's or admin's new name is the team's own, for everyone (its address stays); a member's, which the
        // cloud refuses as forbidden, is what this browser calls it. Any other refusal or failure renames nothing and
        // says so: the team keeps its name, never one only this browser knows.
        const renamed = label === team.name ? null : await webCall(deps.fetch, "POST", teamPath(team.id, "/accounts/v1/team"), { json: { name: label } });
        if (renamed !== null && !renamed.ok) {
          if (renamed.signedOut === true) return { ok: false, message: "The workspace wasn't renamed: you're signed out. Sign in again, then rename it." };
          if (renamed.failure.code !== "forbidden") return { ok: false, message: `The workspace wasn't renamed: ${renamed.failure.message}${renamed.failure.fix === undefined ? "" : ` ${renamed.failure.fix}`}` };
        }
        const named = renamed?.ok === true ? (renamed.body as { name?: unknown }).name : undefined;
        if (typeof named === "string") {
          teams.set(hub, { ...team, name: named });
          names = { ...names, [team.id]: color };
        } else names = { ...names, [team.id]: { label, ...color } };
        saveNames(deps.storage, names);
        const list = entries();
        for (const listener of listListeners) listener(list);
        return { ok: true };
      },
    },
    hub: {
      subscribe: (hub, listener) => {
        const team = hubs.get(hub);
        if (team !== undefined) return team.subscribe(listener);
        listener({ t: "state", state: { phase: "unpaired" } });
        return () => undefined;
      },
      call: (hub, tool, input, options) => hubs.get(hub)?.call({
          tool,
          input: input as CallRequest["input"],
          ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          ...(options?.rid === undefined ? {} : { rid: options.rid }),
        }) ?? Promise.resolve(gone),
      chat: (hub, project) => Promise.resolve(hubs.get(hub)?.chat(project)),
      focus: (hub, workstreamId) => Promise.resolve(hubs.get(hub)?.focus(workstreamId)),
      watch: (hub, s, video) => Promise.resolve(hubs.get(hub)?.watch(s, video)),
      input: (hub, s, input) => Promise.resolve(hubs.get(hub)?.input(s, input)),
      rtc: (hub, s, peer, offer) => Promise.resolve(hubs.get(hub)?.rtc(s, peer, offer)),
      rtcWatch: (hub, s, peer) => Promise.resolve(hubs.get(hub)?.rtcWatch(s, peer)),
      thumbs: (hub, on) => Promise.resolve(hubs.get(hub)?.thumbs(on)),
      resync: (hub) => Promise.resolve(hubs.get(hub)?.resync()),
      retryNow: (hub) => Promise.resolve(hubs.get(hub)?.retryNow()),
      cache: {
        read: (hub) => {
          const team = teams.get(hub);
          return team === undefined ? Promise.resolve(null) : cache.read(team.id);
        },
        write: (hub, text) => {
          const team = teams.get(hub);
          return team === undefined ? Promise.resolve() : cache.write(team.id, text);
        },
      },
      connect: () => Promise.resolve({ ok: false, message: NEEDS_DESKTOP }),
      forget: () => Promise.resolve(),
    },
    pair: { start: never, probe: never, redeem: never, look: never, auto: never, store: never, setup: never },
    cloud: {
      state: () => Promise.resolve(cloud),
      signIn: () => Promise.resolve({ ok: false, cancelled: true }),
      finish: () => Promise.resolve({ ok: false, failure: { code: "", message: NEEDS_DESKTOP } }),
      notMe: () => Promise.resolve(),
      cancel: () => Promise.resolve(),
      reopen: () => Promise.resolve(),
      link: () => Promise.resolve(null),
      signOut: async () => {
        signingOut = true;
        const out = await webCall(deps.fetch, "POST", "/web/sign-out");
        // Signed out already (a 401) is signed out; any other failure leaves the session as it was, and says so.
        if (!out.ok && out.signedOut !== true) {
          signingOut = false;
          const { code, message, fix } = out.failure;
          return { failure: { code, message: `Not signed out: ${message}`, ...(fix === undefined ? {} : { fix }) } };
        }
        forget();
        // Signed out on purpose: the gate says Sign in, not that the session ended.
        clearEnded(deps.storage);
        deps.go("/");
        return {};
      },
      connectComputer: () => Promise.resolve({ ok: false, message: "Run the line below in a terminal on the computer." }),
      // A hub moves to the cloud from the desktop app, which is where a self-hosted hub is.
      moveTargets: () => Promise.resolve([]),
      // The web picks its workspace on the cloud's own page after sign-in (fleetd-cloud src/web/pick.ts).
      workspaces: () => Promise.resolve([]),
      move: () => Promise.resolve({ ok: false, message: NEEDS_DESKTOP }),
      invites: (hub): Promise<InvitesOutcome> => {
        const team = keyed(hub);
        return team === null ? Promise.resolve(notTeam) : invites().then((m) => m.listInvites(teamFetch, team));
      },
      invite: (hub, request) => {
        const team = keyed(hub);
        return team === null ? Promise.resolve(notTeam) : invites().then((m) => m.sendInvite(teamFetch, team, request));
      },
      revokeInvite: (hub, inviteId) => {
        const team = keyed(hub);
        return team === null ? Promise.resolve(notTeam) : invites().then((m) => m.revokeInvite(teamFetch, team, inviteId));
      },
      // Gone, the team leaves this page: the web app's start lists the teams left, or makes one.
      deleteTeam: async (hub, name) => {
        const team = keyed(hub);
        if (team === null) return notTeam;
        const out = await (await invites()).deleteTeam(teamFetch, team, name);
        if (out.ok) {
          forget();
          deps.go("/");
        }
        return out;
      },
      // Made, the page starts again with it among the account's workspaces, on its Get started: the session it reads
      // next is kept first, so the page opens on it at once rather than on the workspaces it had.
      newWorkspace: async (from, name) => {
        const team = keyed(from);
        if (team === null) return notTeam;
        const made = await (await invites()).makeWorkspace(teamFetch, team, name);
        if (!made.ok) return { ok: false, failure: made.failure };
        const id = (made.body as { team?: { id?: unknown } } | undefined)?.team?.id;
        if (typeof id !== "string" || id === "") return { ok: false, failure: { code: "", message: "fleetd cloud answered in a way this page doesn't read.", fix: "Reload the page." } };
        const read = await readSession(deps.fetch);
        if (read.ok) keepSession(deps.storage, read.session);
        const hub = teamHubIds(read.ok ? read.session.teams.map((t) => t.id) : [...session.teams.map((t) => t.id), id]).get(id) ?? teamHubId(id);
        deps.go(`/?team=${encodeURIComponent(id)}${toHash(startScreen(hub))}`);
        return { ok: true, hub };
      },
      // Asked on any of the account's workspaces; deleted, the cloud dropped this session too: the page goes to its start.
      accountPreview: async () => {
        const team = accountTeam();
        return team === null ? notTeam : (await invites()).accountPreview(teamFetch, team);
      },
      deleteAccount: async (email) => {
        const team = accountTeam();
        if (team === null) return notTeam;
        deleting = true;
        const out = await (await invites()).deleteAccount(teamFetch, team, email).catch((error: unknown) => {
          deleting = false;
          throw error;
        });
        if (out.ok) {
          forget();
          // The welcome page says the account is gone (main.tsx justDeleted).
          deps.go(`/?${DELETED_PARAM}=1`);
        } else deleting = false;
        return out;
      },
      // The service returns this tab to the team's Connections page by default.
      installHost: (hub, host) => {
        const team = keyed(hub);
        return team === null ? Promise.resolve(notTeam) : github().then((m) => m.installHost(teamFetch, team, host, deps.go));
      },
      installGithub: (hub): Promise<InstallGithubOutcome> => {
        const team = keyed(hub);
        if (team === null) return Promise.resolve(notTeam);
        return github().then((m) =>
          m.installGithub(teamFetch, team, (url) => (deps.open(url) === null ? Promise.reject(new Error("the browser blocked the new tab; allow pop-ups for this site")) : Promise.resolve())),
        );
      },
      phoneLink: (hub) => {
        const team = keyed(hub);
        return team === null ? Promise.resolve(notTeam) : phone().then((m) => m.phoneLink(teamFetch, team));
      },
      githubRepos: (hub) => {
        const team = keyed(hub);
        return team === null ? Promise.resolve(notTeam) : github().then((m) => m.githubRepos(teamFetch, team));
      },
      // GitHub's trip is this tab's: it leaves for GitHub and comes back to `back` (a pop-up would be blocked after the call).
      connectGithub: (hub, request) => {
        const team = keyed(hub);
        return team === null ? Promise.resolve(notTeam) : github().then((m) => m.connectGithub(teamFetch, team, request, deps.go));
      },
      billing: (hub) => {
        const team = keyed(hub);
        return team === null ? Promise.resolve(notTeam) : billing().then((m) => m.readTeamBilling(teamFetch, team));
      },
      // Stripe's page is this tab's trip too, as GitHub's is: it comes back to the web app (a pop-up would be blocked after the call).
      billingOpen: (hub, what) => {
        const team = keyed(hub);
        return team === null ? Promise.resolve(notTeam) : billing().then((m) => m.openBilling(teamFetch, team, what, (url) => Promise.resolve(deps.go(url))));
      },
      startLater: async (hub) => {
        const team = teams.get(hub);
        if (team !== undefined) await webCall(deps.fetch, "POST", teamPath(team.id, "/accounts/v1/start"), { json: {} });
      },
      billingCap: (hub, capCents) => {
        const team = keyed(hub);
        return team === null ? Promise.resolve(notTeam) : billing().then((m) => m.setBillingCap(teamFetch, team, capCents));
      },
      billingLimit: (hub, of, limitCents) => {
        const team = keyed(hub);
        return team === null ? Promise.resolve(notTeam) : billing().then((m) => m.setBillingLimit(teamFetch, team, of, limitCents));
      },
      billingWarnings: (hub, on) => {
        const team = keyed(hub);
        return team === null ? Promise.resolve(notTeam) : billing().then((m) => m.setBillingWarnings(teamFetch, team, on));
      },
      signin: (hub) => {
        const team = keyed(hub);
        return team === null ? Promise.resolve(notTeam) : signin().then((m) => m.readTeamSignin(teamFetch, team));
      },
      signinSet: (hub, change) => {
        const team = keyed(hub);
        return team === null ? Promise.resolve(notTeam) : signin().then((m) => m.setTeamSignin(teamFetch, team, change));
      },
      // The domain's page is this tab's trip too, as Stripe's is: it comes back to the web app's Sign-in page.
      signinDomain: (hub) => {
        const team = keyed(hub);
        return team === null ? Promise.resolve(notTeam) : signin().then((m) => m.openSigninDomain(teamFetch, team, (url) => Promise.resolve(deps.go(url))));
      },
      signinCompany: (hub, page) => {
        const team = keyed(hub);
        return team === null ? Promise.resolve(notTeam) : signin().then((m) => m.openSigninCompany(teamFetch, team, page, (url) => Promise.resolve(deps.go(url))));
      },
      connector: (hub, request) => {
        const team = keyed(hub);
        return team === null ? Promise.resolve(notTeam) : connector().then((m) => m.teamConnector(teamFetch, team, request));
      },
    },
    system: { hostName: () => Promise.resolve("") },
    machines: {
      joinHere: never,
      thisComputer: () => Promise.resolve({ kind: "none" }),
      joinHereState: () => Promise.resolve(null),
      onJoinHere: () => () => undefined,
    },
    macSetup: { open: never, redeem: never, join: never, onJoin: () => () => undefined, health: never, openPane: never, restart: never, status: never, cancel: never, updateHub: never, leave: never, exit: never },
    macPersonal: {
      permissions: () => Promise.resolve({ supported: false, accessibility: false, screenRecording: false }),
      request: () => Promise.resolve({ supported: false, accessibility: false, screenRecording: false }),
      openPane: () => Promise.resolve(),
      onPermissionNeeded: () => () => undefined,
    },
    menuBar: { read: () => Promise.resolve(null), fit: never, hide: never, menu: never },
    personalComputer: {
      state: (hub) => Promise.resolve(emptyPersonalComputerSnapshot(hub)),
      enable: (hub) => Promise.resolve({ ok: false, message: NEEDS_DESKTOP, snapshot: emptyPersonalComputerSnapshot(hub) }),
      disable: (hub) => Promise.resolve({ ok: true, snapshot: emptyPersonalComputerSnapshot(hub) }),
      stop: (hub) => Promise.resolve({ ok: true, snapshot: emptyPersonalComputerSnapshot(hub) }),
      active: () => Promise.resolve({ runs: [] }),
      subscribe: () => () => undefined,
      subscribeActive: () => () => undefined,
    },
    projects: { pickFolder: () => Promise.resolve(null), readDrop: () => Promise.resolve({ kind: "other" }) },
    updates: {
      // fleetd cloud serves the newest web app: a reload is the update.
      state: () => Promise.resolve(updates),
      subscribe: () => () => undefined,
      check: () => Promise.resolve(),
      install: () => Promise.resolve(),
    },
    app: {
      onMenuCommand: () => () => undefined,
      onOpen: (listener) => {
        openListeners.add(listener);
        return () => openListeners.delete(listener);
      },
      // A browser tab has no traffic lights to make room for, full screen or not.
      onFullScreen: () => () => undefined,
      // Main's lines are about the Mac app's own copies: a tab has none.
      onNote: () => () => undefined,
      notify: (request) => deps.notify(request.title, { body: request.body, tag: request.tag }, () => opened(request.target)),
      setBadge: (count) => Promise.resolve(deps.setTitle(count)),
      sessionWindow: (request) => {
        deps.open(`${new URL(deps.here(), deps.origin).pathname}${sessionHash(request)}`, `fleetd-session-${request.session}`);
        return Promise.resolve();
      },
      setTheme: () => Promise.resolve(),
      linkHandler: () => Promise.resolve(linkHandler),
      metrics: (hub, action) => {
        if (action === null) {
          generation++;
          endReplay();
        }
        if (metrics) return metrics.update(hub, action);
        if (!action || typeof action === "string") return;
        const started = generation;
        void import("../shared/appMetrics").then(({ AppMetrics }) => {
          if (started !== generation) return;
          metrics ??= new AppMetrics("web", () => deps.version, granted);
          metrics.update(hub, action);
        }).catch(() => undefined);
      },
      replay: async (hub, action) => {
        if (action === null) {
          endReplay();
          return false;
        }
        const started = replayEnds;
        const { AppReplay } = await import("../shared/appReplay");
        if (started !== replayEnds) return false;
        replays ??= new AppReplay("web", granted);
        const sent = await replays.send(hub, action);
        if (metrics && started === replayEnds && action.events.length > 0) metrics.session = sent ? action.session : undefined;
        return sent;
      },
      presence: () => Promise.resolve(false),
      setMenuState: () => Promise.resolve(),
      logError: (report) => {
        console.error(`${report.what} (${report.route}):`, report.message, report.stack ?? "");
        const { what, route, ...error } = report;
        const window = { width: globalThis.innerWidth, height: globalThis.innerHeight };
        reports.add(reportOf({ what, route, error, window }, { platform: "web", build: deps.version }, Date.now()), routeHub(route));
        return Promise.resolve();
      },
    },
  };
  return { api, hubs: [...hubs.values()] };
};

/** How often a visible page reads the clock for a sleep, and a gap past which it was one (followBrowser). */
export const SLEEP_TICK_MS = 5_000;
export const SLEEP_GAP_MS = 10_000;

/**
 * Back-forward cache, the network, the tab shown or focused, a sleep: what main hears from the OS, the page hears from
 * the browser. A browser says nothing when the computer resumes, so a clock that jumped while the page showed was a
 * sleep (paused while the tab is hidden so background tabs have zero periodic timer wakeups).
 */
export const followBrowser = (
  hubs: Iterable<WebHub>,
  target: Pick<Window, "addEventListener" | "setInterval"> & {
    readonly clearInterval?: Window["clearInterval"];
    readonly document: Pick<Document, "visibilityState" | "addEventListener">;
  },
  now: () => number = Date.now,
): void => {
  const each = (fn: (hub: WebHub) => void) => {
    for (const hub of hubs) fn(hub);
  };
  const stopInterval = (id: ReturnType<typeof target.setInterval>) =>
    target.clearInterval !== undefined ? target.clearInterval(id) : clearInterval(id);
  let tick = now();
  let timer: ReturnType<typeof target.setInterval> | null = null;
  const startTimer = () => {
    if (timer !== null) return;
    tick = now();
    timer = target.setInterval(() => {
      const at = now();
      if (at - tick > SLEEP_GAP_MS) each((h) => h.woke());
      tick = at;
    }, SLEEP_TICK_MS);
  };
  const stopTimer = () => {
    if (timer === null) return;
    stopInterval(timer);
    timer = null;
  };
  if (target.document.visibilityState === "visible") startTimer();
  target.addEventListener("focus", () => each((h) => h.check()));
  target.addEventListener("online", () => each((h) => h.probe()));
  target.addEventListener("pageshow", (e) => {
    if (e.persisted) each((h) => h.probe());
  });
  target.document.addEventListener("visibilitychange", () => {
    const visible = target.document.visibilityState === "visible";
    if (visible) startTimer();
    else stopTimer();
    each((h) => h.shown(visible));
  });
};

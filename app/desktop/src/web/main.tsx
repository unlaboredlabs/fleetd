// The web app's entry (index.html): who is signed in first, then either the gate (Gate.tsx) or the desktop's own
// renderer, with window.fleetd made here (shell.ts) before the renderer's first module reads it.
import { StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { addLaterFonts, applyTheme, followTabTitle, toast, UiProvider } from "../renderer/ui";
import "../renderer/src/styles.css";
import { browserDeps } from "./browser";
import { clearEnded, endedEmail } from "./ended";
import { clearWebCache, keepSession, keptSession } from "./cache";
import type { GateView } from "./Gate";
import { createWebShell, DELETED_PARAM, followBrowser, followFreshBuild } from "./shell";
import { followNewBuild } from "./build";
import { heldOnReload } from "../renderer/src/held";
import { afterKeptStart, carriedRemovals, doorOf, freshMark, NOT_LISTED_YET, withCarried, readSession, removedNotice, signInPath, teamFromAddress, teamHubIds, untilListed, webCall, type WebFailure, type WebSession } from "./session";
import { startScreen, takeGithubReturn } from "../renderer/screens/start/kept";
import { toHash } from "../renderer/screens/shell/routes";

/** The build's version (VITE_FLEETD_VERSION, the commit), for an error card's Copy details. */
const VERSION = (import.meta.env["VITE_FLEETD_VERSION"] as string | undefined) ?? "web";

document.documentElement.dataset["shell"] = "web";
applyTheme();

followFreshBuild(window);
followNewBuild(window, {
  own: document.querySelector('script[type="module"][src^="/assets/"]')?.getAttribute("src") ?? null,
  ownBuild: document.querySelector('meta[name="fleetd-build"]')?.getAttribute("content") ?? null,
  fetch: (url, init) => window.fetch(url, init),
  go: (url) => window.location.replace(url),
  holding: heldOnReload,
});

const element = document.getElementById("root");
if (element === null) throw new Error("index.html has no #root");
let gate: Root | null = null;

const here = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;
/** The invitations were answered (Join or Not now) in this tab: they're asked again at the next sign-in, not now. */
let answered = false;
/** The team last joined in this tab: the app opens on its Get started, its bots first (screens/start). */
let joinedTeam: string | null = null;
/** Whom the person was removed from since their last sign-in, until a screen has said it. */
const removed = removedNotice();

/** The cloud's words for an invitation that can't be joined any more, for a cloud that answered it as signed out. */
const INVITE_REFUSED: WebFailure = {
  code: "accept_refused",
  message: "That invitation can't be joined: it was joined already, revoked or ran out.",
  fix: "Ask whoever invited you to send a new one.",
};

const teamOf = (body: unknown): string | null => {
  const team = typeof body === "object" && body !== null ? (body as { team?: unknown }).team : undefined;
  const id = typeof team === "object" && team !== null ? (team as { id?: unknown }).id : undefined;
  return typeof id === "string" && id !== "" ? id : null;
};

// The gate (sign-in, invitations, no team) loads only when it is shown: a signed-in person's first chat never draws it.
const show = async (view: GateView) => {
  // Its title and the box's line are medium weight: with no chat to make room for, those faces load now, rather than
  // the browser bolding Regular (smeared stems) on the first page a new person sees. The app's later call does nothing.
  addLaterFonts("block");
  const { Gate } = await import("./Gate");
  gate ??= createRoot(element);
  gate.render(
    <StrictMode>
      <UiProvider>
        <Gate
          view={view}
          actions={{
            ended: endedEmail(window.localStorage),
            signIn: () => window.location.assign(signInPath(here(), false, endedEmail(window.localStorage))),
            signUp: () => window.location.assign(signInPath(here(), true)),
            retry: () => void boot(),
            join: async (invitation): Promise<WebFailure | null> => {
              const out = await webCall(window.fetch.bind(window), "POST", "/web/accept", { json: { accept: invitation.accept } });
              if (out.ok) {
                joinedTeam = teamOf(out.body) ?? joinedTeam;
                return null;
              }
              if (out.signedOut === true) {
                // An older cloud refuses an invitation that was revoked, used or ran out with a 401 too: still signed
                // in, that's what it was, said in the box rather than a sign-in page with no word why (teams S1).
                const still = await readSession(window.fetch.bind(window));
                if (still.ok) return INVITE_REFUSED;
                window.location.assign(signInPath(here()));
                return null;
              }
              return out.failure;
            },
            later: () => {
              answered = true;
              void boot();
            },
            makeTeam: async (): Promise<WebFailure | null> => {
              const out = await webCall(window.fetch.bind(window), "POST", "/web/team", { json: {} });
              if (out.ok) joinedTeam = teamOf(out.body) ?? joinedTeam;
              if (!out.ok && out.signedOut === true) {
                window.location.assign(signInPath(here()));
                return null;
              }
              // Made now, or by an earlier press whose team wasn't listed yet: open it once the session lists it.
              if (!out.ok && out.failure.code !== "already_own") return out.failure;
              const listed = await untilListed(() => readSession(window.fetch.bind(window)), (ms) => new Promise((r) => setTimeout(r, ms)));
              if (listed === "signed_out") {
                window.location.assign(signInPath(here()));
                return null;
              }
              if (listed === "not_yet") return NOT_LISTED_YET;
              void boot();
              return null;
            },
            signOut: () => {
              clearWebCache(window.localStorage);
              // Signed out on purpose: the welcome page says Sign in, not that a session ended, and names nobody.
              clearEnded(window.localStorage);
              void webCall(window.fetch.bind(window), "POST", "/web/sign-out").then(() => window.location.assign("/"));
            },
            accountPreview: async () => (await import("./account")).readAccount(window.fetch.bind(window)),
            deleteAccount: async (email) => (await import("./account")).deleteWebAccount(window.fetch.bind(window), email),
            deleted: () => {
              clearWebCache(window.localStorage);
              window.location.assign("/");
            },
          }}
        />
      </UiProvider>
    </StrictMode>,
  );
};

const start = async (session: WebSession) => {
  gate?.unmount();
  gate = null;
  // Signed in already when the site's Sign up or Sign in opened this: the app, and the door leaves the address.
  const { door, rest } = doorOf(here());
  if (door !== null) window.history.replaceState(window.history.state, "", rest);
  // The tab names where you are (ui/lib/tabTitle), as the desktop's window doesn't.
  followTabTitle();
  const { api, hubs } = createWebShell(session, browserDeps(VERSION));
  Object.defineProperty(window, "fleetd", { value: api, configurable: false, writable: false });
  // The account the next page opens from at once (cache.ts), now the cache is this account's (createWebShell).
  keepSession(window.localStorage, session);
  followBrowser(hubs, window);
  // GitHub's trip back (`?github=…`): read before the app starts, the address cleaned whichever screen it came back to.
  takeGithubReturn();
  const hubIds = teamHubIds(session.teams.map((t) => t.id));
  // A team the address names (the one picked at sign-in, Stripe's way back): its hub opens, on the screen asked for.
  const named = teamFromAddress(window.location, hubIds);
  if (named !== null) window.history.replaceState(window.history.state, "", `${window.location.pathname}${named.search}${named.hash}`);
  const joined = joinedTeam === null ? undefined : hubIds.get(joinedTeam);
  if (joined !== undefined) window.location.hash = toHash(startScreen(joined));
  // The desktop's renderer, as it starts in the app: it reads window.fleetd as its modules load.
  await import("../renderer/src/main");
  // Removed from a team since the last sign-in, and no gate said so: one plain line, once.
  const line = removed.app();
  if (line !== undefined) toast({ title: line, key: "removed" });
  keepShell();
};

/**
 * The service worker (public/sw.js) that serves this page's own files from the browser on the next load: asked for
 * once the page has loaded, so it never shares the first one. Built pages only (the dev server's files change).
 */
const keepShell = () => {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;
  const register = () => void navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch(() => undefined);
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
};

/** Set before a reload that must read the session before it starts (afterKeptStart said `fresh`): the removals it read. */
const FRESH = "fleetd.web.fresh";
/** The removals the reload carried over (the cloud said them to the kept start's read), for boot's gate. */
let carried: string[] = [];

/**
 * A page opened again starts at once from the account this browser kept (cache.ts): the app shows the kept bot list
 * and chats, marked offline, while its sockets connect, and offline it opens all the same. The session is read behind
 * it; when it says something a gate must (signed out, another account, invitations, a removal), the page starts again
 * from the session.
 */
const bootKept = (): boolean => {
  const mark = window.sessionStorage.getItem(FRESH);
  const fresh = mark !== null;
  carried = carriedRemovals(mark);
  window.sessionStorage.removeItem(FRESH);
  const kept = fresh ? null : keptSession(window.localStorage);
  if (kept === null) return false;
  void start({ email: kept.email, teams: kept.teams, invitations: [], removed: [] });
  void readSession(window.fetch.bind(window)).then((read) => {
    const next = afterKeptStart(kept, read);
    if (next === "keep" && read.ok) keepSession(window.localStorage, read.session);
    else if (next === "fresh") {
      if (!read.ok && read.signedOut === true) clearWebCache(window.localStorage);
      window.sessionStorage.setItem(FRESH, freshMark(read));
      window.location.reload();
    }
  });
  return true;
};

/** Delete account came here (shell.ts DELETED_PARAM): said once, and the word leaves the address. */
const justDeleted = (): boolean => {
  const query = new URLSearchParams(window.location.search);
  if (query.get(DELETED_PARAM) !== "1") return false;
  query.delete(DELETED_PARAM);
  const left = query.toString();
  window.history.replaceState(null, "", `${window.location.pathname}${left === "" ? "" : `?${left}`}${window.location.hash}`);
  return true;
};

const boot = async () => {
  const read = await readSession(window.fetch.bind(window));
  if (!read.ok) {
    // Signed out: what the last account's teams left in this browser goes too.
    if (read.signedOut === true) clearWebCache(window.localStorage);
    // Come by the site's Sign up or Sign in: straight on to WorkOS's form for it, not a welcome that asks again. Replaced,
    // so Back from that form goes back to the site, not here and forward again; the way back after it has no door.
    const { door, rest } = doorOf(here());
    if (read.signedOut === true && door !== null) {
      window.location.replace(door === "sign-up" ? signInPath(rest, true) : signInPath(rest, false, endedEmail(window.localStorage)));
      return;
    }
    void show(read.signedOut === true ? { at: "signed-out", ...(justDeleted() ? { deleted: true as const } : {}) } : { at: "failed", failure: read.failure });
    return;
  }
  const session = withCarried(read.session, carried);
  carried = [];
  const said = removed.read(session);
  const line = said === undefined ? {} : { removed: said };
  if (session.invitations.length > 0 && !answered) void show({ at: "invited", email: session.email, invitations: session.invitations, ...line });
  else if (session.teams.length === 0) void show({ at: "no-team", email: session.email, ...line });
  else return start(session);
  removed.shown();
};

if (!bootKept()) void boot();

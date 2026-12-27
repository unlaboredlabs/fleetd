// The web app's thin entry (index.html): decides whether to show the gate (Gate.tsx) or boot the signed-in app
// (start.ts + desktop renderer), without pulling React, UI overlays, icons, or the web shell into the common chunk.
import "../renderer/ui/tokens.css";
import "../renderer/ui/base.css";
import "../renderer/src/styles.css";
import { followNewBuild } from "./build";
import { claimKept, clearAccount, clearSignedOut, keepSession, keptSession, lost, readIndex } from "./cache";
import { clearEnded, endedEmail } from "./ended";
import { DELETED_PARAM, followFreshBuild } from "./fresh";
import type { GateView } from "./Gate";
import { followTouch } from "./touch";
import { afterKeptStart, carriedRemovals, doorOf, freshMark, markOf, nextDue, NOT_LISTED_YET, readSession, removedNotice, renewPath, signInPath, untilListed, webCall, withCarried, type WebFailure, type WebSession } from "./session";

// Apply saved/system theme immediately so the first paint is already themed without importing React's ThemeProvider.
const applyInitialTheme = (): void => {
  let mode: string | null = null;
  try {
    mode = window.localStorage.getItem("fleetd.theme");
  } catch {
    // Ignore restricted storage.
  }
  const dark = mode === "dark" || (mode !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset["theme"] = dark ? "dark" : "light";
};

document.documentElement.dataset["shell"] = "web";
applyInitialTheme();
followTouch();

followFreshBuild(window);
followNewBuild(window, {
  own: document.querySelector('script[type="module"][src^="/assets/"]')?.getAttribute("src") ?? null,
  ownBuild: document.querySelector('meta[name="fleetd-build"]')?.getAttribute("content") ?? null,
  fetch: (url, init) => window.fetch(url, init),
  go: (url) => window.location.replace(url),
  holding: () => (globalThis as { fleetdHeldOnReload?: () => boolean }).fleetdHeldOnReload?.() ?? false,
});

const element = document.getElementById("root");
if (element === null) throw new Error("index.html has no #root");
let unmountGate: (() => void) | null = null;

const here = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;
/** The invitations were answered (Join or Not now) in this tab: they're asked again at the next sign-in, not now. */
let answered = false;
/** Not now, to these workspaces whose company sign-in is due again: asked again when the page next loads. */
const renewLater = new Set<string>();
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
  const { renderGate } = await import("./Gate");
  unmountGate = renderGate(element, view, {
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
    renew: (team) => window.location.assign(renewPath(team.id, here())),
    renewLater: (team) => {
      renewLater.add(team.id);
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
      clearAccount(window.localStorage);
      // Signed out on purpose: the welcome page says Sign in, not that a session ended, and names nobody.
      clearEnded(window.localStorage);
      void webCall(window.fetch.bind(window), "POST", "/web/sign-out").then(() => window.location.assign("/"));
    },
    accountPreview: async () => (await import("./account")).readAccount(window.fetch.bind(window)),
    deleteAccount: async (email) => (await import("./account")).deleteWebAccount(window.fetch.bind(window), email),
    deleted: () => {
      clearAccount(window.localStorage);
      window.location.assign("/");
    },
  });
};

const start = async (session: WebSession) => {
  unmountGate?.();
  unmountGate = null;
  const { startSignedIn } = await import("./start");
  await startSignedIn(session, { joinedTeam, removedToast: () => removed.app() });
};

/** What this browser kept, for whoever the session says is signed in (cache.ts). */
const claim = async (session: WebSession) => {
  if (session.renew !== undefined) await (await import("./aside")).setAside(window.localStorage, session.email, session.renew.map((t) => t.id));
  const teams = session.teams.map((t) => t.id);
  const kept = readIndex(window.localStorage);
  if (kept?.owner === session.email && lost(kept, teams)) await moveKept();
  claimKept(window.localStorage, session.email, teams);
};

/** Before the caches go, the messages an older build kept in them: first of all, so none is lost. */
const moveKept = async () => {
  const kept = readIndex(window.localStorage);
  if (kept !== null && kept.teams.length > 0) await (await import("./aside")).moveSends(window.localStorage, kept.owner, kept.teams);
};

/** The page found itself signed out: the kept chats go, what waits for the account stays (cache.ts). */
const endKept = async () => {
  await moveKept();
  clearSignedOut(window.localStorage);
};

/** Set before a reload that must read the session before it starts (afterKeptStart said `fresh`): the removals it read. */
const FRESH = "fleetd.web.fresh";
/** The removals the reload carried over (the cloud said them to the kept start's read), for boot's gate. */
let carried: string[] = [];

/**
 * A page opened again starts at once from the account this browser kept (cache.ts): the app shows the kept bot list
 * and chats, marked offline, while its sockets connect, and offline it opens all the same. Only while the browser
 * still carries the sign-in the account was kept under (its cookie's word): one that ran out or was replaced while no
 * page was open reads the session first, online or off. The session is read behind it; when it says something a gate
 * must (signed out, another account, invitations, a removal), the page starts again from the session.
 */
const bootKept = (): boolean => {
  const mark = window.sessionStorage.getItem(FRESH);
  const fresh = mark !== null;
  carried = carriedRemovals(mark);
  window.sessionStorage.removeItem(FRESH);
  const kept = fresh ? null : keptSession(window.localStorage, markOf(document.cookie));
  if (kept === null) return false;
  void start({ email: kept.email, teams: kept.teams, invitations: [], removed: [], mark: kept.mark });
  void readSession(window.fetch.bind(window)).then(async (read) => {
    const next = afterKeptStart(kept, read);
    if (next === "keep" && read.ok) keepSession(window.localStorage, read.session);
    else if (next === "fresh") {
      // Before the page starts again: signed out, the kept chats go; another account's session, or a workspace gone
      // from this one, and all that was kept goes, so no later page starts from it either.
      if (read.ok) await claim(read.session);
      else await endKept();
      window.sessionStorage.setItem(FRESH, freshMark(read));
      window.location.reload();
    }
  });
  return true;
};

/** Delete account came here (fresh.ts DELETED_PARAM): said once, and the word leaves the address. */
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
    if (read.signedOut === true) await endKept();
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
  // Whoever is signed in now, a gate may come first: what anyone else kept here is gone before it shows.
  await claim(read.session);
  const session = withCarried(read.session, carried);
  carried = [];
  const said = removed.read(session);
  const due = nextDue(session, renewLater);
  const line = said === undefined ? {} : { removed: said };
  if (session.invitations.length > 0 && !answered) void show({ at: "invited", email: session.email, invitations: session.invitations, ...line });
  else if (due !== undefined) return void show({ at: "renew", ...due });
  else if (session.teams.length === 0) void show({ at: "no-team", email: session.email, ...line });
  else return start(session);
  removed.shown();
};

if (!bootKept()) void boot();

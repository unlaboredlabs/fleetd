// The web app's first script (index.html, ahead of the entry, which waits on its imports): which of the page's two
// first loads to fetch. The signed-in one (the app and its first chat) and the signed-out one (the gate: sign-in,
// invitations, no team) each wait in a <template> (scripts/preloadChunks.ts), inert until added here. With an account
// kept in this browser (cache.ts), the app starts at once (main.tsx), so its files come now. Else the session's read
// starts here, the one index.html preloaded, and its answer picks: session.ts's first read takes that same answer, so
// the page asks once. A phone on a slow line no longer downloads the whole app to show Sign in, and a signed-in
// person's app comes in the same wave as the entry's own files, which share the line with it anyway.
// Signed in, it also opens the first team's socket, which fleetd cloud signs in by the cookie and answers with `ready`
// and the snapshot at once: the app's hub takes it (hub.ts takeEarlySocket) with what it heard meanwhile, rather than
// dialling only once its script has come and run, a round trip or three later on a slow line.
// No imports: it runs alone, before anything of the entry has come.

/** cache.ts's SESSION_KEY: an account kept in this browser (first.test.ts keeps them equal). */
export const KEPT_SESSION_KEY = "fleetd.web.cache.session";
export const SIGNED_IN = "fleetd-signed-in";
export const SIGNED_OUT = "fleetd-signed-out";

/** A team's socket opened here, and what it heard until the app's hub took it. */
export interface EarlySocket {
  readonly url: string;
  readonly socket: WebSocket;
  readonly heard: Array<string | ArrayBuffer>;
  opened: boolean;
  closed: { readonly code: number; readonly reason: string } | null;
}

/** Not taken in this long (the app never started, or dials elsewhere): let go. */
export const EARLY_SOCKET_MS = 30_000;

declare global {
  interface Window {
    /** The session's read started here, for session.ts's first read; null once that read began without it. */
    fleetdSession?: Promise<Response> | null;
    /** The first team's socket, until the app's hub takes it or it is let go. */
    fleetdSocket?: EarlySocket | null;
  }
}

/** A team's socket address on this page's origin: shell.ts's socketUrl (first.test.ts keeps them equal). */
export const earlySocketUrl = (origin: string, teamId: string): string => `${origin.replace(/^http/u, "ws")}/t/${encodeURIComponent(teamId)}/app`;

/** The first team's id a session's answer or the kept account names, or null. */
export const firstTeam = (body: unknown): string | null => {
  const teams = typeof body === "object" && body !== null ? (body as { teams?: unknown }).teams : undefined;
  const id = Array.isArray(teams) ? (teams[0] as { id?: unknown } | undefined)?.id : undefined;
  return typeof id === "string" && id !== "" ? id : null;
};

const openSocket = (teamId: string | null): void => {
  if (teamId === null || window.fleetdSocket !== undefined || typeof WebSocket === "undefined") return;
  let socket: WebSocket;
  const url = earlySocketUrl(window.location.origin, teamId);
  try {
    socket = new WebSocket(url);
  } catch {
    return;
  }
  socket.binaryType = "arraybuffer";
  const early: EarlySocket = { url, socket, heard: [], opened: false, closed: null };
  socket.onopen = () => (early.opened = true);
  socket.onmessage = (e: MessageEvent) => void early.heard.push(e.data as string | ArrayBuffer);
  socket.onclose = (e: CloseEvent) => (early.closed = { code: e.code, reason: e.reason });
  window.fleetdSocket = early;
  setTimeout(() => {
    if (window.fleetdSocket !== early) return;
    window.fleetdSocket = null;
    socket.close();
  }, EARLY_SOCKET_MS);
};

/** Whether a session's answer opens the app: signed in, a team, no invitation to answer first (main.tsx's boot). */
export const opensApp = (status: number, body: unknown): boolean => {
  if (status !== 200 || typeof body !== "object" || body === null) return false;
  const { teams, invitations } = body as { teams?: unknown; invitations?: unknown };
  return Array.isArray(teams) && teams.length > 0 && !(Array.isArray(invitations) && invitations.length > 0);
};

const add = (id: string): void => {
  const set = document.getElementById(id);
  if (set instanceof HTMLTemplateElement) document.head.append(set.content.cloneNode(true));
};

/** The account kept in this browser (cache.ts keepSession), or null. */
const kept = (): unknown => {
  try {
    const raw = window.localStorage.getItem(KEPT_SESSION_KEY);
    return raw === null ? null : (JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
};

const run = (): void => {
  const account = kept();
  if (account !== null) {
    add(SIGNED_IN);
    return openSocket(firstTeam(account));
  }
  // The page's own read began first (this script came late): it is the one that asks.
  if (window.fleetdSession !== undefined) return;
  // As session.ts's webCall asks (its time limit too), so the preload's answer is the one taken.
  const read = window.fetch("/web/session", { method: "GET", credentials: "same-origin", redirect: "error", headers: { "x-fleetd-web": "1" }, signal: AbortSignal.timeout(20_000) });
  window.fleetdSession = read;
  read.then(
    async (response) => {
      const body: unknown = response.status === 200 ? await response.clone().json().catch(() => null) : null;
      const app = opensApp(response.status, body);
      add(app ? SIGNED_IN : SIGNED_OUT);
      if (app) openSocket(firstTeam(body));
    },
    () => add(SIGNED_OUT),
  );
};

// Tests import this file for its parts; the page runs it.
if (typeof document !== "undefined" && document.getElementById(SIGNED_IN) !== null) run();

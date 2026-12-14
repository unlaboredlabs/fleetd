// Connecting a self-hosted workspace to GitHub in one trip to github.com: the workspace's own App is made from a
// manifest, installed on the repositories the person picks, and the person signed in to it, all in one browser tab.
// GitHub chains it: the manifest's form comes back to `/created` with the App's code; the hub trades it for the App
// (github_app_create) and the tab goes on to the App's install page; the App asks its installer to sign in at once
// (`request_oauth_on_install`), so the install comes back to `/github/callback` with a sign-in code, which the hub
// trades for the person's account (github_connect). A trip that starts with the App already made starts at its install
// page, or at its sign-in when it is installed already.
//
// Shared by the desktop app (main/github.ts, on node:http) and `fleetd init` (fleetd/src/cli/github_app.ts, on
// Bun.serve): each serves `handle`'s answers on a loopback port and calls the hub its own way. Only Web Crypto here,
// so it runs in both.
import type { GithubAccount, GithubApp } from "./contracts/contracts.ts";

/** How long the whole trip may take: reading GitHub's pages, picking repositories, an organization's sign-in. */
export const TRIP_MS = 30 * 60_000;

/** Where the App's people sign in, on the trip's own port (the manifest names it, and the port-less one). */
export const CALLBACK_PATH = "/github/callback";

/** How a trip ends. Each but `ok` is one plain line for the person, with Try again. */
export type TripEnd =
  | { kind: "ok"; me: GithubAccount; app?: GithubApp }
  | { kind: "cancelled" | "taken" | "approval" | "timeout" | "failed"; line: string };

/** A call to the hub that failed, in the hub's own words. */
export type TripFail = { ok: false; message: string };

/** What the trip asks the hub. */
export type TripCalls = {
  /** github_app_manifest: GitHub's form for the App, and the name it took. */
  manifest(input: { name: string; organization?: string; redirect: string; callback: string }): Promise<{ ok: true; postTo: string; manifest: string } | TripFail>;
  /** github_app_create: the App, from the manifest's code. */
  create(code: string): Promise<{ ok: true; app: GithubApp; installUrl: string } | TripFail>;
  /** github_connect: the person's account, from a sign-in's code. */
  connect(code: string, verifier: string | undefined, redirectUri: string): Promise<{ ok: true; me: GithubAccount } | TripFail>;
};

/** Where a trip starts: making the App, or installing the one made, or signing in to the one installed. */
export type TripStart =
  | { at: "create"; name: string; organization?: string }
  | { at: "install"; installUrl: string; authorizeUrl: string; clientId: string }
  | { at: "sign-in"; authorizeUrl: string; clientId: string };

/** What the loopback server answers: a page, or GitHub's next page. */
export type TripReply = { status: number; html: string } | { redirect: string };

/** The plain lines a trip ends with. */
export const TRIP_LINES = {
  cancelled: "GitHub was cancelled before it finished.",
  taken: "GitHub already has an App with that name.",
  approval: "An owner of the organization has to approve fleetd on GitHub first.",
  timeout: "GitHub didn't finish in time.",
  denied: "The sign-in was cancelled on GitHub.",
} as const;

const escape = (text: string): string => text.replace(/[&<>"']/gu, (c) => `&#${String(c.charCodeAt(0))};`);

const page = (body: string): string =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>fleetd</title>` +
  `<body style="margin:0;height:90vh;display:grid;place-items:center;font:14px/1.5 system-ui,sans-serif;color:#444;background:#fafafa">` +
  `${body}</body>`;

/** The page the browser lands on: plain, and pointing back to fleetd. */
export const tripLanding = (title: string, line: string): string =>
  page(
    `<main style="max-width:28rem;padding:0 1.5rem"><p style="margin:0 0 .25rem;font-weight:600;color:#111">${escape(title)}</p>` +
      `<p style="margin:0">${escape(line)}</p></main>`,
  );

/** The page the browser opens first: it posts the manifest to GitHub at once, with a button in case scripts are off. */
export const postPage = (postTo: string, state: string, manifest: string): string =>
  page(
    `<form id="f" method="post" action="${escape(`${postTo}?state=${encodeURIComponent(state)}`)}" style="max-width:28rem;padding:0 1.5rem">` +
      `<input type="hidden" name="manifest" value="${escape(manifest)}">` +
      `<p style="margin:0 0 .5rem">Taking you to GitHub…</p><button>Continue to GitHub</button></form>` +
      `<script>document.getElementById("f").submit()</script>`,
  );

const base64url = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
};

/** A random value for a state or a verifier: `bytes` bytes, base64url. */
export const randomText = (bytes = 32): string => base64url(globalThis.crypto.getRandomValues(new Uint8Array(bytes)));

/** A PKCE pair (RFC 7636, S256): a 43-character verifier and its challenge. */
export const pkcePair = async (): Promise<{ verifier: string; challenge: string }> => {
  const verifier = randomText(32);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
};

/** GitHub's sign-in for the App, with PKCE and the loopback redirect. */
export const signInUrl = (p: { authorizeUrl: string; clientId: string; redirect: string; challenge: string; state: string }): string => {
  const q = new URLSearchParams({
    client_id: p.clientId,
    redirect_uri: p.redirect,
    state: p.state,
    code_challenge: p.challenge,
    code_challenge_method: "S256",
  });
  return `${p.authorizeUrl}?${q.toString()}`;
};

/** `url` with `state` added to its query. */
const withState = (url: string, state: string): string => `${url}${url.includes("?") ? "&" : "?"}state=${encodeURIComponent(state)}`;

/** Whether the hub's words for a failed create say GitHub has the name already. */
const sayTaken = (message: string): boolean => /\b(name|slug)\b.*\b(taken|already|exists|in use)\b/iu.test(message);

/** One trip: its first page, and the answer to each request on its loopback port. `done` hears how it ended, once. */
export type Trip = {
  /** The page to open in the browser: the trip's own loopback root. */
  readonly url: string;
  /** `url` as the request named it, with the host of its Host header: only the trip's own address is answered. */
  readonly handle: (method: string, url: URL) => Promise<TripReply>;
  /** Ends it from outside (Cancel, a timeout). */
  readonly end: (end: TripEnd) => void;
};

/**
 * A trip on `base` (`http://127.0.0.1:<port>`), or how it ended before it began. A trip that makes the App asks the hub
 * for its manifest first, so the first page posts at once.
 *
 * A sign-in code counts only with a state of this trip's: GitHub's own sign-in after the install with the trip's state,
 * or fleetd's sign-in with its PKCE verifier. One without (GitHub may not pass the install's state on) goes through
 * fleetd's sign-in, which GitHub answers at once for an account that just allowed the App.
 */
export async function githubTrip(opts: {
  base: string;
  start: TripStart;
  calls: TripCalls;
  done: (end: TripEnd) => void;
}): Promise<Trip | TripEnd> {
  const { base, calls } = opts;
  const callback = `${base}${CALLBACK_PATH}`;
  // The names a browser on this computer reaches the port by. A page of another site whose name was pointed at
  // 127.0.0.1 (DNS rebinding) reaches it too, under that site's name, and could read the first page: the trip's state.
  const hosts = [new URL(base).host, `localhost:${new URL(base).port}`];
  const state = randomText(16);
  let ended = false;
  let app: GithubApp | undefined;
  /** The sign-in fleetd opened itself, with its own state and verifier; GitHub's after an install has neither. */
  let signIn: { state: string; verifier: string } | undefined;
  let signInStart: { authorizeUrl: string; clientId: string } | undefined =
    opts.start.at === "create" ? undefined : { authorizeUrl: opts.start.authorizeUrl, clientId: opts.start.clientId };
  let first: TripReply;
  const end = (e: TripEnd): void => {
    if (ended) return;
    ended = true;
    opts.done(e);
  };
  const finish = (e: TripEnd, title: string, line: string): TripReply => {
    end(e);
    return { status: 200, html: tripLanding(title, line) };
  };
  const back = (line: string) => `${line} Go back to fleetd to try again.`;
  const openSignIn = async (): Promise<TripReply> => {
    if (signInStart === undefined) return finish({ kind: "failed", line: "GitHub didn't say who signed in." }, "Not connected", back("GitHub didn't say who signed in."));
    const { verifier, challenge } = await pkcePair();
    signIn = { state: randomText(16), verifier };
    return { redirect: signInUrl({ ...signInStart, redirect: callback, challenge, state: signIn.state }) };
  };

  if (opts.start.at === "create") {
    const made = await calls.manifest({
      name: opts.start.name,
      ...(opts.start.organization === undefined ? {} : { organization: opts.start.organization }),
      redirect: `${base}/created`,
      callback,
    });
    if (!made.ok) return { kind: sayTaken(made.message) ? "taken" : "failed", line: sayTaken(made.message) ? TRIP_LINES.taken : made.message };
    first = { status: 200, html: postPage(made.postTo, state, made.manifest) };
  } else if (opts.start.at === "install") {
    first = { redirect: withState(opts.start.installUrl, state) };
  } else {
    first = { status: 302, html: "" };
  }

  const handle = async (method: string, url: URL): Promise<TripReply> => {
    if (method !== "GET" || ended || !hosts.includes(url.host)) return { status: 404, html: tripLanding("Nothing here", "This address is fleetd's, for GitHub's answer only.") };
    if (url.pathname === "/") return opts.start.at === "sign-in" ? openSignIn() : first;
    if (url.pathname === "/created") {
      if (url.searchParams.get("state") !== state) return { status: 400, html: tripLanding("This isn't fleetd's page", "Go back to fleetd and press Connect GitHub again.") };
      const code = url.searchParams.get("code");
      if (code === null || code === "") return finish({ kind: "failed", line: "GitHub sent no App back." }, "Not connected", back("GitHub sent no App back."));
      const made = await calls.create(code);
      if (!made.ok) {
        const taken = sayTaken(made.message);
        const line = taken ? TRIP_LINES.taken : made.message;
        return finish({ kind: taken ? "taken" : "failed", line }, "Not connected", back(line));
      }
      app = made.app;
      signInStart = { authorizeUrl: authorizeOf(app), clientId: app.clientId };
      return { redirect: withState(made.installUrl, state) };
    }
    if (url.pathname === CALLBACK_PATH) {
      const q = url.searchParams;
      const error = q.get("error");
      if (error !== null) {
        const line = error === "access_denied" ? TRIP_LINES.denied : `GitHub answered ${error}.`;
        return finish({ kind: error === "access_denied" ? "cancelled" : "failed", line }, "Not connected", back(line));
      }
      const code = q.get("code");
      const theirs = q.get("state");
      const mine = signIn !== undefined && theirs === signIn.state;
      // An organization's member asked its owners to install it: nothing more happens until one approves.
      if (q.get("setup_action") === "request" && (code === null || code === "")) {
        return finish({ kind: "approval", line: TRIP_LINES.approval }, "Waiting for approval", `${TRIP_LINES.approval} Once they have, connect GitHub again in fleetd.`);
      }
      if (code === null || code === "" || (!mine && theirs !== state)) {
        // Not a code of this trip's: fleetd's own sign-in, once.
        if (signIn !== undefined) {
          return finish({ kind: "failed", line: "GitHub's sign-in didn't come back." }, "Not connected", back("GitHub's sign-in didn't come back."));
        }
        return openSignIn();
      }
      const linked = await calls.connect(code, mine ? signIn?.verifier : undefined, callback);
      if (!linked.ok) return finish({ kind: "failed", line: linked.message }, "Not connected", back(linked.message));
      if (q.get("setup_action") === "request") {
        return finish({ kind: "approval", line: TRIP_LINES.approval }, "Waiting for approval", `${TRIP_LINES.approval} Once they have, connect GitHub again in fleetd.`);
      }
      return finish({ kind: "ok", me: linked.me, ...(app === undefined ? {} : { app }) }, "GitHub is connected", "You can close this tab and go back to fleetd.");
    }
    return { status: 404, html: tripLanding("Nothing here", "This address is fleetd's, for GitHub's answer only.") };
  };
  return { url: `${base}/`, handle, end };
}

/** GitHub's sign-in page, beside the App's own page (`https://github.com/apps/<slug>`). */
const authorizeOf = (app: GithubApp): string => `${new URL(app.htmlUrl).origin}/login/oauth/authorize`;

/** The first page of a trip for a workspace whose App is `app` (none yet: make it) and whose caller is `me`. */
export function tripStart(
  got: { app?: GithubApp; authorizeUrl: string; me?: GithubAccount },
  create: { name: string; organization?: string },
): TripStart | "done" {
  if (got.app === undefined) return { at: "create", ...create };
  if ((got.app.installations ?? []).length === 0) {
    return { at: "install", installUrl: `${got.app.htmlUrl}/installations/new`, authorizeUrl: got.authorizeUrl, clientId: got.app.clientId };
  }
  if (got.me === undefined || got.me.lapsed === true) return { at: "sign-in", authorizeUrl: got.authorizeUrl, clientId: got.app.clientId };
  return "done";
}

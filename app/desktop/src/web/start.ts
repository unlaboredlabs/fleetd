// The signed-in web app's boot: builds `window.fleetd` (shell.ts), keeps the session, restores routes, then loads the
// desktop's own renderer. Loaded only when signed in (never on the signed-out sign-in page) and preloaded in the
// signed-in <template> alongside the renderer so everything arrives in one wave.
import { followTabTitle } from "../renderer/ui/lib/tabTitle";
import { toast } from "../renderer/ui/primitives/Toast";
import { readReturn, startScreen, takeGithubReturn } from "../renderer/screens/start/kept";
import { toHash } from "../renderer/screens/shell/routes";
import { onTouch } from "../renderer/ui/lib/touch";
import { browserDeps } from "./browser";
import { keepSession } from "./cache";
import { createWebShell, followBrowser } from "./shell";
import { doorOf, teamFromAddress, teamHubIds, type WebSession } from "./session";

/** The build's version (VITE_FLEETD_VERSION, the commit), for an error card's Copy details. */
const VERSION = (import.meta.env["VITE_FLEETD_VERSION"] as string | undefined) ?? "web";

const here = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;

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

export interface StartOptions {
  readonly joinedTeam: string | null;
  readonly removedToast: () => string | undefined;
}

export const startSignedIn = async (session: WebSession, options: StartOptions): Promise<void> => {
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
  const joined = options.joinedTeam === null ? undefined : hubIds.get(options.joinedTeam);
  if (joined !== undefined) window.location.hash = toHash(startScreen(joined));
  // The desktop's renderer, as it starts in the app: it reads window.fleetd as its modules load.
  await import("../renderer/src/main");
  // Removed from a team since the last sign-in, and no gate said so: one plain line, once.
  const line = options.removedToast();
  if (line !== undefined) toast({ title: line, key: "removed" });
  if (readReturn() !== null) void import("../renderer/screens/github/stray").then((m) => m.tellGithubReturn());
  if (onTouch()) void import("./back").then((m) => (m.backCloses(), m.tapCloses()));
  keepShell();
};

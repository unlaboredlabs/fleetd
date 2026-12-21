// A page left open learns that the cloud serves a newer build and switches to it by itself, with no banner: it asks
// for index.html now and then (past the service worker, which leaves a page's own fetch to the network) and compares
// the build it names with its own. It also listens for the service worker's background refresh notice, so a page
// opened from the offline shell learns of a newer build without making a duplicate boot fetch. Once a newer build is
// known, the page loads again, `fresh` (so no worker serves it an older index), once its tab is hidden, or at once on
// the person's next move to another screen. Only newer: an index from a server still on an older build (a deploy
// rolling out, a cloud whose newest page is waiting on its pin) never takes a page back to it. A build names itself by
// its stamp (`<meta name="fleetd-build" content="<at>.<commit>">`, FLEETD_WEB_BUILD at its build: vite.web.config.ts),
// the commit's time first; a build with none (a local one) by the script it starts from, named by content, which
// counts as older than any stamped one.
// Never in sight otherwise (people read long chats and watch screens without a key or pointer), never offline (the new
// build's page couldn't load), and never while a field holds words they typed in this load, a dialog is open, or a
// draft holds files (only a draft's words outlive a reload).
import { FRESH_LOAD } from "./fresh";

/** How often an open page asks which build is current. */
export const CHECK_EVERY_MS = 5 * 60_000;
/** The least time between two asks on coming back (focus, shown, online). */
export const CHECK_GAP_MS = 60_000;
/** Once a newer build is waiting on typing/dialog/files, how often the page re-checks whether it may switch. */
const RETRY_SWITCH_MS = 60_000;
/** After a move to another screen: its screen drawn before the fields are looked at. */
const DRAWN_MS = 250;
const EDITABLE = 'textarea, [contenteditable]:not([contenteditable="false"]), input:not([type="button"], [type="checkbox"], [type="color"], [type="file"], [type="hidden"], [type="image"], [type="radio"], [type="range"], [type="reset"], [type="submit"])';

/** The script an index.html starts from, its build's entry, or null (the dev server's index names none). */
export const entryOf = (html: string): string | null => /<script\b[^>]*\ssrc="(\/assets\/[^"]+\.js)"/.exec(html)?.[1] ?? null;

/** A build's stamp, `<at>.<commit>`: the commit's time in seconds since the epoch, then the commit. */
const STAMP = /^(\d{1,12})\.([0-9a-f]{40})$/u;
/** The stamp an index.html names (vite.web.config.ts), or null for a build without one. */
export const buildOf = (html: string): string | null => {
  const stamp = /<meta\b[^>]*\bname="fleetd-build"[^>]*\bcontent="([^"]*)"/u.exec(html)?.[1] ?? null;
  return stamp !== null && STAMP.test(stamp) ? stamp : null;
};

export interface Build {
  /** Its entry script (entryOf). */
  readonly entry: string;
  /** Its stamp (buildOf), or null. */
  readonly stamp: string | null;
}

/**
 * Whether `served` is newer than `own`: by their stamps' times (then commits, so two of one second still have an
 * order); a stamped build is newer than an unstamped one; two unstamped ones are told apart by their entries only, as
 * before stamps, so one that differs counts as newer.
 */
export const isNewerBuild = (served: Build, own: Build): boolean => {
  if (served.entry === own.entry) return false;
  const a = served.stamp === null ? null : STAMP.exec(served.stamp);
  const b = own.stamp === null ? null : STAMP.exec(own.stamp);
  if (a === null) return b === null;
  if (b === null) return true;
  const [at, mine] = [Number(a[1]), Number(b[1])];
  return at !== mine ? at > mine : (a[2] ?? "") > (b[2] ?? "");
};

export interface NewBuildDeps {
  /** The entry this page started from (`entryOf` its own index); null, it isn't a built page and nothing runs. */
  readonly own: string | null;
  /** This page's stamp (its index's `fleetd-build`), or null. */
  readonly ownBuild?: string | null;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Loads `url` in this page's place. */
  readonly go: (url: string) => void;
  /** Whether the page holds what a reload would lose and no field shows: a draft's files. */
  readonly holding: () => boolean;
}

export const followNewBuild = (page: Pick<Window, "document" | "location" | "sessionStorage" | "addEventListener">, deps: NewBuildDeps): void => {
  if (deps.own === null) return;
  const own: Build = { entry: deps.own, stamp: deps.ownBuild ?? null };
  const { document } = page;
  let newer = false;
  // This page just loaded its own index.html; don't fire a duplicate /index.html fetch during cold boot.
  let checked = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The fields typed into in this load; one gone from the page no longer counts. */
  const typed = new Set<Element>();

  const holdsWords = (el: Element) => ("value" in el ? String(el.value) : el.textContent).trim() !== "";
  const busy = () => {
    for (const el of typed) if (!el.isConnected) typed.delete(el);
    return [...typed].some(holdsWords) || document.querySelector('[role="dialog"], [role="alertdialog"]') !== null || deps.holding();
  };
  const schedule = () => {
    if (timer !== undefined) clearTimeout(timer);
    // While idle with no pending update, wake only once per CHECK_EVERY_MS (5 min) instead of polling every minute.
    const delay = newer ? RETRY_SWITCH_MS : Math.max(1_000, CHECK_EVERY_MS - (Date.now() - checked));
    timer = setTimeout(() => {
      timer = undefined;
      if (!newer && Date.now() - checked >= CHECK_EVERY_MS) void check();
      else maybe(false);
    }, delay);
  };
  const maybe = (navigated: boolean) => {
    if (!newer || !navigator.onLine || busy() || !(navigated || document.visibilityState === "hidden")) {
      schedule();
      return;
    }
    newer = false;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    const url = new URL(page.location.href);
    url.searchParams.set("fresh", "1");
    // This load is the new build's first: a chunk failing in it may still load the page again (fresh.ts).
    page.sessionStorage.removeItem(FRESH_LOAD);
    deps.go(url.toString());
  };
  const inspect = (html: string) => {
    const entry = entryOf(html);
    if (entry !== null && isNewerBuild({ entry, stamp: buildOf(html) }, own)) newer = true;
  };
  const check = async () => {
    checked = Date.now();
    try {
      const answer = await deps.fetch("/index.html", { cache: "no-store" });
      if (answer.ok) inspect(await answer.text());
    } catch {
      // Offline or a deploy's restart: asked again later.
    }
    maybe(false);
  };
  const soon = () => {
    if (!newer && Date.now() - checked >= CHECK_GAP_MS) void check();
    else maybe(false);
  };

  document.addEventListener(
    "input",
    (event) => {
      if (event.target instanceof Element && event.target.matches(EDITABLE)) typed.add(event.target);
    },
    true,
  );
  page.addEventListener("hashchange", () => void setTimeout(() => maybe(true), DRAWN_MS));
  page.addEventListener("focus", soon);
  page.addEventListener("online", soon);
  document.addEventListener("visibilitychange", () => (document.visibilityState === "visible" ? soon() : maybe(false)));
  // When the service worker serves a kept shell and refreshes a newer build in the background, learn about it directly.
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (event) => {
      const data = event.data as { t?: unknown; html?: unknown } | null;
      if (data !== null && typeof data === "object" && data.t === "fleetd-new-build" && typeof data.html === "string") {
        checked = Date.now();
        inspect(data.html);
        maybe(false);
      }
    });
  }
  schedule();
};

// The web app's service worker: a page opened again starts from this browser at once when kept (stale-while-revalidate),
// refreshing in the background and notifying open pages when a newer build arrives; an explicit browser reload still
// asks the network first (up to NETWORK_FIRST_MS) so a reload right after a deploy opens the new build. Only the app's
// own files, which name no one and hold nothing of an account:
// - /assets/*: named by their content, so a cached copy is right forever: from the cache, else the network (kept).
// - the app's page (a navigation to / or /index.html, the app routing by its hash): served from the kept shell on
//   normal opens while refreshing in the background; on explicit reloads, index.html from the network up to
//   NETWORK_FIRST_MS, falling back to the kept one when offline, on an error answer, or when the link hangs.
// Everything else goes past it untouched: any other path (the sign-in's way back, /signin/callback, and every route of
// the cloud's), the session and sign-in (/web/…), the teams' sockets, calls, reports and files (/t/…), any other origin,
// anything but a GET, and a page asked for with `fresh` (main.tsx, after a chunk of an older build failed to load).
// Signing out leaves nothing of the account here.
// A new build's index names new files; the old ones go once nothing kept names them. To retire this worker, ship a
// sw.js that unregisters itself (self.registration.unregister()): browsers check it on every load.
"use strict";

const SHELL = "fleetd-shell-v1";
const ASSETS = "fleetd-assets-v1";
const INDEX = "/index.html";
/**
 * How long an explicit browser reload waits for the network's index.html before opening the kept one. Long enough for
 * a working link to get the current build, short enough that a hung link never stalls the tab for long; normal opens
 * serve the kept shell at once and refresh in the background.
 */
const NETWORK_FIRST_MS = 3_000;
/** The paths that are the app's page; any other navigation is the cloud's (its sign-in's way back among them). */
const PAGES = new Set(["/", INDEX]);
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Unique /assets/ paths an index.html names. */
const namedIn = (html) => [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]))];

/** What a request is to this worker: "asset", "page", or null (left to the network). */
const kindOf = (request, origin) => {
  if (request.method !== "GET") return null;
  const url = new URL(request.url);
  if (url.origin !== origin) return null;
  if (url.pathname.startsWith("/assets/")) return "asset";
  if (request.mode !== "navigate" || !PAGES.has(url.pathname) || url.searchParams.has("fresh")) return null;
  return "page";
};

/** Cache open handles per CacheStorage instance so rapid /assets/* fetches avoid repeated caches.open() IPCs. */
const cacheHandles = new WeakMap();
const openCache = (caches, name) => {
  let byName = cacheHandles.get(caches);
  if (!byName) {
    byName = new Map();
    cacheHandles.set(caches, byName);
  }
  let pending = byName.get(name);
  if (!pending) {
    pending = Promise.resolve(caches.open(name)).catch((err) => {
      byName.delete(name);
      throw err;
    });
    byName.set(name, pending);
  }
  return pending;
};

const asset = async (caches, fetch, request) => {
  const cache = await openCache(caches, ASSETS);
  const kept = await cache.match(request);
  if (kept) return kept;
  const fresh = await fetch(request);
  if (fresh.ok) await cache.put(request, fresh.clone());
  return fresh;
};

/** Pathnames currently stored in a Cache. */
const cachedPaths = async (cache) => {
  const keys = await cache.keys();
  return new Set(keys.map((r) => new URL(r.url).pathname));
};

/**
 * Asks for index.html again and keeps it, with every file it names fetched in parallel. A new build's index drops the
 * files neither it nor the one before names (a chunk loaded later, a screen or the parser, is asked for again the first
 * time it's needed). Returns the new HTML when the cached shell changed, else null.
 */
const refresh = async (caches, fetch, answer) => {
  const fresh = answer ?? (await fetch(INDEX, { cache: "no-store" }));
  if (!fresh.ok) return null;
  const html = await fresh.clone().text();
  const shell = await openCache(caches, SHELL);
  const was = await shell.match(INDEX);
  const old = was ? await was.text() : "";
  if (old === html) return null;
  const assets = await openCache(caches, ASSETS);
  const have = await cachedPaths(assets);
  const wanted = namedIn(html);
  const missing = wanted.filter((p) => !have.has(p));
  // Fetch every missing asset in parallel; only promote the new index once all of its assets are kept.
  if (missing.length > 0) {
    const results = await Promise.all(
      missing.map(async (path) => {
        const res = await fetch(path);
        if (!res.ok) return false;
        await assets.put(path, res);
        return true;
      }),
    );
    if (!results.every(Boolean)) return null;
  }
  await shell.put(INDEX, fresh);
  if (old !== "") {
    const keep = new Set([...wanted, ...namedIn(old)]);
    const stale = (await assets.keys()).filter((req) => !keep.has(new URL(req.url).pathname));
    if (stale.length > 0) await Promise.all(stale.map((req) => assets.delete(req)));
  }
  return html;
};

/** The kept index when every file it names is kept too, else null. */
const keptWhole = async (caches) => {
  const [shell, assets] = await Promise.all([openCache(caches, SHELL), openCache(caches, ASSETS)]);
  const kept = await shell.match(INDEX);
  if (!kept) return null;
  const [html, have] = await Promise.all([kept.clone().text(), cachedPaths(assets)]);
  return namedIn(html).every((p) => have.has(p)) ? kept : null;
};

/** Tell controlled window clients that a newer build's index.html has been cached. */
const notifyClients = async (clients, html) => {
  if (!clients || typeof clients.matchAll !== "function") return;
  const list = await clients.matchAll({ type: "window" });
  for (const client of list) client.postMessage({ t: "fleetd-new-build", html });
};

/** Whether the browser asked for an explicit reload (Cmd+R / F5), which prefers the network's build first. */
const isReload = (request) => request.cache === "no-cache" || request.cache === "reload";

/**
 * The app's page:
 * - Normal navigation with a complete kept shell: serve kept immediately (stale-while-revalidate) and refresh in the
 *   background, notifying clients if a newer build arrived.
 * - Explicit browser reload: wait up to `waitMs` for the network's index so a reload after a deploy opens the new build
 *   at once, falling back to kept when offline, on an error answer, or when the link hangs.
 * - Cold (nothing kept yet): wait for the network.
 */
const page = async (caches, fetch, request, waitUntil, waitMs = NETWORK_FIRST_MS, clients) => {
  const network = fetch(INDEX, { cache: "no-store" }).then(
    (r) => (r.ok ? { page: r, keep: r.clone() } : null),
    () => null,
  );
  waitUntil(
    network
      .then(async (copies) => {
        if (copies === null) return;
        const updated = await refresh(caches, fetch, copies.keep);
        if (updated !== null) await notifyClients(clients, updated);
      })
      .catch(() => undefined),
  );
  const kept = await keptWhole(caches);
  if (kept === null) return (await network)?.page ?? fetch(request);
  if (!isReload(request)) return kept;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return kept;
  const answered = await Promise.race([network, later(waitMs).then(() => null)]);
  return answered?.page ?? kept;
};

const handle = (event, scope) => {
  const kind = kindOf(event.request, scope.location.origin);
  if (kind === "asset") event.respondWith(asset(scope.caches, scope.fetch.bind(scope), event.request));
  else if (kind === "page")
    event.respondWith(page(scope.caches, scope.fetch.bind(scope), event.request, (p) => event.waitUntil(p), NETWORK_FIRST_MS, scope.clients));
};

if (typeof ServiceWorkerGlobalScope !== "undefined" && self instanceof ServiceWorkerGlobalScope) {
  // The page that registered it has just loaded: its index and files come from the HTTP cache, so the next load is
  // served from here already.
  self.addEventListener("install", (event) => {
    void self.skipWaiting();
    event.waitUntil(refresh(self.caches, self.fetch.bind(self)).catch(() => undefined));
  });
  self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
  self.addEventListener("fetch", (event) => handle(event, self));
} else {
  // Tests load this file to read its parts.
  globalThis.fleetdSw = { kindOf, asset, page, refresh, keptWhole, namedIn, NETWORK_FIRST_MS, SHELL, ASSETS, INDEX };
}

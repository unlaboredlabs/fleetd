// A bot's saved browser sign-ins, in the portable form every machine reads (D221's kept profile, now kept in the
// workspace): the cookies its browsers hold, as DevTools gives them (Storage.getCookies), and each site's
// localStorage, never Chrome's own profile files, whose cookies are sealed to the OS they were written on.
//
// Each cookie and each site's storage carries `at`, when a session last saw it change. Two sessions of the same bot
// save into one set, merged per cookie (and per site) with the newest `at` winning, so one session's end never drops
// what another signed into. A cookie a session saw go (a sign-out) stays as a tombstone in `gone` for TOMBSTONE_MS, so
// an older copy from another session doesn't bring it back.
//
// Pure: no files, no keys, no clock but the `now` passed in. The workspace seals the set at rest; the node never keeps
// it on disk. fleetd cloud imports this module as it is.

export const SIGNINS_VERSION = 1;
/** The most a bot's saved set holds, as JSON: past it, the sites' storage that changed longest ago goes first. */
export const SIGNINS_MAX_BYTES = 4 * 1024 * 1024;
/** A site's localStorage past this, as JSON, isn't saved. */
export const ORIGIN_MAX_BYTES = 256 * 1024;
/** The most sites whose storage a set keeps. */
export const ORIGINS_MAX = 200;
/** The most cookies a set keeps (Chrome keeps about 3000 at most). */
export const COOKIES_MAX = 4000;
/** How often a live session saves its sign-ins (only when they changed since its last save), so a crash loses little. */
export const SAVE_EVERY_MS = 5 * 60_000;
/** How long a tombstone stays. */
export const TOMBSTONE_MS = 30 * 24 * 3600_000;

/** One cookie, as DevTools' `Network.Cookie` has it, less what Chrome works out itself (size, session), plus `at`. */
export type SavedCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Seconds since the epoch; -1: a session cookie. */
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: string;
  priority?: string;
  sourceScheme?: string;
  sourcePort?: number;
  /** DevTools' partition key (CHIPS), kept as it came. */
  partitionKey?: unknown;
  at: number;
};

/** A cookie a session saw go. */
export type GoneCookie = { name: string; domain: string; path: string; partitionKey?: unknown; at: number };

/** One site's localStorage. */
export type SavedOrigin = { origin: string; items: [string, string][]; at: number };

export type SavedSignins = { v: 1; cookies: SavedCookie[]; gone: GoneCookie[]; origins: SavedOrigin[] };

export const emptySignins = (): SavedSignins => ({ v: SIGNINS_VERSION, cookies: [], gone: [], origins: [] });

/** What makes two cookies the same one: Chrome's own key (name, domain, path, partition). */
export const cookieKey = (c: { name: string; domain: string; path: string; partitionKey?: unknown }) =>
  JSON.stringify([c.name, c.domain, c.path, c.partitionKey ?? null]);

/** Whether a cookie is the same as another in all it holds (not when it was seen). */
export const sameCookie = (a: SavedCookie, b: SavedCookie) => {
  const { at: _a, ...x } = a;
  const { at: _b, ...y } = b;
  return JSON.stringify(x, Object.keys(x).sort()) === JSON.stringify(y, Object.keys(y).sort());
};

const str = (v: unknown): v is string => typeof v === "string";
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** A cookie from DevTools or from a saved set, with only the fields kept; undefined for one that isn't a cookie. */
export function asCookie(raw: unknown, at: number): SavedCookie | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const c = raw as Record<string, unknown>;
  if (!str(c.name) || !str(c.value) || !str(c.domain) || !str(c.path) || c.domain === "") return undefined;
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    expires: num(c.expires) ? c.expires : -1,
    httpOnly: c.httpOnly === true,
    secure: c.secure === true,
    ...(str(c.sameSite) ? { sameSite: c.sameSite } : {}),
    ...(str(c.priority) ? { priority: c.priority } : {}),
    ...(str(c.sourceScheme) ? { sourceScheme: c.sourceScheme } : {}),
    ...(num(c.sourcePort) ? { sourcePort: c.sourcePort } : {}),
    ...(c.partitionKey !== undefined && c.partitionKey !== null ? { partitionKey: c.partitionKey } : {}),
    at: num(c.at) ? c.at : at,
  };
}

/** Whether `origin` is a web origin a set keeps storage for: http(s), nothing past the port. */
export function webOrigin(origin: unknown): origin is string {
  if (!str(origin)) return false;
  try {
    const u = new URL(origin);
    return (u.protocol === "https:" || u.protocol === "http:") && u.origin === origin;
  } catch {
    return false;
  }
}

/** A set as it came over a wire or out of a store, with what isn't one left out; an empty set for none. */
export function parseSignins(raw: unknown): SavedSignins {
  const out = emptySignins();
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;
  if (r.v !== SIGNINS_VERSION) return out;
  for (const c of Array.isArray(r.cookies) ? r.cookies : []) {
    const cookie = asCookie(c, 0);
    if (cookie) out.cookies.push(cookie);
  }
  for (const g of Array.isArray(r.gone) ? r.gone : []) {
    const x = g as Record<string, unknown> | null;
    if (!x || !str(x.name) || !str(x.domain) || !str(x.path) || !num(x.at)) continue;
    out.gone.push({ name: x.name, domain: x.domain, path: x.path, ...(x.partitionKey != null ? { partitionKey: x.partitionKey } : {}), at: x.at });
  }
  for (const o of Array.isArray(r.origins) ? r.origins : []) {
    const x = o as Record<string, unknown> | null;
    if (!x || !webOrigin(x.origin) || !num(x.at) || !Array.isArray(x.items)) continue;
    const items = x.items.filter((i): i is [string, string] => Array.isArray(i) && i.length === 2 && str(i[0]) && str(i[1]));
    out.origins.push({ origin: x.origin, items, at: x.at });
  }
  return out;
}

/** Whether a cookie has run out by `now`. */
const expired = (c: SavedCookie, now: number) => c.expires > 0 && c.expires * 1000 <= now;

/**
 * `incoming` (one session's save) merged into `stored`: per cookie and per site, the newest `at` wins (`incoming` on a
 * tie); a tombstone newer than a cookie removes it. What ran out by `now` goes, and tombstones older than TOMBSTONE_MS.
 */
export function mergeSignins(stored: SavedSignins | undefined, incoming: SavedSignins, now: number): SavedSignins {
  type Entry = { at: number; cookie?: SavedCookie; gone?: GoneCookie };
  const byKey = new Map<string, Entry>();
  const offer = (key: string, e: Entry) => {
    const have = byKey.get(key);
    if (!have || e.at >= have.at) byKey.set(key, e);
  };
  for (const set of [stored ?? emptySignins(), incoming]) {
    for (const c of set.cookies) offer(cookieKey(c), { at: c.at, cookie: c });
    for (const g of set.gone) offer(cookieKey(g), { at: g.at, gone: g });
  }
  const out = emptySignins();
  for (const e of byKey.values()) {
    if (e.cookie && !expired(e.cookie, now)) out.cookies.push(e.cookie);
    else if (e.gone && now - e.gone.at < TOMBSTONE_MS) out.gone.push(e.gone);
  }
  const origins = new Map<string, SavedOrigin>();
  for (const set of [stored ?? emptySignins(), incoming]) {
    for (const o of set.origins) {
      const have = origins.get(o.origin);
      if (!have || o.at >= have.at) origins.set(o.origin, o);
    }
  }
  out.origins = [...origins.values()].filter((o) => o.items.length > 0);
  return out;
}

const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

/** `s` within `maxBytes` as JSON, and within COOKIES_MAX and ORIGINS_MAX: the oldest sites' storage goes first, then
 * the oldest tombstones, then the oldest cookies. */
export function capSignins(s: SavedSignins, maxBytes = SIGNINS_MAX_BYTES): SavedSignins {
  const out: SavedSignins = {
    v: SIGNINS_VERSION,
    cookies: [...s.cookies].sort((a, b) => b.at - a.at).slice(0, COOKIES_MAX),
    gone: [...s.gone].sort((a, b) => b.at - a.at).slice(0, COOKIES_MAX),
    origins: [...s.origins].filter((o) => bytes(o.items) <= ORIGIN_MAX_BYTES).sort((a, b) => b.at - a.at).slice(0, ORIGINS_MAX),
  };
  let size = bytes(out);
  while (size > maxBytes && out.origins.length > 0) size -= bytes(out.origins.pop()) + 1;
  while (size > maxBytes && out.gone.length > 0) size -= bytes(out.gone.pop()) + 1;
  while (size > maxBytes && out.cookies.length > 0) size -= bytes(out.cookies.pop()) + 1;
  return out;
}

/** Whether a set holds anything to restore. */
export const hasSignins = (s: SavedSignins | undefined) => !!s && (s.cookies.length > 0 || s.origins.length > 0);

// A browser session's half of the bot's saved sign-ins (shared/signins.ts, kept in the workspace by
// hub/browser/signins.ts): before its agent gets the browser, the bot's cookies and each site's localStorage go into
// it; every SAVE_EVERY_MS while it runs, and as it ends, what changed since goes back, sealed to the workspace.
//
// Cookies go in and out through DevTools (Storage.setCookies, Storage.getCookies), never Chrome's own Cookies file,
// which is sealed to the OS it was written on. A site's localStorage goes in through a hidden page of the broker's own,
// made before the agent's browser is its (its request answered here, never sent: the site sees nothing); it comes out
// of the pages open at each save (DOMStorage, on the broker's own session on each).
//
// Each cookie keeps when it last changed (`at`): one the session didn't change keeps the `at` it came with, so the
// workspace's merge (newest wins) never lets a session that only held an old copy undo what another changed. One the
// session saw go becomes a tombstone. Nothing here is logged, recorded or shown: no values leave but sealed.
import { seal } from "../../shared/sealed_box_core.ts";
import type { BrowserSigninsGot, BrowserSigninsPut } from "../../shared/screens_wire.ts";
import {
  asCookie,
  cookieKey,
  emptySignins,
  hasSignins,
  ORIGIN_MAX_BYTES,
  parseSignins,
  type SavedCookie,
  type SavedOrigin,
  type SavedSignins,
  webOrigin,
} from "../../shared/signins.ts";
import { by, type Cdp, closePage, NoAnswer } from "./cdp.ts";

/** How long the restore may take before the agent gets its browser anyway, with what went in by then; and how long
 * one command of it may wait for its answer: the first the browser doesn't answer ends the restore there, since the
 * ones after it would wait in vain too (a test's own). */
export const restoreTiming = { ms: 15_000, callMs: 5_000 };
/** How long a session's end waits for its last save. */
export const SAVE_END_MS = 10_000;

/** The bot's sign-ins as the workspace gave them for a session. */
export type Fetched = { epoch: number; sealTo: Uint8Array; set: SavedSignins };

/** What a broker needs to reach the workspace for a session. */
export type SigninsCall = (op: "browser_signins_get" | "browser_signins_put", args: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** What Chrome holds of a cookie that matters for whether it changed: not when it was seen, nor how Chrome writes its
 * details back (a priority or port it filled in). */
const sameValue = (a: SavedCookie, b: SavedCookie) =>
  a.value === b.value && a.httpOnly === b.httpOnly && a.secure === b.secure && Math.abs(a.expires - b.expires) < 2 && (a.sameSite ?? "") === (b.sameSite ?? "");

/** A cookie as Storage.setCookies takes it. */
function cookieParam(c: SavedCookie): Record<string, unknown> {
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    secure: c.secure,
    httpOnly: c.httpOnly,
    ...(c.expires > 0 ? { expires: c.expires } : {}),
    ...(c.sameSite ? { sameSite: c.sameSite } : {}),
    ...(c.priority ? { priority: c.priority } : {}),
    ...(c.sourceScheme ? { sourceScheme: c.sourceScheme } : {}),
    ...(c.sourcePort !== undefined ? { sourcePort: c.sourcePort } : {}),
    ...(c.partitionKey !== undefined ? { partitionKey: c.partitionKey } : {}),
  };
}

/** One command of the restore's, answered by `until` and within its own wait, or a `NoAnswer`. */
const call = (cdp: Cdp, until: number, session: string | undefined, method: string, params: Record<string, unknown> = {}) =>
  by(cdp.call(session, method, params), Math.min(until, Date.now() + restoreTiming.callMs), method);

/** The cookies the browser holds now. */
async function cookiesNow(cdp: Cdp, now: number, until?: number): Promise<SavedCookie[]> {
  const asked = until === undefined ? cdp.call(undefined, "Storage.getCookies") : call(cdp, until, undefined, "Storage.getCookies");
  const { cookies } = (await asked) as { cookies?: unknown[] };
  return (cookies ?? []).map((c) => asCookie(c, now)).filter((c): c is SavedCookie => c !== undefined);
}

/** `cookies` into the browser: all at once, or one by one when Chrome refuses the batch for one it won't take. */
async function setCookies(cdp: Cdp, cookies: SavedCookie[], until: number): Promise<void> {
  if (cookies.length === 0) return;
  try {
    await call(cdp, until, undefined, "Storage.setCookies", { cookies: cookies.map(cookieParam) });
  } catch (e) {
    if (e instanceof NoAnswer) throw e;
    for (const c of cookies) {
      await call(cdp, until, undefined, "Storage.setCookies", { cookies: [cookieParam(c)] }).catch((e: unknown) => {
        if (e instanceof NoAnswer) throw e;
      });
    }
  }
}

/** Each site's localStorage into the browser, through one hidden page of the broker's own whose every request is
 * answered here with an empty page, so no site is asked for anything. Made and closed before the agent has the
 * browser. */
async function setOrigins(cdp: Cdp, origins: SavedOrigin[], until: number): Promise<void> {
  const todo = origins.filter((o) => o.items.length > 0 && webOrigin(o.origin));
  if (todo.length === 0) return;
  const { targetId } = (await call(cdp, until, undefined, "Target.createTarget", { url: "about:blank" })) as { targetId: string };
  // Gone before the agent has the browser, however the restore ended: its agent never takes it for its page.
  const stop = () => closePage(cdp, targetId, Date.now() + restoreTiming.callMs);
  try {
    const page = await by(cdp.attach(targetId), Math.min(until, Date.now() + restoreTiming.callMs), "Target.attachToTarget");
    const off = cdp.events((e) => {
      if (e.sessionId !== page || e.method !== "Fetch.requestPaused") return;
      cdp.post(page, "Fetch.fulfillRequest", {
        requestId: e.params.requestId,
        responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: "text/html" }],
        body: "",
      });
    });
    try {
      await call(cdp, until, page, "Fetch.enable", { patterns: [{ urlPattern: "*" }] });
      for (const o of todo) {
        if (Date.now() > until) break;
        try {
          const nav = (await call(cdp, until, page, "Page.navigate", { url: `${o.origin}/` })) as { errorText?: string };
          if (nav.errorText) continue;
          await call(cdp, until, page, "Runtime.evaluate", {
            expression: `(() => { const items = ${JSON.stringify(o.items)}; for (const [k, v] of items) localStorage.setItem(k, v); })()`,
            returnByValue: true,
            silent: true,
          });
        } catch (e) {
          // A site whose storage doesn't go in: it goes on without it. A browser that stopped answering takes no more.
          if (e instanceof NoAnswer) throw e;
        }
      }
    } finally {
      off();
    }
  } finally {
    await stop();
  }
}

/** What a session holds of the bot's sign-ins: the epoch they came under, the key a save is sealed to, and what the
 * session last saw (or restored), each with when it last changed. */
export class SessionSignins {
  private readonly cookies = new Map<string, SavedCookie>();
  private readonly origins = new Map<string, SavedOrigin>();
  /** The bot's sign-ins were forgotten since this session's start: it saves nothing more. */
  private forgotten = false;
  private saving: Promise<boolean> | undefined;

  constructor(
    readonly epoch: number,
    private readonly sealTo: Uint8Array,
  ) {}

  /**
   * The bot's sign-ins from the workspace, opened with this machine's box key, and what a save goes under. Undefined
   * when the workspace gave none to save to (an older workspace): the session then runs without, and saves nothing.
   */
  static async fetch(call: SigninsCall, open: (sealed: Uint8Array) => Uint8Array | null): Promise<Fetched | undefined> {
    const got = (await call("browser_signins_get", {})) as Partial<BrowserSigninsGot>;
    const key = typeof got.sealTo === "string" ? Buffer.from(got.sealTo, "base64") : undefined;
    if (!key || key.length !== 32 || typeof got.epoch !== "number") return undefined;
    let set = emptySignins();
    if (typeof got.sealed === "string") {
      const plain = open(new Uint8Array(Buffer.from(got.sealed, "base64")));
      if (plain) {
        try {
          set = parseSignins(JSON.parse(Buffer.from(plain).toString("utf8")));
        } catch {
          // A set that isn't one: none.
        } finally {
          plain.fill(0);
        }
      }
    }
    return { epoch: got.epoch, sealTo: new Uint8Array(key), set };
  }

  /** Puts `f`'s sign-ins into the browser on `cdp`, before its agent has it; what the browser then holds of them is
   * what later saves are measured against. */
  static async restore(cdp: Cdp, f: Fetched, now = Date.now()): Promise<SessionSignins> {
    const until = Date.now() + restoreTiming.ms;
    if (hasSignins(f.set)) {
      // What doesn't go in by then stays out; the agent gets its browser either way.
      await setCookies(cdp, f.set.cookies.filter((c) => c.expires <= 0 || c.expires * 1000 > now), until)
        .then(() => setOrigins(cdp, f.set.origins, until))
        .catch(() => {});
    }
    const s = new SessionSignins(f.epoch, f.sealTo);
    await s.baseline(cdp, f.set, now, Math.max(until, Date.now() + restoreTiming.callMs));
    return s;
  }

  /** A session taken over from another holder: its browser has the sign-ins already; saves are measured against
   * what it holds of `f`'s. */
  static async adopt(cdp: Cdp, f: Fetched, now = Date.now()): Promise<SessionSignins> {
    const s = new SessionSignins(f.epoch, f.sealTo);
    await s.baseline(cdp, f.set, now);
    return s;
  }

  /** What the session measures its saves against: each cookie the browser holds as it came from `set` (with its
   * `at`), and `set`'s sites. A cookie the browser holds that `set` hasn't (a profile from before) counts as new. */
  private async baseline(cdp: Cdp, set: SavedSignins, now = Date.now(), until?: number): Promise<void> {
    const given = new Map(set.cookies.map((c) => [cookieKey(c), c]));
    for (const c of await cookiesNow(cdp, now, until)) {
      const was = given.get(cookieKey(c));
      if (was && sameValue(was, c)) this.cookies.set(cookieKey(c), was);
    }
    for (const o of set.origins) this.origins.set(o.origin, o);
  }

  /**
   * What changed in the browser since the last save, as a set to merge: every cookie it holds (those unchanged with
   * the `at` they had), a tombstone for each it held and no more does, and the storage of each site open in `pages`.
   * Undefined when nothing changed.
   */
  async changes(cdp: Cdp, pages: [session: string, url: string][], now = Date.now()): Promise<SavedSignins | undefined> {
    const out = emptySignins();
    let changed = false;
    const seen = new Set<string>();
    for (const c of await cookiesNow(cdp, now)) {
      const key = cookieKey(c);
      seen.add(key);
      const was = this.cookies.get(key);
      if (was && sameValue(was, c)) out.cookies.push(was);
      else {
        out.cookies.push({ ...c, at: now });
        changed = true;
      }
    }
    for (const [key, c] of this.cookies) {
      if (seen.has(key)) continue;
      out.gone.push({ name: c.name, domain: c.domain, path: c.path, ...(c.partitionKey !== undefined ? { partitionKey: c.partitionKey } : {}), at: now });
      changed = true;
    }
    const done = new Set<string>();
    for (const [page, url] of pages) {
      let origin: string;
      try {
        origin = new URL(url).origin;
      } catch {
        continue;
      }
      if (!webOrigin(origin) || done.has(origin)) continue;
      done.add(origin);
      let items: [string, string][];
      try {
        const r = (await cdp.call(page, "DOMStorage.getDOMStorageItems", { storageId: { securityOrigin: origin, isLocalStorage: true } })) as { entries?: unknown[] };
        items = (r.entries ?? []).filter((e): e is [string, string] => Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "string");
      } catch {
        continue;
      }
      if (JSON.stringify(items).length > ORIGIN_MAX_BYTES) continue;
      const was = this.origins.get(origin);
      if (was && JSON.stringify(was.items) === JSON.stringify(items)) continue;
      if (!was && items.length === 0) continue;
      out.origins.push({ origin, items, at: now });
      changed = true;
    }
    return changed ? out : undefined;
  }

  /** Saves what changed since the last save, unless nothing did (`always`: a session that ran on a profile from
   * before saves at its end whatever). True once the workspace has it, or nothing was owed. One save at a time. */
  save(cdp: Cdp, pages: [string, string][], call: SigninsCall, always = false): Promise<boolean> {
    if (this.forgotten) return Promise.resolve(false);
    const run = async (): Promise<boolean> => {
      const now = Date.now();
      const set = await this.changes(cdp, pages, now);
      if (!set && !always) return true;
      const sending = set ?? emptySignins();
      const plain = new Uint8Array(Buffer.from(JSON.stringify(sending), "utf8"));
      let sealed: string;
      try {
        sealed = Buffer.from(seal(this.sealTo, plain)).toString("base64");
      } finally {
        plain.fill(0);
      }
      let answer: Partial<BrowserSigninsPut>;
      try {
        answer = (await call("browser_signins_put", { epoch: this.epoch, sealed })) as Partial<BrowserSigninsPut>;
      } catch {
        // The workspace unreachable: what changed is measured again, and goes with the next save.
        return false;
      }
      if (answer.saved !== true) {
        // Forgotten since this session started: its copy isn't wanted, now or later. Otherwise the vault is locked,
        // and the next save tries again.
        if (answer.stale === true) this.forgotten = true;
        return false;
      }
      this.cookies.clear();
      for (const c of sending.cookies) this.cookies.set(cookieKey(c), c);
      for (const o of sending.origins) this.origins.set(o.origin, o);
      return true;
    };
    const next = (this.saving ?? Promise.resolve(true)).then(run, run);
    this.saving = next.catch(() => false);
    return next;
  }
}

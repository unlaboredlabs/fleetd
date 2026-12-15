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

/** The bot's sign-ins as the workspace gave them for a session; `held`: the workspace has a set it didn't give, and
 * why (its vault is locked). */
export type Fetched = { epoch: number; sealTo: Uint8Array; set: SavedSignins; held?: string };

/** What went into a session's browser of the bot's saved sign-ins: the cookies it holds of them, of how many saved
 * (unexpired), on how many sites; `problem`, why the restore stopped short. Counts only, never a value. */
export type Restored = { cookies: number; of: number; sites: number; problem?: string };

/** How a save ended: `changed` false when nothing had changed since the last. Not saved: `why`, in words. */
export type SaveOutcome = { saved: true; changed: boolean } | { saved: false; why: string };

/** How long a save whose call got no answer (a workspace link that dropped under it) tries again: a save is a merge,
 * newest `at` winning, so the same save twice lands as once. */
export const SAVE_RETRY_MS = 3_000;

/** A cookie's site, as a person names it: its domain less a leading dot and less the hosts under its last two labels
 * (mail.google.com and .google.com are one site). An IP address is its own site. */
export function siteOf(domain: string): string {
  const host = domain.replace(/^\./, "").toLowerCase();
  if (/^[\d.]+$/.test(host) || host.includes(":")) return host;
  return host.split(".").slice(-2).join(".");
}

/** What a broker needs to reach the workspace for a session. */
export type SigninsCall = (op: "browser_signins_get" | "browser_signins_put", args: Record<string, unknown>) => Promise<Record<string, unknown>>;

const FORGOTTEN = "your bot's browser sign-ins were forgotten since this session started";
/** Said where a vault is locked: the hub's words for it go in `held`. */
const LOCKED = "the workspace's vault is locked; an owner or admin unlocks it in Settings › Vault";

/** Whether a call's failure is one an answer never came for (the link dropped, or nothing was linked), not a refusal:
 * worth one more try. */
const unanswered = (e: unknown) => {
  const code = (e as { code?: unknown }).code;
  return code === undefined || code === "machine_offline";
};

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

/** Concurrent hidden tabs used to restore multiple origins' localStorage in parallel. */
const ORIGIN_WORKERS = 4;

/** `v` as a script's literal inside a page: nothing in it ends the script element or the line. */
const scriptLiteral = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

/** A line that puts `items` into its page's site's localStorage. */
const storageLine = (items: [string, string][]) => `try{for(const [k,v] of ${scriptLiteral(items)})localStorage.setItem(k,v)}catch{}`;

/** The page a hidden tab gets for a site: it puts `items` into the site's localStorage and then asks for `done`,
 * which says here that it ran. */
const storagePage = (items: [string, string][], done: string) =>
  `<!doctype html><script>${storageLine(items)}fetch(${scriptLiteral(done)}).catch(()=>{})</script>`;

const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

/**
 * Each site's localStorage into the browser, through hidden pages of the broker's own whose every request is
 * answered here, so no site is asked for anything: a site's own address gets a page that puts its storage in and then
 * asks for one more address, answered here too, that says it did. Made and closed before the agent has the browser.
 * Its tabs open at once, each taking the next site as it finishes one: a hosted box's browser is a round trip away,
 * so the restore waits on as few of them, one after another, as it can.
 */
async function setOrigins(cdp: Cdp, origins: SavedOrigin[], until: number): Promise<void> {
  const todo = origins.filter((o) => o.items.length > 0 && webOrigin(o.origin));
  if (todo.length === 0) return;
  let nextIdx = 0;
  let fatal: unknown;
  /** What a tab waits on: the page it gives its site, and the address that says the page ran. */
  type Hop = { doc: string; done: string; page: string; ran: () => void };
  const runOne = async (page: string, o: SavedOrigin, at: { hop?: Hop }): Promise<void> => {
    const doc = new URL("/", o.origin).href;
    const done = new URL(`/.fleetd-restored-${crypto.randomUUID()}`, doc).href;
    const ran = new Promise<"ran">((resolve) => {
      at.hop = { doc, done, page: storagePage(o.items, done), ran: () => resolve("ran") };
    });
    try {
      const navigated = call(cdp, until, page, "Page.navigate", { url: doc }) as Promise<{ errorText?: string }>;
      // Its page ran, or it never will: the site didn't open (its storage stays out) or the browser stopped answering.
      // Once it opened, the same line goes in by DevTools too, whichever comes first: a page that isn't this one (a
      // kept profile's service worker answered for the site) never asks for `done`.
      const opened = navigated.then((n) =>
        n.errorText
          ? "failed"
          : Promise.race([
              ran,
              call(cdp, until, page, "Runtime.evaluate", { expression: storageLine(o.items), returnByValue: true, silent: true }).then(
                () => "ran",
                () => ran,
              ),
            ]),
      );
      await by(Promise.race([ran, opened]), Math.min(until, Date.now() + restoreTiming.callMs), "localStorage");
    } catch (e) {
      // A site whose storage doesn't go in: it goes on without it. A browser that stopped answering takes no more.
      if (e instanceof NoAnswer) {
        fatal ??= e;
        throw e;
      }
    } finally {
      at.hop = undefined;
    }
  };
  const withTab = async (): Promise<void> => {
    if (fatal !== undefined || Date.now() > until) return;
    const { targetId } = (await call(cdp, until, undefined, "Target.createTarget", { url: "about:blank" })) as { targetId: string };
    // Gone before the agent has the browser, however the restore ended: its agent never takes it for its page.
    const stop = () => closePage(cdp, targetId, Date.now() + restoreTiming.callMs);
    try {
      const page = await by(cdp.attach(targetId), Math.min(until, Date.now() + restoreTiming.callMs), "Target.attachToTarget");
      const at: { hop?: Hop } = {};
      const off = cdp.events((e) => {
        if (e.sessionId !== page || e.method !== "Fetch.requestPaused") return;
        const url = (e.params.request as { url?: unknown } | undefined)?.url;
        const hop = at.hop;
        const answer = hop && url === hop.doc ? hop.page : "";
        cdp.post(page, "Fetch.fulfillRequest", {
          requestId: e.params.requestId,
          responseCode: 200,
          // UTF-8 said, or a value's every character past ASCII goes in as Latin-1's.
          responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
          body: base64(answer),
        });
        if (hop && url === hop.done) hop.ran();
      });
      try {
        await call(cdp, until, page, "Fetch.enable", { patterns: [{ urlPattern: "*" }] });
        for (;;) {
          if (fatal !== undefined || Date.now() > until) break;
          const o = todo[nextIdx++];
          if (!o) break;
          await runOne(page, o, at);
        }
      } finally {
        off();
      }
    } finally {
      await stop();
    }
  };
  const results = await Promise.allSettled(Array.from({ length: Math.min(ORIGIN_WORKERS, todo.length) }, withTab));
  if (fatal !== undefined) throw fatal;
  const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (rejected) throw rejected.reason;
}

/** What a session holds of the bot's sign-ins: the epoch they came under, the key a save is sealed to, and what the
 * session last saw (or restored), each with when it last changed. */
export class SessionSignins {
  private readonly cookies = new Map<string, SavedCookie>();
  private readonly origins = new Map<string, SavedOrigin>();
  /** The bot's sign-ins were forgotten since this session's start: it saves nothing more. */
  private forgotten = false;
  private saving: Promise<SaveOutcome> | undefined;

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
    let held = typeof got.held === "string" ? got.held : undefined;
    if (typeof got.sealed === "string") {
      const plain = open(new Uint8Array(Buffer.from(got.sealed, "base64")));
      if (plain) {
        try {
          set = parseSignins(JSON.parse(Buffer.from(plain).toString("utf8")));
        } catch {
          // A set that isn't one: none, said so.
          held = "the workspace's copy of them didn't read";
        } finally {
          plain.fill(0);
        }
      } else held = "they didn't open with this machine's key";
    }
    return { epoch: got.epoch, sealTo: new Uint8Array(key), set, ...(held ? { held } : {}) };
  }

  /** Puts `f`'s sign-ins into the browser on `cdp`, before its agent has it; what the browser then holds of them is
   * what later saves are measured against. */
  static async restore(cdp: Cdp, f: Fetched, now = Date.now()): Promise<SessionSignins> {
    const until = Date.now() + restoreTiming.ms;
    const live = f.set.cookies.filter((c) => c.expires <= 0 || c.expires * 1000 > now);
    let problem: string | undefined;
    // What the browser holds once the cookies went in, read while the sites' storage still goes in: no page of the
    // restore's sets a cookie.
    let holds: SavedCookie[] | undefined;
    if (hasSignins(f.set)) {
      // What doesn't go in by then stays out; the agent gets its browser either way, told how much went in.
      // A read that fails here is read again below, once the sites' storage is all in.
      const cookiesIn = setCookies(cdp, live, until).then(async () => {
        holds = await cookiesNow(cdp, now, until).catch(() => undefined);
      });
      // Both settle before the browser is handed on: no restore tab still writes once the agent has it.
      const failed = (await Promise.allSettled([cookiesIn, setOrigins(cdp, f.set.origins, until)])).find((r) => r.status === "rejected");
      if (failed) problem = (failed.reason as Error).message;
    }
    const s = new SessionSignins(f.epoch, f.sealTo);
    await s.baseline(cdp, f.set, now, Math.max(until, Date.now() + restoreTiming.callMs), holds);
    const held = [...s.cookies.values()];
    const sites = new Set(held.map((c) => siteOf(c.domain)));
    for (const o of f.set.origins) if (o.items.length > 0 && !problem) sites.add(siteOf(new URL(o.origin).hostname));
    s.restored = { cookies: held.length, of: live.length, sites: sites.size, ...(problem ? { problem } : {}) };
    return s;
  }

  /** What the restore put in, for the session's start to say. */
  restored: Restored | undefined;

  /** A session taken over from another holder: its browser has the sign-ins already; saves are measured against
   * what it holds of `f`'s. */
  static async adopt(cdp: Cdp, f: Fetched, now = Date.now()): Promise<SessionSignins> {
    const s = new SessionSignins(f.epoch, f.sealTo);
    await s.baseline(cdp, f.set, now);
    return s;
  }

  /** What the session measures its saves against: each cookie the browser holds as it came from `set` (with its
   * `at`), and `set`'s sites. A cookie the browser holds that `set` hasn't (a profile from before) counts as new. */
  private async baseline(cdp: Cdp, set: SavedSignins, now = Date.now(), until?: number, held?: SavedCookie[]): Promise<void> {
    const given = new Map(set.cookies.map((c) => [cookieKey(c), c]));
    for (const c of held ?? (await cookiesNow(cdp, now, until))) {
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
  save(cdp: Cdp, pages: [string, string][], call: SigninsCall, always = false): Promise<SaveOutcome> {
    if (this.forgotten) return Promise.resolve({ saved: false, why: FORGOTTEN });
    const run = async (): Promise<SaveOutcome> => {
      if (this.forgotten) return { saved: false, why: FORGOTTEN };
      const now = Date.now();
      const set = await this.changes(cdp, pages, now);
      if (!set && !always) return { saved: true, changed: false };
      const sending = set ?? emptySignins();
      const plain = new Uint8Array(Buffer.from(JSON.stringify(sending), "utf8"));
      let sealed: string;
      try {
        sealed = Buffer.from(seal(this.sealTo, plain)).toString("base64");
      } finally {
        plain.fill(0);
      }
      let answer: Partial<BrowserSigninsPut>;
      const retryUntil = Date.now() + SAVE_RETRY_MS;
      for (;;) {
        try {
          answer = (await call("browser_signins_put", { epoch: this.epoch, sealed })) as Partial<BrowserSigninsPut>;
          break;
        } catch (e) {
          // A link that dropped under the call: once more while it comes back, as a session's end has no next save.
          // Still unreachable: what changed is measured again, and goes with the next save.
          if (Date.now() >= retryUntil || !unanswered(e)) return { saved: false, why: `the workspace didn't take it (${(e as Error).message})` };
          await Bun.sleep(250);
        }
      }
      if (answer.saved !== true) {
        // Forgotten since this session started: its copy isn't wanted, now or later. Otherwise the vault is locked,
        // and the next save tries again.
        if (answer.stale === true) {
          this.forgotten = true;
          return { saved: false, why: FORGOTTEN };
        }
        return { saved: false, why: LOCKED };
      }
      this.cookies.clear();
      for (const c of sending.cookies) this.cookies.set(cookieKey(c), c);
      for (const o of sending.origins) this.origins.set(o.origin, o);
      return { saved: true, changed: true };
    };
    const next = (this.saving ?? Promise.resolve<SaveOutcome>({ saved: true, changed: false })).then(run, run);
    this.saving = next.catch((): SaveOutcome => ({ saved: false, why: "it failed" }));
    return next;
  }
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * What a session's start says of the bot's saved sign-ins, to its agent (`words`) and in the node's log (`log`,
 * counts only): which went in and on how many sites, that the bot has none yet, or why it starts without them. Never
 * that it is signed in when nothing went in.
 */
export function startWords(
  restored: Restored | undefined,
  fetched: Fetched | undefined,
  off: string | undefined,
  legacy = false,
): { words: string; log: Record<string, unknown> } {
  if (!fetched || !restored) {
    const why = off ?? fetched?.held ?? "the workspace gave none";
    return { words: `It starts without your bot's saved sign-ins: ${why}. What you sign in to now isn't saved.`, log: { loaded: false, why } };
  }
  if (fetched.held) {
    return {
      words: `It starts without your bot's saved sign-ins: ${fetched.held}, so a site it signed in to before asks again.`,
      log: { loaded: false, why: fetched.held },
    };
  }
  if (legacy) {
    // Its browser runs on the bot's profile from before sign-ins were kept in the workspace: signed in to what that
    // profile was, which its end saves for the bot's next sessions.
    return {
      words: "It runs on your bot's browser profile from before, signed in to what it was; its end saves those sign-ins for its next sessions.",
      log: { loaded: true, legacy: true, cookies: restored.cookies, of: restored.of, sites: restored.sites },
    };
  }
  if (restored.of === 0 && !hasSignins(fetched.set)) {
    return { words: "Your bot has no saved sign-ins yet: a site you sign in to now opens signed in in its next sessions.", log: { loaded: true, cookies: 0, of: 0, sites: 0 } };
  }
  const log = { loaded: true, cookies: restored.cookies, of: restored.of, sites: restored.sites, ...(restored.problem ? { problem: restored.problem } : {}) };
  const short = restored.cookies < restored.of ? ` (${restored.cookies} of its ${restored.of} saved cookies went in${restored.problem ? `: ${restored.problem}` : ""})` : "";
  return {
    words:
      `It has your bot's saved sign-ins for ${plural(restored.sites, "site")}${short}: a site it signed in to before opens signed in, ` +
      "unless the site ended that sign-in. What you sign in to now is saved for its next sessions.",
    log,
  };
}

/** What a session's end says of its save, to its agent. */
export function endWords(out: SaveOutcome): string {
  if (!out.saved) return `Its sign-ins were not saved: ${out.why}.`;
  return out.changed ? "Its sign-ins are saved: your bot's next sessions open signed in to them." : "Its sign-ins had nothing new to save.";
}

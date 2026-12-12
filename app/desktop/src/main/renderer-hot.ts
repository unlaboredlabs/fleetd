// Renderer hot updates: a page-only change reaches a running app without a full update. Each release build publishes
// its page alone beside the update feed (renderer.json, signed, and the archive it names; desktop-renderer.yml, its
// own workflow). On each update check the app reads it, and a bundle that is newer than the app, built beside
// the same main and preload (contractOf) and not pulled from the rollout is downloaded, checked against its signature
// and unpacked (renderer-store.ts). From then on app://fleetd/ serves it: new windows and reloads load it, and a
// window already open keeps its page, since that page's files stay served (every bundle of this run, then the built-in
// page's; the build names its files by their hashes). A newer page never reloads an open window: the person's work
// there (a draft, a scroll position, an upload) stays as it is, and the window takes the new page when it is next
// opened or the app next launches. Only a page the windows went back from (below) is moved off, at a quiet moment
// (quietNow) and never while it holds work (heldBy).
//
// A new bundle is on trial until a window's page finishes loading and stays up TRIAL_STABLE_MS; it is then the last
// good one. A window running it whose page dies or doesn't load, or (on trial) whose page logs an error, sends every
// window back to the last good bundle, else the built-in page, and the bundle is never applied here again; so does a
// bundle that went TRIAL_LAUNCHES launches without coming up. The rollout's pull (rollout.json) and the feed's signed
// withdrawal list (renderer-withdrawn.json) send the windows back too, without blaming the page. A sequenced page
// (renderer-bundle.ts) applies only past the highest generation this app took, so stale metadata never goes back.
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { fixtureRequest } from "./hub/fixture";
import { notInUse, RELOAD_WAIT } from "./in-use";
import { assetType, APP_ORIGIN, originOf } from "./origin";
import { pulled } from "./update-stage";
import { refusal, type Bundle, type RendererStore, type Running } from "./renderer-store";
import { parsePayload, type Payload } from "./renderer-bundle";

/** A page that finished loading and stayed up this long ends its bundle's trial. */
export const TRIAL_STABLE_MS = 60_000;

export interface HotDeps {
  readonly store: RendererStore;
  /** The running app's version and contract; read only when a bundle could apply (the contract hashes main's files). */
  readonly running: () => Running;
  /** The directory renderer.json, renderer-withdrawn.json and rollout.json are read from (update-feed.ts). */
  readonly feed: string;
  /** A JSON file, or null when it can't be read. Never rejects. */
  readonly json: (url: string) => Promise<unknown>;
  /** A file's bytes. Rejects when it can't be read. */
  readonly bytes: (url: string) => Promise<Uint8Array>;
  readonly log: (what: string, error?: unknown) => void;
  readonly later: (ms: number, run: () => void) => void;
}

/** What a window shows now: whether it can be reloaded under the person. */
export interface WindowNow {
  readonly visible: boolean;
  readonly minimized: boolean;
}

/**
 * Whether a window can reload onto the new page now: one nobody sees (hidden, minimized, or a closed window's) at once;
 * one on screen once fleetd is not in use (in-use.ts): no input to its windows for RELOAD_WAIT's seconds, the longer
 * while one of them (`focused`) is in front. Typing in another app doesn't hold it; never mid-typing or mid-drag in
 * fleetd, and a page holding what a reload would lose is asked first (reloadUnlessHeld).
 */
export const quietNow = (win: WindowNow, focused: boolean, ownIdleSeconds: number): boolean =>
  !win.visible || win.minimized || notInUse(focused, ownIdleSeconds, RELOAD_WAIT);

/** What main asks a page before reloading it: true or false from its held.ts, null when the page has no such hook. */
export const HELD_QUESTION = "typeof globalThis.fleetdHeldOnReload === 'function' ? globalThis.fleetdHeldOnReload() === true : null";

/**
 * Whether a page's answer to HELD_QUESTION keeps it from reloading. A page with no hook may hold anything, so it waits,
 * unless the windows are going back to the built-in page: a broken bundle's page may never have come up far enough.
 */
export const heldBy = (answer: unknown, goingBack: boolean): boolean => answer === true || (answer !== false && !goingBack);

/** The path under out/renderer an app://fleetd/ URL names ("" is index.html), or null for another origin or a bad path. */
export const pathOf = (url: string): string | null => {
  if (originOf(url) !== APP_ORIGIN) return null;
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(url).pathname);
  } catch {
    return null;
  }
  const path = pathname.replace(/^\/+/u, "");
  return path === "" ? "index.html" : path;
};

/** The folder the hot-update lab makes for each run in the temp folder starts so (perf/hot-lab.ts). */
export const HOT_LAB_RUN = "fleetd-hot-lab-";

/**
 * The hot-update lab's certificate file (perf/hot-lab.ts), or undefined. Only the lab's own build (`labBuild`:
 * HOT_LAB_BUILD) trusts one, and only run as the lab runs it, alone: over a fixture the app resolves (no real hub:
 * fixtureRequest), on a fleetd home (FLEETD_HOME) and a profile (`profile`, its --user-data-dir) side by side in one
 * folder inside the run folder the lab made in the temp folder `temp` (HOT_LAB_RUN*, which holds the certificate too:
 * never a person's state), and with its feed on loopback (FLEETD_BASE_URL http://127.0.0.1:<port>). Any other run of
 * it, every other test build and every release build refuse it.
 */
export const labCertificate = (
  labBuild: boolean,
  env: Readonly<Record<string, string | undefined>>,
  profile: string,
  temp: string = tmpdir(),
): string | undefined => {
  const cert = env["FLEETD_HOT_LAB_CERT"];
  if (!labBuild || cert === undefined || cert.trim() === "" || fixtureRequest(env, false).kind !== "fixture") return undefined;
  const home = env["FLEETD_HOME"] ?? "";
  if (!isAbsolute(home) || !isAbsolute(profile) || !isAbsolute(cert) || !isAbsolute(temp)) return undefined;
  const lab = dirname(resolve(home));
  const run = dirname(lab);
  if (lab !== dirname(resolve(profile)) || resolve(home) === resolve(profile)) return undefined;
  if (dirname(run) !== resolve(temp) || !basename(run).startsWith(HOT_LAB_RUN) || dirname(resolve(cert)) !== run) return undefined;
  let feed: URL;
  try {
    feed = new URL(env["FLEETD_BASE_URL"] ?? "");
  } catch {
    return undefined;
  }
  return feed.protocol === "http:" && feed.hostname === "127.0.0.1" ? cert : undefined;
};

export class RendererHot {
  readonly #deps: HotDeps;
  #active: Bundle | null;
  /** Every bundle loaded this run, newest first: an open page's files are served from them. */
  #kept: Array<Bundle>;
  /** Each page's bundle (its key; null for the built-in page), by its webContents id. */
  readonly #pages = new Map<number, string | null>();
  #checking: Promise<void> | null = null;
  #switched = new Set<() => void>();
  #back = false;
  /** The bundles the windows went back from (failed, pulled or withdrawn), by key: open pages on them move off. */
  readonly #left = new Set<string>();
  /**
   * The bundles of this run out of their trial (their page came up and stayed up since it was last taken), by key: an
   * error card doesn't fail one. A bundle taken again (signed again later) is on trial again, whatever it did before.
   */
  readonly #trusted = new Set<string>();

  constructor(deps: HotDeps, launched: Bundle | null) {
    this.#deps = deps;
    this.#active = launched;
    this.#kept = launched === null ? [] : [launched];
    if (launched !== null && deps.store.state.confirmed) this.#trusted.add(launched.key);
  }

  /** The version of the page new windows load, or null for the built-in page. */
  version(): string | null {
    return this.#active?.payload.version ?? null;
  }

  /** The bundle new windows load, by its key (renderer-store.ts keyOf), or null for the built-in page. */
  key(): string | null {
    return this.#active?.key ?? null;
  }

  /** Whether the windows went back (a failed, pulled or withdrawn page) rather than on to a newer one. */
  goingBack(): boolean {
    return this.#active === null || this.#back;
  }

  /** Called when the page new windows load changes; open pages on one the windows went back from must move (`leaving`). */
  onSwitch(listener: () => void): void {
    this.#switched.add(listener);
  }

  #switch(to: Bundle | null, back: boolean): void {
    if (to?.key === this.#active?.key) return;
    if (back && this.#active !== null) this.#left.add(this.#active.key);
    if (to !== null) this.#left.delete(to.key);
    this.#active = to;
    this.#back = back;
    if (to !== null && !this.#kept.some((b) => b.key === to.key)) this.#kept.unshift(to);
    // Going back is to a good bundle, out of its trial; a bundle just taken is on trial, even one that was out of it.
    if (to !== null && this.#deps.store.state.confirmed) this.#trusted.add(to.key);
    else if (to !== null) this.#trusted.delete(to.key);
    for (const listener of this.#switched) listener();
  }

  /**
   * The response for an app://fleetd/ request, or null for the built-in page's. An HTML page comes from the active
   * bundle only; any other file from the active one, else the newest of this run's bundles that has it.
   */
  async serve(url: string): Promise<Response | null> {
    const path = pathOf(url);
    if (path === null) return null;
    const html = path.endsWith(".html");
    const from = html ? (this.#active === null ? [] : [this.#active]) : this.#active === null ? this.#kept : [this.#active, ...this.#kept];
    for (const bundle of from) {
      const data = await bundle.read(path);
      if (data !== null) return new Response(new Uint8Array(data), { headers: { "content-type": assetType(path) ?? "application/octet-stream" } });
    }
    return null;
  }

  /** Reads the feed and takes a bundle that applies; at most one at a time. Never rejects. */
  check(): Promise<void> {
    this.#checking ??= this.#check()
      .catch((error: unknown) => this.#deps.log("Checking for a new window page failed", error))
      .finally(() => {
        this.#checking = null;
      });
    return this.#checking;
  }

  async #check(): Promise<void> {
    const { feed, json, store, running } = this.#deps;
    const [manifest, withdrawn, rollout] = await Promise.all([
      json(`${feed}/renderer.json`),
      json(`${feed}/renderer-withdrawn.json`),
      json(`${feed}/rollout.json`),
    ]);
    // A withdrawal list that checks out is kept (renderer-store.ts); one missing or forged changes nothing.
    if (withdrawn !== null) store.withdrawals(withdrawn);
    // Unsigned fields first, only to skip a download: install checks the signature before anything is written.
    const candidate = typeof manifest === "object" && manifest !== null ? parsePayload(String((manifest as { payload?: unknown }).payload)) : null;
    const gone = (p: Payload): boolean => store.state.revoked.includes(p.sha256) || (rollout !== null && pulled(rollout, p.version));
    // The rollout pulled, or the feed withdrew, the page the windows load: back to the last good one, else the app's own.
    // One pulled or withdrawn that they would go back to is no longer the way back, even while the one they load is fine.
    const active = this.#active;
    const back = store.withdraw(running, gone);
    if (active !== null && gone(active.payload)) {
      this.#deps.log(`The window page ${active.payload.version} was pulled or withdrawn; back to ${back?.payload.version ?? "the app's own"}`);
      this.#switch(back, true);
    }
    // An open page on an older bundle of this run that is gone now moves off it too.
    const left = this.#left.size;
    for (const b of this.#kept) if (b.key !== this.#active?.key && gone(b.payload)) this.#left.add(b.key);
    if (this.#left.size > left) for (const listener of this.#switched) listener();
    if (candidate === null) return;
    // The same archive signed again, under a later generation: the page stays, and the generation counts.
    if (this.#active !== null && candidate.sha256 === this.#active.payload.sha256) {
      store.reissued(manifest, this.#active.payload);
      return;
    }
    const why = (): string | null => refusal(candidate, running(), store.state, gone(candidate), this.#active?.payload ?? null);
    if (why() !== null) return;
    await this.#take(manifest, candidate, why);
  }

  async #take(manifest: unknown, candidate: Payload, why: () => string | null): Promise<void> {
    const archive = await this.#deps.bytes(`${this.#deps.feed}/${candidate.file}`);
    // A window may have died on this very page while it downloaded (an older page of this run signed again).
    const late = why();
    if (late !== null) {
      this.#deps.log(`The window page ${candidate.version} wasn't taken: ${late}`);
      return;
    }
    const bundle = this.#deps.store.install(manifest, archive);
    if (bundle instanceof Error) {
      this.#deps.log(`The window page ${candidate.version} wasn't taken`, bundle);
      return;
    }
    this.#deps.log(`The window page ${bundle.payload.version} is in; new windows and the next launch load it, open ones keep theirs`);
    this.#switch(bundle, false);
  }

  /** A window's page started loading: it loads the active bundle. */
  pageStarted(id: number): void {
    this.#pages.set(id, this.key());
  }

  pageGone(id: number): void {
    this.#pages.delete(id);
  }

  /** Whether the window's page came from a bundle this app took (not the built-in page). */
  onBundle(id: number): boolean {
    return (this.#pages.get(id) ?? null) !== null;
  }

  /** The version of the page in the window (the one it last painted), or null for the built-in page or no page. */
  pageVersion(id: number): string | null {
    const key = this.#pages.get(id) ?? null;
    return key === null ? null : (this.#kept.find((b) => b.key === key)?.payload.version ?? null);
  }

  /**
   * Whether the window's page is on a bundle the windows went back from (failed, pulled or withdrawn), so it should
   * reload onto the active one at a quiet moment. A page on an older or newer good bundle, or the built-in page, stays.
   */
  leaving(id: number): boolean {
    const key = this.#pages.get(id) ?? null;
    return key !== null && this.#left.has(key);
  }

  /** The page in a window died or didn't load: its bundle failed, the active one or an older one of this run. */
  pageFailed(id: number, what: string): void {
    this.#fail(id, what, false);
  }

  /** The page logged an error (an error card): its bundle fails only while on trial. */
  pageError(id: number): void {
    this.#fail(id, "logged an error", true);
  }

  #fail(id: number, what: string, onlyOnTrial: boolean): void {
    const key = this.#pages.get(id) ?? null;
    const active = this.#active;
    if (key === null) return;
    const { store } = this.#deps;
    if (key !== active?.key) {
      // A page on an older bundle of this run died or didn't load: that bundle failed too, and is never gone back to or
      // taken again. The page new windows load stays; the other open pages on the failed one move off at a quiet moment.
      const failed = this.#kept.find((b) => b.key === key);
      // One the windows already left (failed, pulled or withdrawn) is moving off already. An error card fails one only
      // while it is on trial: a newer page came in before it stayed up long enough.
      if (failed === undefined || this.#left.has(key) || (onlyOnTrial && this.#trusted.has(key))) return;
      store.fail(failed.payload, this.#deps.running);
      this.#deps.log(`The window page ${failed.payload.version} ${what}; its windows move to ${this.version() ?? "the app's own page"}, and it won't be taken again`);
      this.#left.add(key);
      for (const listener of this.#switched) listener();
      return;
    }
    if (onlyOnTrial && store.state.confirmed) return;
    const { version } = active.payload;
    const back = store.fail(active.payload, this.#deps.running);
    this.#deps.log(`The window page ${version} ${what}; back to ${back?.payload.version ?? "the app's own page"}, and ${version} won't be taken again`);
    this.#switch(back, true);
  }

  /** The page finished loading: once it stays up TRIAL_STABLE_MS, its bundle is out of its trial. */
  pageReady(id: number): void {
    const key = this.#pages.get(id) ?? null;
    if (key === null || key !== this.key() || this.#deps.store.state.confirmed) return;
    this.#deps.later(TRIAL_STABLE_MS, () => {
      if (this.#pages.get(id) !== key || this.key() !== key) return;
      this.#deps.store.confirm(key);
      this.#trusted.add(key);
    });
  }
}

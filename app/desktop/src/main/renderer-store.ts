// The renderer bundles this app downloaded (renderer-hot.ts), on disk under <userData>/renderer: one directory per
// bundle (its signed manifest.json and its files), and state.json, which says which one the app's windows load, the
// last one whose page came up and stayed up here (where a failed, withdrawn or pulled one goes back to, offline too),
// which ones failed here and what the feed withdrew. No electron: unit-tested on a temporary directory.
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { compareVersions } from "../shared/pairing";
import { sequenced, sha256, unpack, verifyManifest, verifyWithdrawn, type Payload } from "./renderer-bundle";

/** A bundle the app ran this many launches without its page once coming up for good is taken for broken. */
export const TRIAL_LAUNCHES = 3;
/** Kept so a bundle that failed here is never downloaded again; the oldest go past this many. */
const BAD_KEPT = 20;
/** Pages that came up and stayed up here kept on disk, newest first: the active one and the one before it. */
const GOOD_KEPT = 2;
/** What the running app is: its version, contractOf its main and preload, and its Electron. */
export interface Running {
  readonly version: string;
  readonly contract: string;
  readonly electron: string;
}

/**
 * The shell as misfit and refusal read it: Running, or what a caller that knows no Electron passes (the publication's
 * shell tests, fleetd/test/desktop_shell.test.ts, match its served-page check to refusal). Without one no sequenced
 * page fits; an unsequenced page is judged as before.
 */
export type Shell = Omit<Running, "electron"> & Partial<Pick<Running, "electron">>;

export interface State {
  /** The bundle the windows load, by its key (keyOf); null for the page the app was built with. */
  readonly active: string | null;
  /** The active bundle's page came up and stayed up (renderer-hot.ts): it is out of its trial. */
  readonly confirmed: boolean;
  /** Launches the active bundle has had while on trial. */
  readonly launches: number;
  /** Pages that failed here, never applied again: an unsequenced page by its version, a sequenced one by its SHA-256. */
  readonly bad: ReadonlyArray<string>;
  /**
   * The last bundles whose page came up and stayed up here, by key, newest first (GOOD_KEPT): what a failed or
   * withdrawn one goes back to, the one before when that one is it.
   */
  readonly good: ReadonlyArray<string>;
  /** The highest generation this app took: a sequenced page at or below it is never taken again. */
  readonly highest: number;
  /** Archives, by SHA-256, a signed withdrawal list (renderer-withdrawn.json) named. */
  readonly revoked: ReadonlyArray<string>;
}

const EMPTY: State = { active: null, confirmed: false, launches: 0, bad: [], good: [], highest: 0, revoked: [] };

/** A bundle on disk, its files checked against its signed list as they are read. */
export interface Bundle {
  readonly payload: Payload;
  /** Its key (keyOf), which state.json names it by. */
  readonly key: string;
  readonly dir: string;
  /** The file at `path` (out/renderer's), or null when the bundle has none, or its bytes on disk aren't the signed ones. */
  read(path: string): Promise<Buffer | null>;
}

/** What a failure is held against: an unsequenced page's version, a sequenced page's archive (two builds can share a number). */
export const blameOf = (payload: Payload): string => (sequenced(payload) ? payload.sha256 : payload.version);

/**
 * Why `payload` can't run in this app at all, or null when it can: it must be newer than the app (the app's own page
 * is at least as new otherwise), built beside the same main and preload, a sequenced page for the same Electron, and
 * neither failed here nor withdrawn. Checked at each launch for the bundle the windows load, offline as online.
 */
export const misfit = (payload: Payload, running: Shell, state: Pick<State, "bad"> & Partial<Pick<State, "revoked">>): string | null => {
  if (compareVersions(payload.version, running.version) !== 1) return "not newer than this app";
  if (payload.contract !== running.contract) return "built for another main process and preload: waiting for the full update";
  if (sequenced(payload) && payload.electron !== running.electron) return `built for Electron ${payload.electron}: waiting for the full update`;
  if (state.bad.includes(blameOf(payload))) return "failed here before";
  if ((state.revoked ?? []).includes(payload.sha256)) return "withdrawn";
  return null;
};

/**
 * Why `payload` won't replace `active` (the page the windows load, null for the app's own) over `running`, or null
 * when it does. Besides fitting (misfit): a sequenced page above every generation this app took, so stale metadata
 * never takes an app back; an unsequenced one newer than the active page, and never once the app took a sequenced one.
 */
export const refusal = (
  payload: Payload,
  running: Shell,
  state: Pick<State, "bad"> & Partial<Pick<State, "revoked" | "highest">>,
  pulled: boolean,
  active: Payload | null = null,
): string | null => {
  const misfits = misfit(payload, running, state);
  if (misfits !== null) return misfits;
  if (sequenced(payload)) {
    if (payload.generation <= (state.highest ?? 0)) return "not past the newest page this app took";
  } else if ((state.highest ?? 0) > 0) return "unsequenced, and this app takes sequenced pages";
  else if (active !== null && compareVersions(payload.version, active.version) !== 1) return "not newer than the page the windows load";
  if (pulled) return "pulled from the rollout";
  return null;
};

const versionPrefix = (version: string): string => `${version.replace(/[^\w.-]/gu, "_")}-`;

/** A bundle's key, and its directory's name: its version and archive, so two archives under one number never mix. */
export const keyOf = (payload: Payload): string => `${versionPrefix(payload.version)}${payload.sha256.slice(0, 16)}`;

const bundleAt = (dir: string, payload: Payload): Bundle => ({
  payload,
  key: keyOf(payload),
  dir,
  read: async (path) => {
    const want = Object.hasOwn(payload.files, path) ? payload.files[path] : undefined;
    if (want === undefined) return null;
    try {
      const data = await readFile(join(dir, "files", path));
      return sha256(data) === want ? data : null;
    } catch {
      return null;
    }
  },
});

/** Whether every file of `bundle` is on disk as signed: a page missing one would load without it (a blank window). */
const intact = (bundle: Bundle): boolean =>
  Object.entries(bundle.payload.files).every(([path, want]) => {
    try {
      return sha256(readFileSync(join(bundle.dir, "files", path))) === want;
    } catch {
      return false;
    }
  });

const strings = (v: unknown): Array<string> => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export class RendererStore {
  readonly #root: string;
  readonly #certificate: string;
  #state: State;

  constructor(root: string, certificate: string) {
    this.#root = root;
    this.#certificate = certificate;
    this.#state = this.#read();
  }

  get state(): State {
    return this.#state;
  }

  #read(): State {
    try {
      const raw = JSON.parse(readFileSync(join(this.#root, "state.json"), "utf8")) as Record<string, unknown>;
      const { active, confirmed, launches, bad, good, highest, revoked } = raw;
      return {
        active: typeof active === "string" ? active : null,
        confirmed: confirmed === true,
        launches: typeof launches === "number" && Number.isFinite(launches) ? launches : 0,
        bad: strings(bad),
        good: strings(good).slice(0, GOOD_KEPT),
        highest: typeof highest === "number" && Number.isSafeInteger(highest) && highest > 0 ? highest : 0,
        revoked: strings(revoked),
      };
    } catch {
      return EMPTY;
    }
  }

  #write(next: State): void {
    this.#state = next;
    try {
      mkdirSync(this.#root, { recursive: true });
      const tmp = join(this.#root, `state.json.${randomBytes(4).toString("hex")}`);
      writeFileSync(tmp, `${JSON.stringify(next)}\n`);
      renameSync(tmp, join(this.#root, "state.json"));
    } catch (error) {
      console.warn("couldn't keep the renderer state:", error instanceof Error ? error.message : error);
    }
  }

  /**
   * The bundle `key` names on disk, once its manifest's signature checks out again; else null. A state.json an
   * earlier app wrote names the bundle by its version alone.
   */
  #open(key: string): Bundle | null {
    let names: Array<string>;
    try {
      names = readdirSync(this.#root);
    } catch {
      return null;
    }
    const legacy = versionPrefix(key);
    for (const name of names) {
      if (name !== key && !name.startsWith(legacy)) continue;
      const dir = join(this.#root, name);
      let body: unknown;
      try {
        body = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
      } catch {
        continue;
      }
      const payload = verifyManifest(body, this.#certificate);
      if (payload !== null && name === keyOf(payload) && (name === key || payload.version === key)) return bundleAt(dir, payload);
    }
    return null;
  }

  /**
   * The windows go back to the newest bundle whose page came up and stayed up here that is still on disk whole, still
   * fits this app (misfit), isn't the active one and that `gone` doesn't rule out; else to the app's own page. Never
   * blames the bundle left. Good bundles that no longer fit, or whose files are damaged, are forgotten.
   */
  #back(running: () => Running, gone: (payload: Payload) => boolean = () => false): Bundle | null {
    const s = this.#state;
    const kept: Array<string> = [];
    let to: Bundle | null = null;
    for (const key of s.good) {
      if (key === s.active) continue;
      const bundle = this.#open(key);
      if (bundle === null || misfit(bundle.payload, running(), s) !== null || !intact(bundle)) continue;
      kept.push(key);
      if (to === null && !gone(bundle.payload)) to = bundle;
    }
    this.#write({ ...s, active: to?.key ?? null, confirmed: to !== null, launches: 0, good: kept });
    return to;
  }

  /**
   * At launch: the bundle the windows load, or null for the built-in page. Works offline: only what is on disk counts.
   * A bundle on trial counts this launch, and one past TRIAL_LAUNCHES fails; one that no longer fits (the app updated
   * past it, or to another main or Electron) or whose files are gone gives way to the last good one (#back). Every
   * other directory but the last good one's is removed.
   */
  launch(running: () => Running): Bundle | null {
    const s = this.#state;
    let bundle = s.active === null ? null : this.#open(s.active);
    if (s.active !== null) {
      if (bundle === null || misfit(bundle.payload, running(), s) !== null) {
        bundle = this.#back(running);
      } else if (!s.confirmed && s.launches + 1 > TRIAL_LAUNCHES) {
        bundle = this.fail(bundle.payload, running);
      } else if (!s.confirmed) {
        this.#write({ ...s, launches: s.launches + 1 });
      }
    }
    // The good bundles stay on disk while they are there: the way back from a page that fails, offline too.
    const good = this.#state.good.map((key) => this.#open(key)).filter((b): b is Bundle => b !== null);
    if (good.length !== this.#state.good.length) this.#write({ ...this.#state, good: good.map((b) => b.key) });
    void this.#prune([bundle?.dir, ...good.map((b) => b.dir)].filter((d): d is string => d !== undefined)).catch((error: unknown) =>
      console.warn("couldn't remove old renderer bundles:", error),
    );
    return bundle;
  }

  /**
   * Notes a withdrawal list (renderer-withdrawn.json), once its signature checks out: its archives, all of them, join
   * every one an earlier signed list named and stay past it, so none is ever served again (only lists our key signed
   * add to them), and its floor raises the generation a page must pass. Whether it checked out.
   */
  withdrawals(body: unknown): boolean {
    const list = verifyWithdrawn(body, this.#certificate);
    if (list === null) return false;
    const s = this.#state;
    const current = new Set(list.withdrawn);
    if ([...current].some((r) => !s.revoked.includes(r)) || list.floor > s.highest) {
      this.#write({ ...s, revoked: [...new Set([...s.revoked, ...current])], highest: Math.max(s.highest, list.floor) });
    }
    return true;
  }

  /** Unpacks `archive` (checked against its signed manifest `body`) beside the others and makes it the active bundle, on trial. */
  install(body: unknown, archive: Uint8Array): Bundle | Error {
    const payload = verifyManifest(body, this.#certificate);
    if (payload === null) return new Error("the manifest's signature doesn't check out");
    if (archive.length !== payload.size || sha256(archive) !== payload.sha256) return new Error("the download doesn't match the manifest");
    const key = keyOf(payload);
    const dir = join(this.#root, key);
    const taken = (): State => ({ ...this.#state, active: key, confirmed: false, launches: 1, highest: Math.max(this.#state.highest, payload.generation ?? 0) });
    // Already here (taken before, then left for another page): the same files, which an open window may be reading.
    // Unless one is damaged on disk: then the checked download replaces them.
    const held = this.#open(key);
    if (held !== null && held.dir === dir && intact(held)) {
      this.#write(taken());
      return held;
    }
    const files = unpack(archive, payload.files);
    if (files instanceof Error) return files;
    const tmp = join(this.#root, `.tmp-${randomBytes(6).toString("hex")}`);
    try {
      for (const [path, data] of files) {
        const file = join(tmp, "files", path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, data);
      }
      writeFileSync(join(tmp, "manifest.json"), JSON.stringify(body));
      rmSync(dir, { recursive: true, force: true });
      renameSync(tmp, dir);
    } catch (error) {
      rmSync(tmp, { recursive: true, force: true });
      return error instanceof Error ? error : new Error(String(error));
    }
    this.#write(taken());
    return bundleAt(dir, payload);
  }

  /**
   * The active bundle's archive signed again under a later generation (the feed going back to it): once its signature
   * checks out, that generation is the one a page must pass, so an older page the app missed never comes after it.
   * Nothing reloads: the files are the same.
   */
  reissued(body: unknown, active: Payload): void {
    const payload = verifyManifest(body, this.#certificate);
    const s = this.#state;
    if (payload === null || payload.sha256 !== active.sha256 || !sequenced(payload) || payload.generation <= s.highest) return;
    this.#write({ ...s, highest: payload.generation });
  }

  /** The active bundle's page came up and stayed up: out of its trial, and the newest one to go back to. */
  confirm(key: string): void {
    const s = this.#state;
    if (s.active === key && !s.confirmed) this.#write({ ...s, confirmed: true, launches: 0, good: [key, ...s.good.filter((g) => g !== key)].slice(0, GOOD_KEPT) });
  }

  /**
   * `payload`'s page failed: never applied again. When the windows load it they go back to the last good bundle, or
   * the built-in page; the bundle they load now is returned.
   */
  fail(payload: Payload, running: () => Running): Bundle | null {
    const s = this.#state;
    const blame = blameOf(payload);
    const key = keyOf(payload);
    this.#write({ ...s, bad: s.bad.includes(blame) ? s.bad : [...s.bad, blame].slice(-BAD_KEPT), good: s.good.filter((g) => g !== key) });
    if (s.active !== key) return s.active === null ? null : this.#open(s.active);
    return this.#back(running);
  }

  /**
   * Away from pages the feed no longer serves (`gone`: pulled or withdrawn) without blaming them: a good bundle `gone`
   * rules out is no longer one to go back to, and the windows on one go back to the last good bundle when `gone`
   * spares it, else to the built-in page. The bundle they load now.
   */
  withdraw(running: () => Running, gone: (payload: Payload) => boolean): Bundle | null {
    const before = this.#state;
    const spared = before.good.filter((key) => {
      if (key === before.active) return true;
      const bundle = this.#open(key);
      return bundle === null || !gone(bundle.payload);
    });
    if (spared.length !== before.good.length) this.#write({ ...before, good: spared });
    const s = this.#state;
    const active = s.active === null ? null : this.#open(s.active);
    if (active === null || !gone(active.payload)) return active;
    return this.#back(running, gone);
  }

  /** Removes every bundle directory but `keep`'s. */
  async #prune(keep: ReadonlyArray<string>): Promise<void> {
    let names: Array<string>;
    try {
      names = readdirSync(this.#root);
    } catch {
      return;
    }
    const retired: Array<string> = [];
    for (const name of names) {
      const dir = join(this.#root, name);
      if (name === "state.json" || keep.includes(dir)) continue;
      const trash = join(this.#root, `.tmp-${randomBytes(6).toString("hex")}`);
      renameSync(dir, trash);
      retired.push(trash);
    }
    for (const dir of retired) await rm(dir, { recursive: true, force: true });
  }
}

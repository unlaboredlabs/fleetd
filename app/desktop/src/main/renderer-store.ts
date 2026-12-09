// The renderer bundles this app downloaded (renderer-hot.ts), on disk under <userData>/renderer: one directory per
// bundle (its signed manifest.json and its files), and state.json, which says which one the app's windows load and
// which ones failed here. No electron: unit-tested on a temporary directory.
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { compareVersions } from "../shared/pairing";
import { sha256, unpack, verifyManifest, type Payload } from "./renderer-bundle";

/** A bundle the app ran this many launches without its page once coming up for good is taken for broken. */
export const TRIAL_LAUNCHES = 3;
/** Kept so a bundle that failed here is never downloaded again; the oldest go past this many. */
const BAD_KEPT = 20;

/** What the running app is: its version and contractOf its main and preload. */
export interface Running {
  readonly version: string;
  readonly contract: string;
}

export interface State {
  /** The bundle the windows load, by version; null for the page the app was built with. */
  readonly active: string | null;
  /** The active bundle's page came up and stayed up (renderer-hot.ts): it is out of its trial. */
  readonly confirmed: boolean;
  /** Launches the active bundle has had while on trial. */
  readonly launches: number;
  /** Versions whose page failed here: never applied again. */
  readonly bad: ReadonlyArray<string>;
}

const EMPTY: State = { active: null, confirmed: false, launches: 0, bad: [] };

/** A bundle on disk, its files checked against its signed list as they are read. */
export interface Bundle {
  readonly payload: Payload;
  readonly dir: string;
  /** The file at `path` (out/renderer's), or null when the bundle has none, or its bytes on disk aren't the signed ones. */
  read(path: string): Promise<Buffer | null>;
}

/** Why `payload` won't apply over `running`, or null when it does. */
export const refusal = (payload: Payload, running: Running, state: Pick<State, "bad">, pulled: boolean): string | null => {
  if (compareVersions(payload.version, running.version) !== 1) return "not newer than this app";
  if (payload.contract !== running.contract) return "built for another main process and preload: waiting for the full update";
  if (state.bad.includes(payload.version)) return "failed here before";
  if (pulled) return "pulled from the rollout";
  return null;
};

const dirOf = (payload: Payload): string => `${payload.version.replace(/[^\w.-]/gu, "_")}-${payload.sha256.slice(0, 16)}`;

const bundleAt = (dir: string, payload: Payload): Bundle => ({
  payload,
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
      const raw = JSON.parse(readFileSync(join(this.#root, "state.json"), "utf8")) as Partial<State>;
      return {
        active: typeof raw.active === "string" ? raw.active : null,
        confirmed: raw.confirmed === true,
        launches: typeof raw.launches === "number" && Number.isFinite(raw.launches) ? raw.launches : 0,
        bad: Array.isArray(raw.bad) ? raw.bad.filter((v): v is string => typeof v === "string") : [],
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

  /** The bundle of `version` on disk, once its manifest's signature checks out again; else null. */
  #open(version: string): Bundle | null {
    let names: Array<string>;
    try {
      names = readdirSync(this.#root);
    } catch {
      return null;
    }
    for (const name of names) {
      const dir = join(this.#root, name);
      let body: unknown;
      try {
        body = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
      } catch {
        continue;
      }
      const payload = verifyManifest(body, this.#certificate);
      if (payload !== null && payload.version === version && name === dirOf(payload)) return bundleAt(dir, payload);
    }
    return null;
  }

  /**
   * At launch: the bundle the windows load, or null for the built-in page. A bundle on trial counts this launch, and
   * one past TRIAL_LAUNCHES, one that no longer applies (the app updated past it, or to another main) or one whose
   * files are gone goes. Directories of other bundles are removed.
   */
  launch(running: () => Running): Bundle | null {
    const s = this.#state;
    let bundle = s.active === null ? null : this.#open(s.active);
    if (s.active !== null) {
      if (bundle === null || refusal(bundle.payload, running(), s, false) !== null) {
        this.#write({ ...s, active: null, confirmed: false, launches: 0 });
        bundle = null;
      } else if (!s.confirmed && s.launches + 1 > TRIAL_LAUNCHES) {
        this.fail(s.active);
        bundle = null;
      } else if (!s.confirmed) {
        this.#write({ ...s, launches: s.launches + 1 });
      }
    }
    this.#prune(bundle === null ? [] : [bundle.dir]);
    return bundle;
  }

  /** Unpacks `archive` (checked against its signed manifest `body`) beside the others and makes it the active bundle, on trial. */
  install(body: unknown, archive: Uint8Array): Bundle | Error {
    const payload = verifyManifest(body, this.#certificate);
    if (payload === null) return new Error("the manifest's signature doesn't check out");
    if (archive.length !== payload.size || sha256(archive) !== payload.sha256) return new Error("the download doesn't match the manifest");
    const dir = join(this.#root, dirOf(payload));
    // Already here (taken before, then left for the built-in page): the same files, which an open window may be reading.
    const held = this.#open(payload.version);
    if (held !== null && held.dir === dir) {
      this.#write({ ...this.#state, active: payload.version, confirmed: false, launches: 1 });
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
    this.#write({ ...this.#state, active: payload.version, confirmed: false, launches: 1 });
    return bundleAt(dir, payload);
  }

  /** The active bundle's page came up and stayed up. */
  confirm(version: string): void {
    if (this.#state.active === version && !this.#state.confirmed) this.#write({ ...this.#state, confirmed: true, launches: 0 });
  }

  /** `version`'s page failed: never applied again, and the windows go back to the built-in page. */
  fail(version: string): void {
    const s = this.#state;
    const bad = s.bad.includes(version) ? s.bad : [...s.bad, version].slice(-BAD_KEPT);
    this.#write({ ...s, bad, ...(s.active === version ? { active: null, confirmed: false, launches: 0 } : {}) });
  }

  /** Back to the built-in page without blaming the bundle (pulled from the rollout). */
  deactivate(): void {
    if (this.#state.active !== null) this.#write({ ...this.#state, active: null, confirmed: false, launches: 0 });
  }

  /** Removes every bundle directory but `keep`'s. */
  #prune(keep: ReadonlyArray<string>): void {
    let names: Array<string>;
    try {
      names = readdirSync(this.#root);
    } catch {
      return;
    }
    for (const name of names) {
      const dir = join(this.#root, name);
      if (name === "state.json" || keep.includes(dir)) continue;
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

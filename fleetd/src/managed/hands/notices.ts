// What the system says of changes in the folders: only where to look, never what is there. The notice is queued before
// the one who made the change goes on, so one reading at a command's end knows of all it did. All but what was written
// through a memory map: of that the only notice is that the file was closed, and it can come a few milliseconds after the
// program has ended. So the files that were opened and not closed yet are known here too, for a look at their time.
import { readSync } from "node:fs";
import { attachEbadf, closeLongFd, IN, inotify, inspectEbadf, longFd, tagError, watch } from "./libc.ts";

/** How much may have changed: rights and times, what a name stands for, a file's bytes, or those with the same time. */
export const TOUCHED = 0;
/** Check as for a changed name, but only because the file was open or notices overflowed. */
export const CHECK = 1;
export const NAMED = 2;
export const WRITTEN = 3;
export const MAPPED = 4;
export type Change = typeof TOUCHED | typeof CHECK | typeof NAMED | typeof WRITTEN | typeof MAPPED;

const CHANGED = IN.MODIFY | IN.ATTRIB | IN.CLOSE_WRITE | IN.MOVED_FROM | IN.MOVED_TO | IN.CREATE | IN.DELETE;
/** It was closed, or no notice under this name will say so. */
const LET_GO = IN.CLOSE_WRITE | IN.CLOSE_NOWRITE | IN.MOVED_FROM | IN.DELETE;
const EVERY = CHANGED | IN.OPEN | IN.CLOSE_NOWRITE | IN.ONLYDIR;
const HEAD = 16;
export const FOLDER_LIMIT_MS = 10_000;
const QUIET_MS = 200;

export class Notices {
  readonly #fd = inotify();
  readonly #id = longFd(this.#fd);
  readonly #folders = new Map<number, string>();
  readonly #buffer = Buffer.alloc(256 << 10);
  /** Paths to look at. */
  readonly paths = new Map<string, Change>();
  /** A replacement can give a directory the same FUSE node ID, even while the old one is open. */
  readonly #foldersChanged = new Map<string, { first: number; last: number }>();
  /** Files opened that weren't closed since, by their folder's watch and their name. */
  readonly #open = new Set<string>();
  /** Some notices were lost, or a folder has no watch: only a look at everything finds what changed. */
  lost = false;
  #blind = false;
  #closed = false;

  get blind(): boolean {
    return this.#blind;
  }

  /** A lookup alone can keep a removed FUSE directory alive across a replacement. */
  readonly fuse = new Set<string>();

  #onFuse(path: string): boolean {
    for (const root of this.fuse) if (path === root || path.startsWith(root + "/")) return true;
    return false;
  }

  // New subtrees can hide a checkout even when sibling notices are coalesced.
  readonly packageDirs = new Map<string, string>();
  packageDir(path: string, root: string): void {
    // A long-running writer can create unbounded names. Beyond the cap
    // remember only the enclosing package root for the next search.
    if (!this.packageDirs.has(root)) this.packageDirs.set(this.packageDirs.size < 4096 ? path : root, root);
  }

  // Only directories Git already proved wholly ignored, including the index.
  // Keep the original debt time when another change arrives under the same name.
  readonly ignored = new Map<string, { first: number; last: number }>();
  recheck?: "index" | "rules";
  running = () => false;
  detached = () => false;

  resting(path: string): boolean {
    if (!this.ignored.size || (!this.running() && !this.detached())) return false;
    for (let at = path; at; at = at.slice(0, at.lastIndexOf("/"))) {
      const entry = this.ignored.get(at);
      if (entry) {
        if (this.running()) return true;
        const now = Date.now();
        return now - entry.first < 60_000 || now - entry.last < 5_000;
      }
    }
    return false;
  }

  get paused(): boolean {
    if (this.lost || this.recheck) for (const root of this.ignored.keys()) if (this.resting(root)) return true;
    if (this.ignored.size) for (const path of this.paths.keys()) if (this.resting(path)) return true;
    return false;
  }

  /** Keep the pause until Git answers, even when the change came from the keeper. */
  gitChanged(path: string): boolean {
    if (!this.ignored.size) return false;
    const index = path.endsWith("/.git/index") ? path.slice(0, -11) : undefined;
    const rules = path.endsWith("/.gitignore") ? path.slice(0, -11)
      : path.endsWith("/.git/config") ? path.slice(0, -12)
      : path.endsWith("/.git/info") ? path.slice(0, -10)
      : path.endsWith("/.git/info/exclude") ? path.slice(0, -18)
      : path.endsWith("/.git") ? path.slice(0, -5)
      : undefined;
    if (index === undefined && rules === undefined) return false;
    const scope = (rules ?? index)! + "/";
    for (const root of this.ignored.keys()) {
      if (!root.startsWith(scope)) continue;
      if (rules !== undefined) this.recheck = "rules";
      else this.recheck ??= "index";
      return true;
    }
    return false;
  }

  #change(folder: string, name: string, path: string, mask: number, now: number): void {
    // When rm descends, names in a folder disappear before its own name does.
    if (mask & (IN.DELETE | IN.MOVED_FROM) && !this.fuse.has(folder) && this.#onFuse(folder)) {
      this.#foldersChanged.set(folder, { first: this.#foldersChanged.get(folder)?.first ?? now, last: now });
    }
    if (!this.ignored.size) return;
    this.gitChanged(path);
    for (const [root, times] of this.ignored) {
      const checkout = name === ".git" && (root === folder || root.startsWith(folder + "/") || folder.startsWith(root + "/"));
      const file = path === root && !(mask & IN.ISDIR) && mask & (IN.CREATE | IN.MOVED_TO);
      const moved = root.startsWith(path + "/") && mask & (IN.MOVED_FROM | IN.MOVED_TO | IN.DELETE);
      if (checkout || file || moved) {
        this.ignored.delete(root);
        this.add(root, NAMED);
      } else if (path === root || path.startsWith(root + "/")) {
        times.last = now;
        if (mask & IN.ISDIR) {
          if (mask & (IN.CREATE | IN.MOVED_TO)) this.packageDir(path, root);
          if (mask & (IN.DELETE | IN.MOVED_FROM)) this.packageDirs.delete(path);
        }
      }
    }
  }

  get waiting(): boolean {
    for (const path of this.#foldersChanged.keys()) if (this.#onFuse(path) && !this.resting(path)) return true;
    return false;
  }

  queued(path: string): boolean {
    if (this.#foldersChanged.size) {
      for (let at = path; at; at = at.slice(0, at.lastIndexOf("/"))) {
        if (this.#foldersChanged.has(at)) return true;
      }
    }
    return false;
  }

  /** Watches a folder, before what is in it is listed. A folder that moved keeps its watch, and gets its new path here. */
  watch(path: string, folder: string, background = false): boolean {
    const wd = watch(this.#fd, folder, EVERY, this.#id);
    if (wd === "gone") {
      // Recheck just this name in case a replacement arrived before the watch.
      this.add(path, NAMED);
      return false;
    }
    if (wd === undefined) {
      this.#blind = true;
      this.lost = true;
      return false;
    }
    // A new parent had no watch to tell us which children are being replaced. Give
    // it one quiet interval to collect their names before even looking them up.
    if (background && this.#folders.get(wd) !== path && this.#onFuse(path)) {
      const now = Date.now();
      this.#foldersChanged.set(path, { first: now, last: now });
      this.add(path, NAMED);
    }
    this.#folders.set(wd, path);
    return true;
  }

  add(path: string, change: Change): void {
    const before = this.paths.get(path);
    // A check still needs the full lookup, and mustn't hide a reported metadata change.
    if ((before === TOUCHED && change === CHECK) || (before === CHECK && change === TOUCHED)) change = NAMED;
    this.paths.set(path, Math.max(change, before ?? 0) as Change);
  }

  /** A folder of ours got this name just now. */
  came(path: string): void {
    this.paths.delete(path);
    this.#foldersChanged.delete(path);
  }

  /** Keep notices for the entire subtree while its name is changing. At command end take everything. */
  take(all: boolean): [string, Change, boolean][] {
    const now = Date.now();
    const due = new Set<string>();
    for (const [path, { first, last }] of this.#foldersChanged) {
      if (now - first >= FOLDER_LIMIT_MS && this.#onFuse(path)) due.add(path);
      if (all || now - last >= QUIET_MS || now - first >= 30_000 || due.has(path)) this.#foldersChanged.delete(path);
    }
    const ready: [string, Change, boolean][] = [];
    for (const [path, change] of this.paths) {
      if (this.queued(path) || this.resting(path)) continue;
      ready.push([path, change, due.has(path)]);
      this.paths.delete(path);
    }
    return ready;
  }

  /** The files that nobody closed since they were opened. One more may have them open: two notices in a row that say the
   * same come as one, so they can't be counted. */
  *open(): Iterable<string> {
    for (const key of this.#open) {
      const at = key.indexOf("/");
      const folder = this.#folders.get(Number(key.slice(0, at)));
      if (folder === undefined) this.#open.delete(key);
      else yield `${folder}${key.slice(at)}`;
    }
  }

  read(): void {
    const now = Date.now();
    if (this.#blind) this.lost = true;
    for (;;) {
      let n: number;
      try {
        n = readSync(this.#fd, this.#buffer);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EAGAIN") return;
        tagError(e, "read", "inotify");
        if ((e as NodeJS.ErrnoException).code === "EBADF") attachEbadf(e, inspectEbadf("read", "inotify", this.#id));
        throw e;
      }
      for (let at = 0; at < n; ) {
        const wd = this.#buffer.readInt32LE(at);
        const mask = this.#buffer.readUInt32LE(at + 4);
        const size = this.#buffer.readUInt32LE(at + 12);
        if (mask & IN.Q_OVERFLOW) {
          this.lost = true;
          this.#open.clear();
          for (const [root, times] of this.ignored) {
            times.last = now;
            this.add(root, CHECK);
          }
        } else if (mask & IN.IGNORED) this.#folders.delete(wd);
        else {
          const folder = this.#folders.get(wd);
          const name = this.#buffer.toString("utf8", at + HEAD, this.#buffer.indexOf(0, at + HEAD));
          // Without a name it is of the watched folder itself, and its own folder says the same.
          if (mask & IN.OPEN && size && !(mask & IN.ISDIR)) this.#open.add(`${wd}/${name}`);
          else if (mask & LET_GO) this.#open.delete(`${wd}/${name}`);
          if (folder !== undefined && size && mask & CHANGED) {
            const path = `${folder}/${name}`;
            if (this.fuse.size) this.#change(folder, name, path, mask, now);
            if (mask & IN.ISDIR && mask & (IN.CREATE | IN.DELETE | IN.MOVED_FROM | IN.MOVED_TO)) {
              this.#foldersChanged.set(path, { first: this.#foldersChanged.get(path)?.first ?? now, last: now });
            }
            this.add(path, mask & (IN.MODIFY | IN.CLOSE_WRITE) ? WRITTEN : mask & IN.ATTRIB ? TOUCHED : NAMED);
          }
        }
        at += HEAD + size;
      }
    }
  }

  close(skip?: ReadonlySet<number>): void {
    if (this.#closed) return;
    this.#closed = true;
    closeLongFd(this.#id, skip);
  }
}

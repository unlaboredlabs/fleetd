// What the system says of changes in the folders: only where to look, never what is there. The notice is queued before
// the one who made the change goes on, so one reading at a command's end knows of all it did. All but what was written
// through a memory map: of that the only notice is that the file was closed, and it can come a few milliseconds after the
// program has ended. So the files that were opened and not closed yet are known here too, for a look at their time.
import { readSync } from "node:fs";
import { attachEbadf, closeLongFd, IN, inotify, inspectEbadf, longFd, tagError, watch } from "./libc.ts";

/** How much may have changed: rights and times, what a name stands for, a file's bytes, or those with the same time. */
export const TOUCHED = 0;
export const NAMED = 1;
export const WRITTEN = 2;
export const MAPPED = 3;
export type Change = typeof TOUCHED | typeof NAMED | typeof WRITTEN | typeof MAPPED;

const CHANGED = IN.MODIFY | IN.ATTRIB | IN.CLOSE_WRITE | IN.MOVED_FROM | IN.MOVED_TO | IN.CREATE | IN.DELETE;
/** It was closed, or no notice under this name will say so. */
const LET_GO = IN.CLOSE_WRITE | IN.CLOSE_NOWRITE | IN.MOVED_FROM | IN.DELETE;
const EVERY = CHANGED | IN.OPEN | IN.CLOSE_NOWRITE | IN.ONLYDIR;
const HEAD = 16;

export class Notices {
  readonly #fd = inotify();
  readonly #id = longFd(this.#fd);
  readonly #folders = new Map<number, string>();
  readonly #watched = new Map<string, Set<number>>();
  readonly #buffer = Buffer.alloc(256 << 10);
  /** Paths to look at. */
  readonly paths = new Map<string, Change>();
  /** A replacement can give a directory the same FUSE node ID, even while the old one is open. */
  readonly #foldersChanged = new Map<string, { first: number; last: number }>();
  /** Directories removed, created or moved since the last `takeDirEvents()`. */
  readonly #dirEvents = new Set<string>();
  #overflowed = false;
  /** Files opened that weren't closed since, by their folder's watch and their name. */
  readonly #open = new Set<string>();
  /** Some notices were lost, or a folder has no watch: only a look at everything finds what changed. */
  lost = false;
  #blind = false;
  #closed = false;

  /** Watches a folder, before what is in it is listed. A folder that moved keeps its watch, and gets its new path here. */
  watch(path: string, folder: string): void {
    const wd = watch(this.#fd, folder, EVERY, this.#id);
    if (wd === undefined) this.#blind = true;
    else {
      const prev = this.#folders.get(wd);
      if (prev !== undefined && prev !== path) this.#unwatchPath(wd, prev);
      this.#folders.set(wd, path);
      this.#watchPath(wd, path);
    }
  }

  #watchPath(wd: number, path: string): void {
    let set = this.#watched.get(path);
    if (!set) this.#watched.set(path, (set = new Set()));
    set.add(wd);
  }

  #unwatchPath(wd: number, path: string): void {
    const set = this.#watched.get(path);
    if (!set) return;
    set.delete(wd);
    if (!set.size) this.#watched.delete(path);
  }

  #dropWatched(path: string): void {
    const prefix = `${path}/`;
    for (const p of [...this.#watched.keys()]) {
      if (p === path || p.startsWith(prefix)) this.#watched.delete(p);
    }
  }

  get blind(): boolean {
    return this.#blind;
  }

  watched(dir: string): boolean {
    return (this.#watched.get(dir)?.size ?? 0) > 0;
  }

  add(path: string, change: Change): void {
    this.paths.set(path, Math.max(change, this.paths.get(path) ?? 0) as Change);
  }

  /** Keep notices for the entire subtree while its name is changing. At command end take everything. */
  take(all: boolean): [string, Change][] {
    const now = Date.now();
    for (const [path, { first, last }] of this.#foldersChanged) {
      if (all || now - last >= 200 || now - first >= 30_000) this.#foldersChanged.delete(path);
    }
    const ready: [string, Change][] = [];
    next: for (const [path, change] of this.paths) {
      if (this.#foldersChanged.size) {
        for (let at = path; at; at = at.slice(0, at.lastIndexOf("/"))) {
          if (this.#foldersChanged.has(at)) continue next;
        }
      }
      ready.push([path, change]);
      this.paths.delete(path);
    }
    return ready;
  }

  /** Directories whose name was removed, created or moved since the last call, and whether notices overflowed. */
  takeDirEvents(): { paths: Set<string>; overflow: boolean } {
    const overflow = this.#overflowed;
    this.#overflowed = false;
    if (!this.#dirEvents.size) return { paths: this.#dirEvents, overflow };
    const paths = new Set(this.#dirEvents);
    this.#dirEvents.clear();
    return { paths, overflow };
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
          this.#overflowed = true;
          this.#open.clear();
        } else if (mask & IN.IGNORED) {
          const old = this.#folders.get(wd);
          if (old !== undefined) {
            this.#folders.delete(wd);
            this.#unwatchPath(wd, old);
          }
        } else {
          const folder = this.#folders.get(wd);
          const name = this.#buffer.toString("utf8", at + HEAD, this.#buffer.indexOf(0, at + HEAD));
          // Without a name it is of the watched folder itself, and its own folder says the same.
          if (mask & IN.OPEN && size && !(mask & IN.ISDIR)) this.#open.add(`${wd}/${name}`);
          else if (mask & LET_GO) this.#open.delete(`${wd}/${name}`);
          if (folder !== undefined && size && mask & CHANGED) {
            const path = `${folder}/${name}`;
            if (mask & IN.ISDIR && mask & (IN.CREATE | IN.DELETE | IN.MOVED_FROM | IN.MOVED_TO)) {
              this.#foldersChanged.set(path, { first: this.#foldersChanged.get(path)?.first ?? now, last: now });
              this.#dirEvents.add(path);
              if (mask & (IN.MOVED_FROM | IN.DELETE)) this.#dropWatched(path);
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

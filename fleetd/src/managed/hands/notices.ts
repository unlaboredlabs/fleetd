// What the system says of changes in the folders: only where to look, never what is there. The notice is queued before
// the one who made the change goes on, so one reading at a command's end knows of all it did. All but what was written
// through a memory map: of that the only notice is that the file was closed, and it can come a few milliseconds after the
// program has ended. So what is still open is known here too, for a look at its time, which such a write does change.
import { readSync } from "node:fs";
import { closeQuietly, IN, inotify, watch } from "./libc.ts";

/** How much a notice says may have changed: rights and times, what a name stands for, or a file's bytes. */
export const TOUCHED = 0;
export const NAMED = 1;
export const WRITTEN = 2;
export type Change = typeof TOUCHED | typeof NAMED | typeof WRITTEN;

const CHANGED = IN.MODIFY | IN.ATTRIB | IN.CLOSE_WRITE | IN.MOVED_FROM | IN.MOVED_TO | IN.CREATE | IN.DELETE;
const CLOSED = IN.CLOSE_WRITE | IN.CLOSE_NOWRITE;
const EVERY = CHANGED | IN.OPEN | CLOSED | IN.ONLYDIR;
const HEAD = 16;

export class Notices {
  readonly #fd = inotify();
  readonly #folders = new Map<number, string>();
  readonly #buffer = Buffer.alloc(256 << 10);
  /** Paths to look at. */
  readonly paths = new Map<string, Change>();
  /** How often each file is open, by its folder's watch and its name. */
  readonly #open = new Map<string, number>();
  /** Some notices were lost, or a folder has no watch: only a look at everything finds what changed. */
  lost = false;
  #blind = false;

  /** Watches a folder, before what is in it is listed. A folder that moved keeps its watch, and gets its new path here. */
  watch(path: string, folder: string): void {
    const wd = watch(this.#fd, folder, EVERY);
    if (wd === undefined) this.#blind = true;
    else this.#folders.set(wd, path);
  }

  add(path: string, change: Change): void {
    this.paths.set(path, Math.max(change, this.paths.get(path) ?? 0) as Change);
  }

  /** The files that are open now, as far as it is known: two notices in a row that say the same come as one. */
  open(): Set<string> {
    const paths = new Set<string>();
    for (const key of this.#open.keys()) {
      const at = key.indexOf("/");
      const folder = this.#folders.get(Number(key.slice(0, at)));
      if (folder === undefined) this.#open.delete(key);
      else paths.add(`${folder}${key.slice(at)}`);
    }
    return paths;
  }

  #opened(key: string, mask: number): void {
    const times = (this.#open.get(key) ?? 0) + (mask & IN.OPEN ? 1 : -1);
    if (times > 0) this.#open.set(key, times);
    else this.#open.delete(key);
  }

  read(): void {
    if (this.#blind) this.lost = true;
    for (;;) {
      let n: number;
      try {
        n = readSync(this.#fd, this.#buffer);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EAGAIN") return;
        throw e;
      }
      for (let at = 0; at < n; ) {
        const wd = this.#buffer.readInt32LE(at);
        const mask = this.#buffer.readUInt32LE(at + 4);
        const size = this.#buffer.readUInt32LE(at + 12);
        if (mask & IN.Q_OVERFLOW) this.lost = true;
        else if (mask & IN.IGNORED) this.#folders.delete(wd);
        else {
          const folder = this.#folders.get(wd);
          const name = this.#buffer.toString("utf8", at + HEAD, this.#buffer.indexOf(0, at + HEAD));
          // Without a name it is of the watched folder itself, and its own folder says the same.
          if (folder !== undefined && size && !(mask & IN.ISDIR) && mask & (IN.OPEN | CLOSED)) this.#opened(`${wd}/${name}`, mask);
          if (folder !== undefined && size && mask & CHANGED) this.add(`${folder}/${name}`, mask & (IN.MODIFY | IN.CLOSE_WRITE) ? WRITTEN : mask & IN.ATTRIB ? TOUCHED : NAMED);
        }
        at += HEAD + size;
      }
    }
  }

  close(): void {
    closeQuietly(this.#fd);
  }
}

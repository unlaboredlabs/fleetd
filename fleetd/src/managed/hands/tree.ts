// The folders whose files are kept in step, and the way to one file in them.
//
// This process runs beside the box that commands run in, not inside it: they have the same user there, and could end it or
// change its notes of what already ran. So it may have rights they don't, and they can put a link in the place of a folder
// at any moment. Every call on a file therefore goes the same way, to read, write, list or remove: its folder is held open,
// found by the kernel below ours without following a link, and the file is named from the folder held.
import { chmodSync, chownSync, closeSync, constants, fstatSync, lchownSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmdirSync, type Stats, unlinkSync, utimesSync } from "node:fs";
import { BadMessage } from "../../shared/managed/wire.ts";
import { closeQuietly, folderBeneath, O_CLOEXEC, O_PATH, self, writeOut } from "./libc.ts";

/** A folder as messages name it, and where it is for this process. */
export type Root = { path: string; dir: string };
export type Owner = { uid: number; gid: number };

export const split = (path: string): { dir: string; name: string } => {
  const at = path.lastIndexOf("/");
  return { dir: path.slice(0, at), name: path.slice(at + 1) };
};

export const gone = (path: string): Error => Object.assign(new Error(`${path} isn't there any more`), { code: "ENOENT" });

const hold = (dir: string): number => openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | O_CLOEXEC);
/** This process has more to do. */
const TURN_MS = 8;

/** Removes what is named `name` in the folder `dir`, held open. A command may still be in it, and work there. */
function* remove(dir: number, name: Buffer): Generator<void> {
  const at = Buffer.concat([Buffer.from(`${self(dir)}/`), name]);
  if (!lstatSync(at).isDirectory()) return unlinkSync(at);
  const folder = folderBeneath(dir, name);
  if (folder === undefined) throw gone(name.toString());
  try {
    // It may forbid that to its owner.
    chmodSync(self(folder), 0o700);
    for (const one of readdirSync(`${self(folder)}/.`, "buffer")) {
      yield* remove(folder, one);
      yield;
    }
  } finally {
    closeSync(folder);
  }
  rmdirSync(at);
}

export class Tree {
  readonly #roots: { path: string; fd: number }[];
  /** The folder used last: files come folder by folder. */
  #held: { path: string; fd: number } | undefined;
  readonly #bin: number;
  #binned = 0;
  #emptying: Promise<void> | undefined;
  #closed = false;

  /** What is taken away goes to `bin` in one move, out of reach by any path, before it is removed there. */
  constructor(
    roots: readonly Root[],
    bin: string,
    readonly owner?: Owner,
  ) {
    this.#roots = roots.map(({ path, dir }) => ({ path, fd: hold(dir) }));
    this.#bin = hold(bin);
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#emptying;
    this.forget();
    for (const { fd } of this.#roots) closeQuietly(fd);
    closeQuietly(this.#bin);
  }

  /** Folders may have moved: the next one is looked for anew. */
  forget(): void {
    closeQuietly(this.#held?.fd);
    this.#held = undefined;
  }

  get roots(): string[] {
    return this.#roots.map(({ path }) => path);
  }

  /** The folder `path` itself, for this process, or undefined when there is none. */
  folder(path: string): string | undefined {
    if (this.#held?.path !== path) {
      const root = this.#roots.find((r) => path === r.path || path.startsWith(`${r.path}/`));
      if (!root) throw new BadMessage(`${path} isn't in a folder that is kept in step`);
      const fd = folderBeneath(root.fd, path.slice(root.path.length + 1) || ".");
      if (fd === undefined) return undefined;
      this.forget();
      this.#held = { path, fd };
    }
    return self(this.#held!.fd);
  }

  /** The same for one that must be there. */
  there(path: string): string {
    const folder = this.folder(path);
    if (folder === undefined) throw gone(path);
    return folder;
  }

  /** What is named `path`, a link itself if it is one, for calls that don't follow it. Undefined without its folder. */
  at(path: string): string | undefined {
    const { dir, name } = split(path);
    const folder = this.folder(dir);
    return folder && `${folder}/${name}`;
  }

  stat(path: string): Stats | undefined {
    const at = this.at(path);
    return at === undefined ? undefined : lstatSync(at, { throwIfNoEntry: false });
  }

  names(path: string): string[] {
    const folder = this.folder(path);
    try {
      return folder ? readdirSync(`${folder}/.`) : [];
    } catch {
      return [];
    }
  }

  /** Opens a file to read, or undefined when it is none any more. A pipe or device has something happen when it is
   * opened, so what is there is held first, which opens nothing, and only a file is read. */
  open(path: string): { fd: number; stat: Stats } | undefined {
    const at = this.at(path);
    if (!at) return undefined;
    let held: number;
    try {
      held = openSync(at, O_PATH | constants.O_NOFOLLOW | O_CLOEXEC);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
    try {
      const stat = fstatSync(held);
      return stat.isFile() ? { fd: openSync(self(held), constants.O_RDONLY | O_CLOEXEC), stat } : undefined;
    } finally {
      closeSync(held);
    }
  }

  /** From here on, whoever writes to it through a memory map changes its time. */
  writeOut(path: string): void {
    const file = this.open(path);
    if (!file) return;
    writeOut(file.fd);
    closeSync(file.fd);
  }

  /** Takes away what is named `path`, with all that is in it. */
  clear(path: string): void {
    const at = this.at(path);
    if (at === undefined) return;
    try {
      renameSync(at, `${self(this.#bin)}/${Date.now()}-${++this.#binned}`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    this.forget();
  }

  /** Removes what was taken away, a few milliseconds at a time. What can't be is tried again with the next. */
  empty(): Promise<void> {
    return (this.#emptying ??= this.#empty().finally(() => (this.#emptying = undefined)));
  }
  async #empty(): Promise<void> {
    const kept = new Set<string>();
    let until = performance.now() + TURN_MS;
    for (;;) {
      const name = readdirSync(self(this.#bin), "buffer").find((one) => !kept.has(one.toString()));
      if (!name) return;
      try {
        for (const _ of remove(this.#bin, name)) {
          if (performance.now() < until) continue;
          await new Promise(setImmediate);
          if (this.#closed) return;
          until = performance.now() + TURN_MS;
        }
      } catch {
        kept.add(name.toString());
      }
    }
  }

  /** Moves a file or link that is ready into the place of what is there. */
  put(from: string, path: string): void {
    if (this.stat(path)?.isDirectory()) this.clear(path);
    const { dir, name } = split(path);
    renameSync(from, `${this.there(dir)}/${name}`);
  }

  /** Makes a folder that isn't there. Its own folder is. */
  make(path: string): void {
    if (this.stat(path)) this.clear(path);
    const { dir, name } = split(path);
    const at = `${this.there(dir)}/${name}`;
    mkdirSync(at, 0o700);
    if (this.owner) lchownSync(at, this.owner.uid, this.owner.gid);
  }

  mode(path: string, mode: number): void {
    const folder = this.folder(path);
    if (folder) chmodSync(folder, mode);
  }

  /** Gives a file its mode and time; `at` is its name outside the folders, or `path` one in them. */
  dress(at: string, mode: number, mtime: number): void {
    if (this.owner) chownSync(at, this.owner.uid, this.owner.gid);
    chmodSync(at, mode);
    utimesSync(at, mtime / 1000, mtime / 1000);
  }

  /** The same for one in its place, if it still is what it was: a command may write to it or swap it at any moment. Says what it is then. */
  redress(path: string, mode: number, mtime: number, was: Partial<Pick<Stats, "ino" | "size" | "mtimeMs">>): Pick<Stats, "ino" | "size" | "mtimeMs"> | undefined {
    const file = this.open(path);
    if (!file) return undefined;
    try {
      const { ino, size, mtimeMs } = file.stat;
      if (ino !== was.ino || size !== was.size || mtimeMs !== was.mtimeMs) return undefined;
      this.dress(self(file.fd), mode, mtime);
      return { ino, size, mtimeMs: fstatSync(file.fd).mtimeMs };
    } finally {
      closeSync(file.fd);
    }
  }
}

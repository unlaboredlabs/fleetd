// The folders whose files are kept in step, and the way to one file in them.
//
// This process runs beside the box that commands run in, not inside it: they have the same user there, and could end it or
// change its notes of what already ran. So it has rights they don't, and they can put a link in the place of a folder at
// any moment. Every call on a file therefore goes the same way, to read, write, list or remove: its folder is held open,
// found by the kernel below ours without following a link, the file is named from the folder held, and the call is made
// as the user whose the files are (./user.ts).
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, renameSync, rmdirSync, type Stats, unlinkSync, utimesSync } from "node:fs";
import { BadMessage } from "../../shared/managed/wire.ts";
import { closeQuietly, denied, EXCHANGE, folderBeneath, NOREPLACE, O_CLOEXEC, O_PATH, rename, self } from "./libc.ts";
import { type Owner, User } from "./user.ts";

/** A folder as messages name it, and where it is for this process. */
export type Root = { path: string; dir: string };

export const split = (path: string): { dir: string; name: string } => {
  const at = path.lastIndexOf("/");
  return { dir: path.slice(0, at), name: path.slice(at + 1) };
};

const failure = (path: string, what: string, code: string): Error => Object.assign(new Error(`${path} ${what}`), { code });
export const gone = (path: string): Error => failure(path, "isn't there any more", "ENOENT");
const isCode = (e: unknown, ...codes: string[]): boolean => codes.includes((e as NodeJS.ErrnoException).code ?? "");

/** Whether what was taken from its place, and is at `at` now, is what its taker knew of. It never throws. */
export type Known = (at: string) => Generator<void, boolean>;

const hold = (dir: string): number => openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | O_CLOEXEC);
/** This process has more to do. */
const TURN_MS = 8;

export class Tree {
  readonly #roots: { path: string; fd: number }[];
  /** The folder used last: files come folder by folder. */
  #held: { path: string; fd: number } | undefined;
  readonly #user: User | undefined;
  readonly #bin: number;
  #binned = 0;
  /** What is in the bin and may go back to its place. */
  #out: string | undefined;
  #emptying: Promise<void> | undefined;
  #closed = false;

  /** What is taken away goes to `bin` in one move, out of reach by any path, before it is removed there. Without an
   * `owner` everything is this process's own. */
  constructor(roots: readonly Root[], bin: string, owner?: Owner) {
    this.#roots = roots.map(({ path, dir }) => ({ path, fd: hold(dir) }));
    this.#bin = hold(bin);
    this.#user = owner && new User(owner);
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

  /** As the user whose the files are, on what no command can reach. */
  as<T>(work: () => T): T {
    return this.#user ? this.#user.as(work) : work();
  }

  /** One call on something in the folders, as that user. What only the rights of `things` keep from it is done all the
   * same if they are its own: it could change them. */
  #call<T>(work: () => T, ...things: (number | string)[]): T {
    try {
      return this.as(work);
    } catch (e) {
      const user = this.#user;
      if (!user || !denied(e)) throw e;
      const own = (thing: number | string) => (typeof thing === "number" ? fstatSync(thing) : lstatSync(thing, { throwIfNoEntry: false }))?.uid === user.owner.uid;
      if (!user.owner.sudo && !things.every(own)) throw e;
      return user.as(work, true);
    }
  }

  /** Holds the folder `path` below the folder `fd`. */
  #below(fd: number, path: string): number | undefined {
    try {
      return this.as(() => folderBeneath(fd, path));
    } catch (e) {
      if (!this.#user || !denied(e)) throw e;
    }
    // One on the way forbids it: from one to the next, as it may be the user's own.
    let at: number | undefined = fd;
    for (const name of path.split("/")) {
      const from: number = at;
      try {
        at = this.#call(() => folderBeneath(from, name), from);
      } finally {
        if (from !== fd) closeSync(from);
      }
      if (at === undefined) return undefined;
    }
    return at;
  }

  /** The folder `path` itself, held, or undefined when there is none. */
  #folder(path: string): number | undefined {
    if (this.#held?.path !== path) {
      const root = this.#roots.find((r) => path === r.path || path.startsWith(`${r.path}/`));
      if (!root) throw new BadMessage(`${path} isn't in a folder that is kept in step`);
      const fd = this.#below(root.fd, path.slice(root.path.length + 1) || ".");
      if (fd === undefined) return undefined;
      this.forget();
      this.#held = { path, fd };
    }
    return this.#held!.fd;
  }

  /** What is named `path`, from its folder, held. Undefined without that. */
  #at(path: string): { folder: number; at: string } | undefined {
    const { dir, name } = split(path);
    const folder = this.#folder(dir);
    return folder === undefined ? undefined : { folder, at: `${self(folder)}/${name}` };
  }
  /** The same where the folder must be there. */
  #there(path: string): { folder: number; at: string } {
    const there = this.#at(path);
    if (!there) throw gone(split(path).dir);
    return there;
  }

  has(folder: string): boolean {
    return this.#folder(folder) !== undefined;
  }

  stat(path: string): Stats | undefined {
    const there = this.#at(path);
    return there && this.#call(() => lstatSync(there.at, { throwIfNoEntry: false }), there.folder);
  }

  link(path: string): Buffer | undefined {
    const there = this.#at(path);
    try {
      return there && this.#call(() => readlinkSync(there.at, "buffer"), there.folder);
    } catch (e) {
      // Nothing, or no link any more.
      if (isCode(e, "ENOENT", "EINVAL")) return undefined;
      throw e;
    }
  }

  /** The names in the folder `path`, once `first` was done with it. Undefined when it says nobody may know. */
  names(path: string, first?: (folder: string) => void): string[] | undefined {
    try {
      const folder = this.#folder(path);
      if (folder === undefined) return [];
      return this.#call(() => {
        first?.(self(folder));
        return readdirSync(`${self(folder)}/.`);
      }, folder);
    } catch (e) {
      if (denied(e)) return undefined;
      if (isCode(e, "ENOENT", "ENOTDIR")) return [];
      throw e;
    }
  }

  /** Holds a file, which opens nothing: a pipe or device has something happen when it is opened. Undefined when it is no file. */
  #file(path: string): { held: number; stat: Stats } | undefined {
    const there = this.#at(path);
    if (!there) return undefined;
    let held: number;
    try {
      held = this.#call(() => openSync(there.at, O_PATH | constants.O_NOFOLLOW | O_CLOEXEC), there.folder);
    } catch (e) {
      if (isCode(e, "ENOENT")) return undefined;
      throw e;
    }
    const stat = fstatSync(held);
    if (stat.isFile()) return { held, stat };
    closeSync(held);
    return undefined;
  }

  /** Opens a file to read. Undefined when it is none any more, or can't be read. */
  open(path: string): { fd: number; stat: Stats } | undefined {
    try {
      const file = this.#file(path);
      if (!file) return undefined;
      try {
        return { fd: this.#call(() => openSync(self(file.held), constants.O_RDONLY | O_CLOEXEC), file.held), stat: file.stat };
      } finally {
        closeSync(file.held);
      }
    } catch (e) {
      if (denied(e)) return undefined;
      throw e;
    }
  }

  /** Whether the bytes of a file can be read, which its rights and whose it is mostly say already. */
  readable(path: string, { uid, mode }: Stats): boolean {
    const owner = this.#user?.owner;
    if (owner?.sudo || (owner ? uid === owner.uid : uid === process.getuid?.() && mode & 0o400)) return true;
    const file = this.open(path);
    closeQuietly(file?.fd);
    return file !== undefined;
  }

  /** What is at `at`, which was taken from its place, and the names in it. */
  peek(at: string): Stats | undefined {
    return this.#call(() => lstatSync(at, { throwIfNoEntry: false }), `${split(at).dir}/.`);
  }
  list(at: string): string[] {
    return this.#call(() => readdirSync(`${at}/.`), at);
  }

  /** Takes away what is named `path`, with all that is in it, if that is all `known`. */
  *clear(path: string, known: Known): Generator<void> {
    const { folder, at } = this.#at(path) ?? {};
    if (folder === undefined || at === undefined) return;
    const name = `${Date.now()}-${++this.#binned}`;
    const out = `${self(this.#bin)}/${name}`;
    this.#out = name;
    try {
      try {
        this.#call(() => renameSync(at, out), folder, at);
      } catch (e) {
        if (isCode(e, "ENOENT")) return;
        throw e;
      }
      this.forget();
      if (yield* known(out)) return;
      this.#back(out, path);
    } finally {
      this.#out = undefined;
    }
    throw gone(path);
  }

  /** Back to its place, or beside what has that by now. */
  #back(from: string, path: string): void {
    for (let n = 0; ; n++) {
      const { folder, at } = this.#there(n ? `${path}.${n}` : path);
      try {
        return this.#call(() => rename(from, at, NOREPLACE), folder, from);
      } catch (e) {
        if (!isCode(e, "EEXIST")) throw e;
      }
    }
  }

  /** Removes what was taken away, a few milliseconds at a time. What can't be is tried again with the next. */
  empty(): Promise<void> {
    return (this.#emptying ??= this.#empty().finally(() => (this.#emptying = undefined)));
  }
  async #empty(): Promise<void> {
    const kept = new Set<string>();
    let until = performance.now() + TURN_MS;
    for (;;) {
      const name = readdirSync(self(this.#bin)).find((one) => one !== this.#out && !kept.has(one));
      if (!name) return;
      try {
        for (const _ of this.#remove(this.#bin, Buffer.from(name))) {
          if (performance.now() < until) continue;
          await new Promise(setImmediate);
          if (this.#closed) return;
          until = performance.now() + TURN_MS;
        }
      } catch {
        kept.add(name);
      }
    }
  }

  /** Removes what is named `name` in the folder `dir`, held open. A command may still be in it, and work there. */
  *#remove(dir: number, name: Buffer): Generator<void> {
    const at = Buffer.concat([Buffer.from(`${self(dir)}/`), name]);
    if (!this.#call(() => lstatSync(at), dir).isDirectory()) return this.#call(() => unlinkSync(at), dir);
    const folder = this.#call(() => folderBeneath(dir, name), dir);
    if (folder === undefined) throw gone(name.toString());
    try {
      if (!this.#user) chmodSync(self(folder), 0o700);
      for (const one of this.#call(() => readdirSync(`${self(folder)}/.`, "buffer"), folder)) {
        yield* this.#remove(folder, one);
        yield;
      }
    } finally {
      closeSync(folder);
    }
    this.#call(() => rmdirSync(at), dir);
  }

  /** Moves a file or link that is ready to `path`, and into the place of what is there if that is all `known`. */
  *put(from: string, path: string, known: Known): Generator<void> {
    const { folder, at } = this.#there(path);
    const { ino, mtimeMs } = lstatSync(from);
    try {
      return this.#call(() => rename(from, at, NOREPLACE), folder);
    } catch (e) {
      if (!isCode(e, "EEXIST")) throw e;
    }
    const swap = () => {
      const to = this.#there(path);
      this.#call(() => rename(from, to.at, EXCHANGE), to.folder, to.at, from);
    };
    swap();
    this.forget();
    if (yield* known(from)) {
      if (lstatSync(from).isDirectory()) this.#call(() => renameSync(from, `${self(this.#bin)}/${Date.now()}-${++this.#binned}`), from);
      else this.as(() => unlinkSync(from));
      return;
    }
    let back = false;
    try {
      swap();
      const now = lstatSync(from);
      back = now.ino === ino && now.mtimeMs === mtimeMs;
      // A command has put something else in the place of ours: that stays.
      if (!back) swap();
    } catch {
      // Or it removed ours.
    }
    if (back) throw gone(path);
    throw new Error(`what was to be ${path} is gone`);
  }

  /** Makes a folder. Its own folder is there, and nothing has its name. */
  make(path: string): void {
    const { folder, at } = this.#there(path);
    this.#call(() => mkdirSync(at, 0o700), folder);
  }

  /** Gives a folder its rights. */
  mode(path: string, mode: number): void {
    const folder = this.#folder(path);
    if (folder !== undefined) this.#call(() => chmodSync(self(folder), mode), folder);
  }

  /** Gives a file its mode and time, if it still is what it was: a command may write to it or swap it at any moment. Says what it is then. */
  redress(path: string, mode: number, mtime: number, was: Partial<Pick<Stats, "ino" | "size" | "mtimeMs">>): Pick<Stats, "ino" | "size" | "mtimeMs"> | undefined {
    const file = this.#file(path);
    if (!file) return undefined;
    try {
      const { ino, size, mtimeMs } = file.stat;
      if (ino !== was.ino || size !== was.size || mtimeMs !== was.mtimeMs) return undefined;
      this.#call(() => dress(self(file.held), mode, mtime), file.held);
      return { ino, size, mtimeMs: fstatSync(file.held).mtimeMs };
    } finally {
      closeSync(file.held);
    }
  }
}

export function dress(at: string, mode: number, mtime: number): void {
  chmodSync(at, mode);
  utimesSync(at, mtime / 1000, mtime / 1000);
}

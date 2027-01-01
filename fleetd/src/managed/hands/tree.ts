// The folders whose files are kept in step, and the way to one file in them.
//
// This process runs beside the box that commands run in, not inside it: they have the same user there, and could end it or
// change its notes of what already ran. So it has rights they don't, and they can put a link in the place of a folder at
// any moment. Every call on a file therefore goes the same way, to read, write, list or remove: its folder is held open,
// found by the kernel below ours without following a link, the file is named from the folder held, and the call is made
// as the user whose the files are (./user.ts).
import { chmodSync, chownSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, type Stats, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { BadMessage } from "../../shared/managed/wire.ts";
import { type CallKind, closeAfter, closeLongFd, closeQuietly, denied, ebadfInfo, EXCHANGE, type FdCheck, folderBeneath, isBadFd, longFd, NOREPLACE, O_CLOEXEC, O_PATH, probeDeadDir, rename, self, shortFd, traced } from "./libc.ts";
import { type Owner, User } from "./user.ts";

/** A folder as messages name it, and where it is for this process. */
export type Root = { path: string; dir: string };

export const split = (path: string): { dir: string; name: string } => {
  const at = path.lastIndexOf("/");
  return { dir: path.slice(0, at), name: path.slice(at + 1) };
};

/** On lazy-restored FUSE mounts, an unhydrated file's `lstat` reports a whole-second mtime until opened or hydrated,
 * when the underlying subsecond mtime appears within the same second. */
export const sameMtime = (saved: number, actual: number): boolean =>
  saved === actual || (saved !== 0 && saved % 1000 === 0 && actual > saved && actual - saved < 1000);

/** A whole-second `sameMtime` match is only proof of an unchanged file when `ctime` also matches (past the
 * coarse-clock window) or the file is older than a second. */
export const sameMtimeProof = (saved: number, actual: number, savedCtime: number | undefined, actualCtime: number, now = Date.now()): boolean =>
  saved === actual ||
  (sameMtime(saved, actual) &&
    ((savedCtime !== undefined && actualCtime === savedCtime && now - actualCtime >= 20) || now - actual > 1000));

const failure = (path: string, what: string, code: string): Error => Object.assign(new Error(`${path} ${what}`), { code });
export const gone = (path: string): Error => failure(path, "isn't there any more", "ENOENT");
const isCode = (e: unknown, ...codes: string[]): boolean => codes.includes((e as NodeJS.ErrnoException).code ?? "");

/** Whether what was taken from its place `path`, and is at `at` now, is what its taker knew of. It never throws. */
export type Known = (path: string, at: string) => Generator<void, boolean>;

/** The things in the bin that aren't to be removed by background cleanup: `taken` was taken from its place and still needs
 * to be judged; `stage` holds ours during a no-EXCHANGE replace before it moves into place; `swap` holds what was at `path`
 * during a no-EXCHANGE put-back while we verify it is ours; `note` records what recovery needs. */
const TAKEN = "taken";
const STAGE = "stage";
const SWAP = "swap";
const NOTE = "note";
const RESERVED = new Set([TAKEN, STAGE, SWAP, NOTE]);
const NO_EXCHANGE = ["EINVAL", "ENOSYS", "EOPNOTSUPP"] as const;
/** `ours`: what was put in its place, and may be found in either. */
type Note = { path: string; ours?: Ours };
type Ours = Pick<Stats, "ino" | "mtimeMs" | "mode">;
/** To put something back. Each time it doesn't go, a command changed something on its way in the moment before. */
const TRIES = 100;
/** Per-slice bound on dead-directory heal attempts; any remaining suspects stay queued for the next slice. */
const MAX_HEALS = 64;
const NAME_BYTES = 255;
/** `name`, or the `n`th one beside it. What is too long for that loses its last letters. */
function beside(name: string, n: number): string {
  if (!n) return name;
  const letters = [...name];
  while (Buffer.byteLength(`${letters.join("")}.${n}`) > NAME_BYTES) letters.pop();
  return `${letters.join("")}.${n}`;
}

const hold = (dir: string, kind: CallKind): number => traced("open_dir", kind, () => openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | O_CLOEXEC));
/** This process has more to do. */
const TURN_MS = 8;

export class Tree {
  readonly #roots: { path: string; fd: number; id: FdCheck; real: string }[];
  /** The folder used last: files come folder by folder. */
  #held: { path: string; fd: number } | undefined;
  /** Non-root folders whose closed descriptor was S_DEAD (along with their non-root ancestors). */
  readonly #suspects = new Set<string>();
  resting = (_path: string) => false;
  readonly #user: User | undefined;
  readonly #bin: number;
  readonly #binId: FdCheck;
  /** Starts true so a restarted process always inspects `bin` before skipping `settle()`. */
  #binDirty = true;
  #binned = 0;
  #emptying: Promise<void> | undefined;
  #closed = false;
  #closing: Promise<void> | undefined;

  /** What is taken away goes to `bin` in one move, out of reach by any path, before it is removed there. Without an
   * `owner` everything is this process's own. */
  constructor(roots: readonly Root[], bin: string, owner?: Owner) {
    const opened: { path: string; fd: number; id: FdCheck; real: string }[] = [];
    let binFd: number | undefined;
    try {
      for (const { path, dir } of roots) {
        const fd = hold(dir, "root");
        let real = dir;
        try {
          real = readlinkSync(self(fd));
        } catch {}
        opened.push({ path, fd, id: longFd(fd), real });
      }
      this.#roots = opened;
      binFd = hold(bin, "bin");
      this.#bin = binFd;
      this.#binId = longFd(binFd);
      this.#user = owner && new User(owner);
    } catch (e) {
      closeQuietly(binFd);
      for (const { fd } of opened) closeQuietly(fd);
      throw e;
    }
  }

  close(skip?: ReadonlySet<number>): Promise<void> {
    return (this.#closing ??= (async () => {
      this.#closed = true;
      const avoid = new Set(skip);
      await this.#emptying?.catch((e) => {
        const fd = isBadFd(e) ? ebadfInfo(e)?.fd : undefined;
        if (fd !== undefined) avoid.add(fd);
      });
      if (this.#held && !avoid.has(this.#held.fd)) closeQuietly(this.#held.fd);
      this.#held = undefined;
      for (const { id } of this.#roots) closeLongFd(id, avoid);
      closeLongFd(this.#binId, avoid);
    })());
  }

  #fdCheck(fd: number): FdCheck {
    if (fd === this.#bin) return this.#binId;
    return this.#roots.find((r) => r.fd === fd)?.id ?? shortFd(fd);
  }

  /** Folders may have moved: the next one is looked for anew. */
  forget(err?: unknown): void {
    const held = this.#held;
    this.#held = undefined;
    if (held) this.#closeFolder(held.fd, held.path, err);
  }

  #root(path: string): { path: string; fd: number; id: FdCheck; real: string } | undefined {
    let best: { path: string; fd: number; id: FdCheck; real: string } | undefined;
    for (const r of this.#roots) {
      if ((path === r.path || path.startsWith(`${r.path}/`)) && (!best || r.path.length > best.path.length)) best = r;
    }
    return best;
  }

  /** Maps a held descriptor's current `/proc/self/fd` path back to a logical root path, if still under a root. */
  #fdPath(fd: number): string | undefined {
    let real: string;
    try {
      real = readlinkSync(self(fd)).replace(/ \(deleted\)$/, "");
    } catch {
      return undefined;
    }
    let best: { path: string; real: string } | undefined;
    for (const r of this.#roots) {
      if ((real === r.real || real.startsWith(`${r.real}/`)) && (!best || r.real.length > best.real.length)) best = r;
    }
    return best ? `${best.path}${real.slice(best.real.length)}` : undefined;
  }

  #markSuspect(path: string): void {
    const root = this.#root(path);
    if (!root) return;
    for (let at = path; at.length > root.path.length; at = split(at).dir) this.#suspects.add(at);
  }

  /** Probes a held folder descriptor right before closing it; a dead inode queues `path` and its current path plus non-root ancestors. */
  #closeFolder(fd: number, path: string, err?: unknown): void {
    if (ebadfInfo(err)?.fd === fd && isBadFd(err)) return;
    let probeErr: unknown = err;
    if (!this.#roots.some((r) => r.path === path)) {
      try {
        if (this.#isDead(fd)) {
          this.#markSuspect(path);
          const current = this.#fdPath(fd);
          if (current && current !== path) this.#markSuspect(current);
        }
      } catch (e) {
        if (ebadfInfo(e)?.fd === fd && isBadFd(e)) {
          if (err === undefined) throw e;
          return;
        }
        if (probeErr === undefined) probeErr = e;
      }
    }
    closeAfter(fd, "dir", probeErr);
    if (err === undefined && probeErr !== undefined) throw probeErr;
  }

  get roots(): string[] {
    return this.#roots.map(({ path }) => path);
  }

  /** As the user whose the files are, on what no command can reach. */
  as<T>(work: () => T): T {
    return this.#user ? this.#user.as(work) : work();
  }

  /** Whether `owner` may act past the rights of `thing`: it is theirs, absent, or a parent folder another user opened to them (such as `/tmp`). */
  #may(thing: number | string, owner: Owner, parent: boolean): boolean {
    if (typeof thing === "number") {
      try {
        const st = traced("fstat_owner", "entry", () => fstatSync(thing), this.#fdCheck(thing));
        if (st.uid === owner.uid) return true;
        return parent && st.isDirectory() && (st.gid === owner.gid ? (st.mode & 0o070) === 0o070 : (st.mode & 0o007) === 0o007);
      } catch (e) {
        if (isCode(e, "ENOENT")) return false;
        throw e;
      }
    }
    const st = traced("lstat_owner", "entry", () => lstatSync(thing, { throwIfNoEntry: false }));
    return !st || st.uid === owner.uid;
  }

  /** One call on something in the folders, as that user. What only the rights of `things` keep from it is done all the
   * same if they are its own: it could change them. */
  #call<T>(work: () => T, ...things: (number | string)[]): T {
    return this.#callAs(undefined, work, ...things);
  }

  #callAs<T>(who: Pick<Owner, "uid" | "gid"> | undefined, work: () => T, ...things: (number | string)[]): T {
    const user = this.#user;
    if (!user) return work();
    try {
      return user.as(work, false, who);
    } catch (e) {
      if (!denied(e)) throw e;
      const parent = things.length > 1;
      if (!user.owner.sudo && !things.every((thing) => this.#may(thing, user.owner, parent))) throw e;
      return user.as(work, true, who);
    }
  }

  /** Holds the folder `path` below the folder `fd`. */
  #below(fd: number, path: string, check: FdCheck, basePath: string): number | undefined {
    const kind: CallKind = path === "." ? "root" : "dir";
    try {
      return this.as(() => folderBeneath(fd, path, kind, check));
    } catch (e) {
      if (!this.#user || !denied(e)) throw e;
    }
    // One on the way forbids it: from one to the next, as it may be the user's own.
    let at: number | undefined = fd;
    let cur = basePath;
    for (const name of path.split("/")) {
      const from: number = at;
      const fromPath = cur;
      let err: unknown;
      try {
        at = this.#call(() => folderBeneath(from, name, from === fd ? "root" : "dir", from === fd ? check : shortFd(from)), from, `${self(from)}/${name}`);
      } catch (e) {
        err = e;
        throw e;
      } finally {
        if (from !== fd) this.#closeFolder(from, fromPath, err);
      }
      if (at === undefined) return undefined;
      if (name !== ".") cur = `${cur}/${name}`;
    }
    return at;
  }

  /** The folder `path` itself, held, or undefined when there is none. */
  #folder(path: string): number | undefined {
    if (this.#held?.path !== path) {
      const root = this.#root(path);
      if (!root) throw new BadMessage(`${path} isn't in a folder that is kept in step`);
      const fd = this.#below(root.fd, path.slice(root.path.length + 1) || ".", root.id, root.path);
      if (fd === undefined) return undefined;
      this.forget();
      this.#held = { path, fd };
    }
    return this.#held.fd;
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

  has(folder: string, watch?: (held: string) => void): boolean {
    const fd = this.#folder(folder);
    if (fd === undefined) return false;
    if (watch) this.#call(() => watch(self(fd)), fd);
    return true;
  }

  stat(path: string): Stats | undefined {
    const there = this.#at(path);
    return there && this.#call(() => traced("lstat", "entry", () => lstatSync(there.at, { throwIfNoEntry: false })), there.folder);
  }

  link(path: string): Buffer | undefined {
    const there = this.#at(path);
    try {
      return there && this.#call(() => traced("readlink", "link", () => readlinkSync(there.at, "buffer")), there.folder);
    } catch (e) {
      // Nothing, or no link any more.
      if (isCode(e, "ENOENT", "EINVAL", "ENOTDIR")) return undefined;
      throw e;
    }
  }

  /** The names in the folder `path`, once `first` was done with it. Undefined when it says nobody may know.
   * For the checkout search keep only directories and .git (which can itself be a file). */
  names(path: string, first?: (folder: string) => void, forGit = false): string[] | undefined {
    try {
      const folder = this.#folder(path);
      if (folder === undefined) return [];
      return this.#call(() => {
        first?.(self(folder));
        // After a rest a disk can list a folder as the link that had its name before. Only lstat knows.
        const isFolder = (name: string) => lstatSync(`${self(folder)}/${name}`, { throwIfNoEntry: false })?.isDirectory();
        return traced("readdir", "dir", () => forGit
          ? readdirSync(`${self(folder)}/.`, { withFileTypes: true }).filter((d) => d.isDirectory() || d.name === ".git" || (d.isSymbolicLink() && isFolder(d.name))).map((d) => d.name)
          : readdirSync(`${self(folder)}/.`));
      }, folder);
    } catch (e) {
      if (denied(e)) return undefined;
      if (isCode(e, "ENOENT", "ENOTDIR")) return [];
      throw e;
    }
  }

  /** Whether the disk lists the folder `path` as a link, so that what trusts the listing can't delete it. */
  listedAsLink(path: string): boolean {
    const there = this.#at(path);
    const name = split(path).name;
    return !!there && this.#call(() => !!lstatSync(there.at, { throwIfNoEntry: false })?.isDirectory()
      && readdirSync(`${self(there.folder)}/.`, { withFileTypes: true }).some((d) => d.name === name && d.isSymbolicLink()), there.folder);
  }

  /** Holds a file, which opens nothing: a pipe or device has something happen when it is opened. Undefined when it is no file. */
  #file(path: string): { held: number; stat: Stats } | undefined {
    const there = this.#at(path);
    if (!there) return undefined;
    let held: number;
    try {
      held = this.#call(() => traced("open_path", "file", () => openSync(there.at, O_PATH | constants.O_NOFOLLOW | O_CLOEXEC)), there.folder);
    } catch (e) {
      if (isCode(e, "ENOENT", "ENOTDIR")) return undefined;
      throw e;
    }
    let isDir = false;
    try {
      const stat = traced("fstat", "file", () => fstatSync(held), shortFd(held));
      if (stat.isFile()) return { held, stat };
      isDir = stat.isDirectory();
    } catch (e) {
      closeAfter(held, "file", e);
      if (isCode(e, "ENOENT")) return undefined;
      throw e;
    }
    if (isDir) this.#closeFolder(held, path);
    else traced("close", "file", () => closeSync(held), shortFd(held));
    return undefined;
  }

  /** Opens a file to read. Undefined when it is none any more, or can't be read. */
  open(path: string): { fd: number; stat: Stats } | undefined {
    try {
      const file = this.#file(path);
      if (!file) return undefined;
      let err: unknown;
      try {
        return { fd: this.#call(() => traced("open", "file", () => openSync(self(file.held), constants.O_RDONLY | O_CLOEXEC), shortFd(file.held)), file.held), stat: file.stat };
      } catch (e) {
        err = e;
        throw e;
      } finally {
        closeAfter(file.held, "file", err);
      }
    } catch (e) {
      if (denied(e) || isCode(e, "ENOENT", "ENOTDIR")) return undefined;
      throw e;
    }
  }

  #isDead(child: number): boolean {
    const check = shortFd(child);
    const first = this.as(() => probeDeadDir(child, check));
    if (first !== "denied") return first === "dead";
    const user = this.#user;
    if (!user || (!user.owner.sudo && !this.#may(child, user.owner, false))) return false;
    return user.as(() => probeDeadDir(child, check), true) === "dead";
  }

  /** Releases any held folder and heals suspected dead directories from the top down, bounded per call. */
  healSuspects(onHealed?: (path: string) => void): void {
    this.forget();
    if (!this.#suspects.size) return;
    const stuck = new Set<string>();
    for (let n = 0; n < MAX_HEALS && this.#suspects.size; n++) {
      let path = "";
      for (const one of this.#suspects) if (!path || one.length < path.length) path = one;
      this.#suspects.delete(path);
      if (this.resting(path)) {
        stuck.add(path);
        continue;
      }
      const result = this.#healOne(path);
      if (result === "healed") {
        this.#suspects.add(path);
        onHealed?.(path);
      } else if (result === "stuck") {
        this.#suspects.delete(path);
        stuck.add(path);
      } else if (result === "unhealable") this.#suspects.delete(path);
    }
    for (const path of stuck) this.#suspects.add(path);
  }

  /** If `path` is a dead (S_DEAD) directory left by FUSE node-ID reuse, removes it and recreates it with the same
   * mode and owner. Never touches a living directory or follows symlinks. Returns true if a dead directory was removed. */
  heal(path: string): boolean {
    return this.#healOne(path) === "healed";
  }

  #healOne(path: string): "healed" | "done" | "stuck" | "unhealable" {
    const root = this.#root(path);
    if (!root || root.path === path) return "done";
    const { dir, name } = split(path);
    const rel = dir.slice(root.path.length + 1);
    let parent: number | undefined;
    try {
      parent = rel ? this.#below(root.fd, rel, root.id, root.path) : root.fd;
    } catch (e) {
      if (denied(e)) return "done";
      throw e;
    }
    if (parent === undefined) return "done";
    const parentCheck = rel ? shortFd(parent) : root.id;
    let parentErr: unknown;
    try {
      const at = `${self(parent)}/${name}`;
      let child: number | undefined;
      try {
        child = this.#call(() => folderBeneath(parent, name, "dir", parentCheck), parent, at);
      } catch (e) {
        if (denied(e)) return "done";
        throw e;
      }
      if (child === undefined) return "done";
      let dead = false;
      let st: Stats | undefined;
      let childErr: unknown;
      try {
        dead = this.#isDead(child);
        if (dead) {
          st = traced("fstat", "dir", () => fstatSync(child), shortFd(child));
          // Confirm `at` still names this exact dead inode so a normal filesystem's concurrent replace is never removed.
          const cur = this.#call(() => traced("lstat", "dir", () => lstatSync(at, { throwIfNoEntry: false }), parentCheck), parent);
          if (!cur?.isDirectory() || cur.ino !== st.ino) dead = false;
        }
      } catch (e) {
        childErr = e;
        if (denied(e)) return "unhealable";
        if (isCode(e, "ENOENT")) return "done";
        throw e;
      } finally {
        this.#closeFolder(child, path, childErr);
      }
      if (!dead || !st) return "done";
      const owner = this.#user?.owner;
      if (owner && !owner.sudo && st.uid !== owner.uid) return "unhealable";
      const who = owner?.sudo ? { uid: st.uid, gid: st.gid } : undefined;
      try {
        this.#call(() => traced("rmdir", "dir", () => rmdirSync(at), parentCheck), parent, at);
      } catch (e) {
        if (isCode(e, "ENOENT", "ENOTDIR")) return "done";
        if (isCode(e, "ENOTEMPTY", "EEXIST", "EBUSY")) return "stuck";
        if (denied(e) || isCode(e, "EROFS")) return "unhealable";
        throw e;
      }
      const mode = st.mode & 0o7777;
      try {
        this.#callAs(who, () => traced("mkdir", "dir", () => mkdirSync(at, mode & 0o777), parentCheck), parent);
      } catch (e) {
        if (denied(e) || isCode(e, "EEXIST", "ENOENT", "ENOTDIR", "EROFS")) return "healed";
        throw e;
      }
      let made: Stats | undefined;
      try {
        made = this.#call(() => traced("lstat", "dir", () => lstatSync(at, { throwIfNoEntry: false }), parentCheck), parent);
      } catch (e) {
        if (denied(e)) return "healed";
        throw e;
      }
      const fixOwner = !!who && !!made?.isDirectory() && (made.uid !== st.uid || made.gid !== st.gid);
      const fixMode = !!made?.isDirectory() && (made.mode & 0o7777) !== mode;
      if (fixOwner || fixMode) {
        let madeFd: number | undefined;
        try {
          madeFd = this.#call(() => folderBeneath(parent, name, "dir", parentCheck), parent, at);
        } catch (e) {
          if (!denied(e)) throw e;
        }
        if (madeFd !== undefined) {
          let madeErr: unknown;
          try {
            if (fixOwner) traced("chown", "dir", () => chownSync(self(madeFd), st.uid, st.gid), shortFd(madeFd));
            if (fixMode) this.#callAs(who, () => traced("chmod", "dir", () => chmodSync(self(madeFd), mode), shortFd(madeFd)), madeFd);
          } catch (e) {
            madeErr = e;
            if (!denied(e) && !isCode(e, "ENOENT")) throw e;
          } finally {
            this.#closeFolder(madeFd, path, madeErr);
          }
        }
      }
      return "healed";
    } catch (e) {
      parentErr = e;
      throw e;
    } finally {
      if (rel) this.#closeFolder(parent, dir, parentErr);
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
    return this.#call(() => traced("lstat", "bin", () => lstatSync(at, { throwIfNoEntry: false }), this.#binId), `${split(at).dir}/.`);
  }
  list(at: string): string[] {
    return this.#call(() => traced("readdir", "bin", () => readdirSync(`${at}/.`), this.#binId), at);
  }
  openAt(at: string): { fd: number; stat: Stats } | undefined {
    try {
      const held = this.#call(() => traced("open_path", "bin", () => openSync(at, O_PATH | constants.O_NOFOLLOW | O_CLOEXEC), this.#binId), `${split(at).dir}/.`);
      let err: unknown;
      try {
        const stat = traced("fstat", "bin", () => fstatSync(held), shortFd(held));
        if (!stat.isFile()) return undefined;
        return { fd: this.#call(() => traced("open", "bin", () => openSync(self(held), constants.O_RDONLY | O_CLOEXEC), shortFd(held)), held), stat };
      } catch (e) {
        err = e;
        throw e;
      } finally {
        closeAfter(held, "bin", err);
      }
    } catch (e) {
      if (denied(e) || isCode(e, "ENOENT", "ENOTDIR")) return undefined;
      throw e;
    }
  }
  linkAt(at: string): Buffer | undefined {
    try {
      return this.#call(() => traced("readlink", "bin", () => readlinkSync(at, "buffer"), this.#binId), `${split(at).dir}/.`);
    } catch (e) {
      if (denied(e) || isCode(e, "ENOENT", "EINVAL", "ENOTDIR")) return undefined;
      throw e;
    }
  }

  /** Takes away what is named `path`, with all that is in it, if that is all `known`. */
  *clear(path: string, known: Known): Generator<void> {
    const { folder, at } = this.#at(path) ?? {};
    if (folder === undefined || at === undefined) return;
    this.#binDirty = true;
    this.#note({ path });
    try {
      this.#call(() => traced("rename", "entry", () => renameSync(at, this.#inBin(TAKEN)), this.#binId), folder, at);
    } catch (e) {
      if (isCode(e, "ENOENT")) return;
      throw e;
    }
    if (!(yield* this.#judge({ path }, known, true))) throw gone(path);
  }

  #inBin(name: string): string {
    return `${self(this.#bin)}/${name}`;
  }
  #note(note: Note): void {
    traced("write_file", "note", () => writeFileSync(this.#inBin(NOTE), JSON.stringify(note), { mode: 0o600 }), this.#binId);
  }
  /** The folder held, which is the caller's to close from here on. */
  #letGo(): number {
    const { fd } = this.#held!;
    this.#held = undefined;
    return fd;
  }

  #isOurs(at: string, where: number, ours?: Ours): boolean {
    if (!ours) return false;
    const kind: CallKind = where === this.#bin ? "bin" : "entry";
    const st = this.#call(() => traced("lstat", kind, () => lstatSync(at, { throwIfNoEntry: false })), where);
    return !!st && st.ino === ours.ino && st.mtimeMs === ours.mtimeMs && st.mode === ours.mode;
  }

  /** Ends what a process before this one, or a call that failed, had begun: nothing that was taken is lost with it.
   * It comes before anything else is looked at: what is `known` must still speak of the time it was taken. */
  *settle(known: Known, force = false): Generator<void> {
    if (!force && !this.#binDirty) return;
    const taken = this.#inBin(TAKEN);
    const stage = this.#inBin(STAGE);
    const swap = this.#inBin(SWAP);
    const hasSwap = !!this.peek(swap);
    const hasStage = !!this.peek(stage);
    const hasTaken = !!this.peek(taken);
    if (!hasSwap && !hasStage && !hasTaken) {
      this.#binDirty = false;
      return;
    }
    const note = JSON.parse(traced("read_file", "note", () => readFileSync(this.#inBin(NOTE), "utf8"), this.#binId)) as Note;
    if (hasSwap) {
      if (this.#isOurs(swap, this.#bin, note.ours)) this.as(() => traced("unlink", "bin", () => unlinkSync(swap), this.#binId));
      else this.#place(swap, note.path);
    }
    if (hasStage) {
      if (hasTaken) {
        // Crashed after taking the old entry out and before placing ours: put it back if the spot is still empty.
        const there = this.#at(note.path);
        if (there) {
          try {
            this.#call(() => rename(taken, there.at, NOREPLACE, "entry", this.#binId), there.folder, taken);
            this.as(() => traced("unlink", "bin", () => unlinkSync(stage), this.#binId));
            return;
          } catch (e) {
            if (!isCode(e, "EEXIST", "ENOENT", "ENOTDIR")) throw e;
            if (isCode(e, "ENOENT", "ENOTDIR")) {
              this.forget(e);
              this.healSuspects();
            }
          }
        }
      }
      this.as(() => traced("unlink", "bin", () => unlinkSync(stage), this.#binId));
    }
    if (!this.peek(taken)) return;
    if (this.#isOurs(taken, this.#bin, note.ours)) {
      this.#discard();
      return;
    }
    if (!(yield* this.#judge(note, known)) && this.peek(taken)) this.#discard();
  }

  /** What was taken goes for good if it is all `known`, and back if not, where only ours may be left of it. True if it went. */
  *#judge(note: Note, known: Known, pin = false): Generator<void, boolean> {
    const dir = split(note.path).dir;
    let folder: { fd?: number } | undefined;
    let err: unknown;
    try {
      const all = yield* known(note.path, this.#inBin(TAKEN));
      if (all) this.#discard();
      else this.#back(note, (folder = pin && this.#held?.path === dir ? { fd: this.#letGo() } : undefined));
      return all;
    } catch (e) {
      err = e;
      throw e;
    } finally {
      this.#releasePin(folder, dir, err);
      if (pin && this.#held?.path === dir) this.forget(err);
    }
  }

  #releasePin(pinned: { fd?: number } | undefined, dir: string, err?: unknown): void {
    const fd = pinned?.fd;
    if (fd === undefined) return;
    pinned!.fd = undefined;
    this.#closeFolder(fd, dir, err);
  }

  #discard(): void {
    const taken = this.#inBin(TAKEN);
    if (this.peek(taken)?.isDirectory()) this.#call(() => traced("rename", "bin", () => renameSync(taken, this.#inBin(`${Date.now()}-${++this.#binned}`)), this.#binId), taken);
    else this.as(() => traced("unlink", "bin", () => unlinkSync(taken), this.#binId));
  }

  /** Moves a command's entry from `from` (in bin) back to `path` or beside whatever is there, never overwriting. */
  #place(from: string, path: string, pinned?: { fd?: number }): void {
    const { dir, name } = split(path);
    for (let tries = 1, n = 0; this.peek(from); tries++) {
      if (tries - n > TRIES) throw new Error(`what was ${path} can't be put back`);
      try {
        const into = pinned?.fd ?? this.#folder(this.#again(dir));
        if (into === undefined) continue;
        const at = `${self(into)}/${beside(name, n)}`;
        try {
          this.#call(() => rename(from, at, NOREPLACE, "entry", this.#binId), into, from);
        } catch (e) {
          if (!isCode(e, "EEXIST")) throw e;
          n++;
        }
      } catch (e) {
        if (!isCode(e, "ENOENT", "ENOTDIR", "EEXIST")) throw e;
        this.#releasePin(pinned, dir, e);
        this.forget(e);
        if (isCode(e, "ENOENT", "ENOTDIR")) this.healSuspects();
      }
    }
  }

  /** Puts what was taken back to its place, or beside what a command has put there since, in the `folder` it was in,
   * wherever that is by now. What stays is ours, if no command changed it, or nothing. */
  #back({ path, ours }: Note, pinned?: { fd?: number }): void {
    const { dir, name } = split(path);
    const taken = this.#inBin(TAKEN);
    const swap = this.#inBin(SWAP);
    for (let tries = 1, n = 0; this.peek(taken) && !this.#isOurs(taken, this.#bin, ours); tries++) {
      if (tries - n > TRIES) throw new Error(`what was ${path} can't be put back`);
      let targetDir = dir;
      try {
        const into = pinned?.fd ?? this.#folder((targetDir = this.#again(dir)));
        if (into === undefined) continue;
        const target = beside(name, n);
        const at = `${self(into)}/${target}`;
        const swaps = this.#isOurs(at, into, ours);
        if (swaps) {
          try {
            this.#call(() => rename(taken, at, EXCHANGE, "entry", this.#binId), into, at, taken);
            continue;
          } catch (e) {
            if (!isCode(e, ...NO_EXCHANGE)) {
              if (!isCode(e, "EEXIST")) throw e;
              n++;
              continue;
            }
          }
          // Without EXCHANGE (e.g. on FUSE), move `at` out to `swap` first and verify it is still ours before placing `taken`.
          this.#call(() => rename(at, swap, NOREPLACE, "entry", this.#binId), into, at);
          if (!this.#isOurs(swap, this.#bin, ours)) {
            this.#place(swap, `${targetDir}/${target}`, pinned);
            n++;
            continue;
          }
          try {
            this.#call(() => rename(taken, at, NOREPLACE, "entry", this.#binId), into, taken);
          } catch (e) {
            if (isCode(e, "EEXIST")) {
              this.as(() => traced("unlink", "bin", () => unlinkSync(swap), this.#binId));
              n++;
              continue;
            }
            if (!isBadFd(e)) {
              try {
                this.as(() => unlinkSync(swap));
              } catch {}
            }
            throw e;
          }
          this.as(() => traced("rename", "bin", () => renameSync(swap, taken), this.#binId));
          continue;
        }
        try {
          this.#call(() => rename(taken, at, NOREPLACE, "entry", this.#binId), into, taken);
        } catch (e) {
          if (!isCode(e, "EEXIST")) throw e;
          n++;
        }
      } catch (e) {
        if (!isCode(e, "ENOENT", "ENOTDIR", "EEXIST")) throw e;
        // Ours went from there in this moment, or the folder did.
        this.#releasePin(pinned, dir, e);
        this.forget(e);
        if (isCode(e, "ENOENT", "ENOTDIR")) this.healSuspects();
      }
    }
  }

  /** The folder `path`, made again if it went. One that a command has put something else in the place of is made beside that. */
  #again(path: string): string {
    if (this.roots.includes(path)) return path;
    const { dir, name } = split(path);
    const up = this.#again(dir);
    for (let n = 0; ; n++) {
      const at = `${up}/${beside(name, n)}`;
      const st = this.stat(at);
      if (st && !st.isDirectory()) continue;
      if (!st) {
        this.make(at);
        this.mode(at, 0o755);
      }
      return at;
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
      const name = traced("readdir", "bin", () => readdirSync(self(this.#bin)), this.#binId).find((one) => !RESERVED.has(one) && !kept.has(one));
      if (!name) return;
      try {
        for (const _ of this.#remove(this.#bin, Buffer.from(name))) {
          if (performance.now() < until) continue;
          await new Promise(setImmediate);
          if (this.#closed) return;
          until = performance.now() + TURN_MS;
        }
      } catch (e) {
        if (isBadFd(e)) throw e;
        kept.add(name);
      }
    }
  }

  /** Removes what is named `name` in the folder `dir`, held open. A command may still be in it, and work there. */
  *#remove(dir: number, name: Buffer): Generator<void> {
    const at = Buffer.concat([Buffer.from(`${self(dir)}/`), name]);
    const kind: CallKind = dir === this.#bin ? "bin" : "entry";
    const dirCheck = this.#fdCheck(dir);
    if (!this.#call(() => traced("lstat", kind, () => lstatSync(at), dirCheck), dir).isDirectory()) return this.#call(() => traced("unlink", kind, () => unlinkSync(at), dirCheck), dir);
    const folder = this.#call(() => folderBeneath(dir, name, dir === this.#bin ? "bin" : "dir", dirCheck), dir);
    if (folder === undefined) throw gone(name.toString());
    let err: unknown;
    try {
      if (!this.#user) traced("chmod", "dir", () => chmodSync(self(folder), 0o700), shortFd(folder));
      for (const one of this.#call(() => traced("readdir", "dir", () => readdirSync(`${self(folder)}/.`, "buffer"), shortFd(folder)), folder)) {
        yield* this.#remove(folder, one);
        yield;
      }
    } catch (e) {
      err = e;
      throw e;
    } finally {
      closeAfter(folder, "dir", err);
    }
    this.#call(() => traced("rmdir", kind, () => rmdirSync(at), dirCheck), dir);
  }

  /** Moves a file or link that is ready to `path`, and into the place of what is there if that is all `known`. False if a
   * command had its way with ours in that moment: what is there stands. */
  *put(from: string, path: string, known: Known): Generator<void, boolean> {
    const { folder, at } = this.#there(path);
    try {
      this.#call(() => rename(from, at, NOREPLACE, "entry", this.#fdCheck(folder)), folder);
      return true;
    } catch (e) {
      if (!isCode(e, "EEXIST")) throw e;
    }
    const { ino, mtimeMs, mode } = traced("lstat", "aside", () => lstatSync(from));
    const note: Note = { path, ours: { ino, mtimeMs, mode } };
    const taken = this.#inBin(TAKEN);
    this.#binDirty = true;
    this.#note(note);
    this.as(() => traced("rename", "aside", () => renameSync(from, taken), this.#binId));
    let fallback = false;
    try {
      this.#call(() => rename(taken, at, EXCHANGE, "entry", this.#binId), folder, at, taken);
    } catch (e) {
      if (!isCode(e, ...NO_EXCHANGE)) {
        if (!isBadFd(e)) this.as(() => traced("rename", "bin", () => renameSync(taken, from), this.#binId));
        throw e;
      }
      fallback = true;
    }
    if (fallback) {
      // Without EXCHANGE (e.g. on FUSE): stage ours, move the existing entry to `taken`, then NOREPLACE ours into place.
      const stage = this.#inBin(STAGE);
      this.as(() => traced("rename", "bin", () => renameSync(taken, stage), this.#binId));
      try {
        this.#call(() => rename(at, taken, NOREPLACE, "entry", this.#binId), folder, at);
      } catch (e) {
        if (!isBadFd(e)) this.as(() => traced("rename", "bin", () => renameSync(stage, from), this.#binId));
        throw e;
      }
      try {
        this.#call(() => rename(stage, at, NOREPLACE, "entry", this.#binId), folder);
      } catch (e) {
        if (isCode(e, "EEXIST")) {
          this.as(() => traced("rename", "bin", () => renameSync(stage, from), this.#binId));
          yield* this.#judge(note, known, true);
          return false;
        }
        if (isCode(e, "ENOENT", "ENOTDIR")) {
          this.as(() => traced("rename", "bin", () => renameSync(stage, from), this.#binId));
          if (yield* this.#judge(note, known, true)) this.healSuspects();
          throw e;
        }
        if (!isBadFd(e)) {
          try {
            this.#call(() => rename(taken, at, NOREPLACE, "entry", this.#binId), folder, taken);
            this.as(() => traced("rename", "bin", () => renameSync(stage, from), this.#binId));
          } catch {}
        }
        throw e;
      }
    }
    if (yield* this.#judge(note, known, true)) return true;
    if (!this.peek(taken)) return false;
    this.as(() => traced("rename", "bin", () => renameSync(taken, from), this.#binId));
    throw gone(path);
  }

  /** Makes a folder. Its own folder is there, and nothing has its name. */
  make(path: string): void {
    const { folder, at } = this.#there(path);
    this.#call(() => traced("mkdir", "dir", () => mkdirSync(at, 0o700), this.#fdCheck(folder)), folder);
  }

  /** Gives a folder its rights. */
  mode(path: string, mode: number): void {
    const folder = this.#folder(path);
    if (folder !== undefined) this.#call(() => traced("chmod", "dir", () => chmodSync(self(folder), mode), this.#fdCheck(folder)), folder);
  }

  /** Gives a file its mode and time, if it still is what it was: a command may write to it or swap it at any moment. Says what it is then. */
  redress(path: string, mode: number, mtime: number, was: Partial<Pick<Stats, "ino" | "size" | "mtimeMs" | "ctimeMs">>): Pick<Stats, "ino" | "size" | "mtimeMs" | "ctimeMs"> | undefined {
    const file = this.#file(path);
    if (!file) return undefined;
    let err: unknown;
    try {
      const { ino, size, mtimeMs, ctimeMs } = file.stat;
      if (ino !== was.ino || size !== was.size || was.mtimeMs === undefined || !sameMtimeProof(was.mtimeMs, mtimeMs, was.ctimeMs, ctimeMs)) return undefined;
      this.#call(() => dress(self(file.held), mode, mtime, "file"), file.held);
      const after = traced("fstat", "file", () => fstatSync(file.held), shortFd(file.held));
      return { ino, size, mtimeMs: after.mtimeMs, ctimeMs: after.ctimeMs };
    } catch (e) {
      err = e;
      if (isCode(e, "ENOENT")) return undefined;
      throw e;
    } finally {
      closeAfter(file.held, "file", err);
    }
  }
}

export function dress(at: string, mode: number, mtime: number, kind: CallKind = "file"): void {
  traced("chmod", kind, () => chmodSync(at, mode));
  traced("utimes", kind, () => utimesSync(at, mtime / 1000, mtime / 1000));
}

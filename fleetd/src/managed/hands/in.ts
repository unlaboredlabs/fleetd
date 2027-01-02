// The keeper's lots on their way in. The pieces are kept aside until the last one is here, so a hand-over cut halfway
// changed nothing, and then every file is moved into its place, whole. A place decides one thing: a path with a change
// of its own that the lot's sender hadn't seen stays as it is, and is said to be `refused`. What goes wrong halfway
// leaves nothing behind that the same lot, sent again, doesn't put right.
//
// On a new disk most of the files are in folders that aren't there at all. Those are built whole beside the pieces, by a
// thread (./unpack.ts), and come into their place with one rename each. Where something is there by then, what is in
// such a folder goes the way of any other entry. The folders of a lot that is `late` are built while the place does
// everything else: its sender waits for each piece, so that no command does.
import { closeSync, constants, fchownSync, fstatSync, lstatSync, mkdirSync, openSync, readlinkSync, readSync, rmSync, type Stats, statfsSync, symlinkSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { type Entry, type Lot, under } from "../../shared/managed/files.ts";
import { BadMessage } from "../../shared/managed/wire.ts";
import { type Files, type Here, pathOf, type Placed, type Row } from "./files.ts";
import { attachEbadf, closeAfter, closeLongFd, denied, type FdCheck, inspectEbadf, isBadFd, longFd, O_CLOEXEC, self, shortFd, tagError, traced } from "./libc.ts";
import { NAMED } from "./notices.ts";
import { ContentHash, hashBytes } from "./out.ts";
import { dress, gone, type Known, sameMtime, split, type Tree } from "./tree.ts";
import { type Apart, type Built, fill, folderName, type Made, Unpacking } from "./unpack.ts";
import type { Owner } from "./user.ts";

/** What the system says when a folder isn't there any more, or something else is. */
const MOVED = new Set(["ENOENT", "ENOTDIR", "EISDIR", "EEXIST", "ENOTEMPTY"]);
/** For one entry. Each time it doesn't go, a command changed something on its way in the moment before. */
const TRIES = 100;
const TURN_MS = 8;

/** An entry, and where its content or link is ready to be moved from. */
type Ready = { entry: Entry; from?: string; hash?: string | null; hasher?: ContentHash };

/** A folder that is built aside, and what the thread says it holds. */
type Folder = { path: string; built?: Built };

const made = function* (...lists: string[][]): Generator<Made[]> {
  for (const list of lists) for (const some of list) yield JSON.parse(some) as Made[];
};

export class MissingFile extends BadMessage {}

export const isDiskFull = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOSPC" || code === "SQLITE_FULL" || /database or disk is full|No space left on device/.test(String(error));
};
/** User-space margin kept before optional index writes stop, above WAL checkpoint size so they never touch root's 1% reserve. */
export const INDEX_KEEP = 2 << 20;
/** What a folder's rows take in the database, as a multiple of their JSON: once in `coming`, and once in the index. */
const ROWS_TAKE = 2;

export class Incoming {
  /** The folder `aside`, held open: only root can go to it by its path. */
  readonly #aside: number;
  readonly #asideId: FdCheck;
  #closed = false;
  #lot: { no: number; next: number; initial: boolean; late: boolean; whole: boolean; ready: Ready[]; folders: Folder[] } | undefined;
  /** Of each folder that the lot has something in: which of `folders` it is in, if any. */
  readonly #in = new Map<string, number | undefined>();
  #dropping = Promise.resolve();
  #unpacking: Unpacking | undefined;
  #unpacks: boolean;

  get initial(): boolean {
    return !!this.#lot?.initial;
  }
  get late(): boolean {
    return !!this.#lot?.late;
  }
  /** Whether it can build the folders of a late lot beside everything else. */
  get unpacks(): boolean {
    return this.#unpacks;
  }

  constructor(
    readonly files: Files,
    readonly tree: Tree,
    /** A folder of its own, on the mount of the folders. */
    readonly aside: string,
    /** Whose what is made there is to be. */
    readonly owner: Owner | undefined,
    /** The program of the thread that builds whole folders. Without one, every file goes by itself. */
    readonly program?: string,
  ) {
    this.#unpacks = !!program && !files.notices.fuse.size;
    files.settled = async () => {
      // Those of a lot that is being applied are its own to write down.
      const settled = () => !!this.#lot || !files.state.coming().length;
      if (!settled()) await this.#alone(async () => settled() || (await this.#drop()));
      return settled();
    };
    mkdirSync(aside, { recursive: true, mode: 0o700 });
    this.#aside = openSync(aside, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | O_CLOEXEC);
    this.#asideId = longFd(this.#aside);
    try {
      if (owner) fchownSync(this.#aside, owner.uid, owner.gid);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  readonly known: Known = (path, at) => this.files.known(path, at);

  /** Forgets a lot that isn't whole. What it took on the disk is free afterwards, and the place can go on, also when the
   * disk is too full for the database. */
  drop(): Promise<void> {
    return this.#alone(() => this.#drop());
  }

  /** One after another: a look can write down what came while a new link drops the lot. */
  #alone(work: () => Promise<unknown>): Promise<void> {
    const done = this.#dropping.then(async () => void (await work()));
    this.#dropping = done.catch(() => {});
    return done;
  }

  async #drop(): Promise<void> {
    this.#lot = undefined;
    this.#in.clear();
    await this.stop();
    const { state } = this.files;
    // A restore can leave the old mount seeing the folder even after removing it. Keep the
    // folder open and discard just its contents, including pieces left by a previous process.
    const dir = self(this.#aside);
    const coming = state.coming().map(({ path, folder, ino }) => {
      const moved = traced("lstat", "aside", () => lstatSync(`${dir}/${folder}`, { throwIfNoEntry: false }), this.#asideId)?.ino !== ino;
      return { path, folder, moved };
    });
    // That such a folder is still here says it never came. So it is only emptied until its rows are gone.
    const stays = new Set(coming.flatMap(({ folder, moved }) => (moved ? [] : [folder])));
    // Commands ran since one came, maybe: what the disk shows then counts, not the rows.
    if (coming.some(({ moved }) => moved)) this.files.notices.lost = true;
    await this.#empty(dir, stays);
    try {
      for (const { path, moved } of coming) await this.#came(path, moved);
    } catch (e) {
      if (!isDiskFull(e)) throw e;
      // The rows stay for the next time. No other lot comes in before, and no look counts as whole.
      return;
    }
    for (const folder of stays) await rm(`${dir}/${folder}`, { recursive: true, force: true });
  }

  /** Removes all that is in the folder aside, and of those that stay what is in them. */
  async #empty(dir: string, stays: ReadonlySet<string>): Promise<void> {
    const names = await readdir(dir).catch((e) => {
      tagError(e, "readdir", "aside");
      if ((e as NodeJS.ErrnoException | undefined)?.code === "EBADF") attachEbadf(e, inspectEbadf("readdir", "aside", this.#asideId));
      throw e;
    });
    let until = performance.now() + TURN_MS;
    for (const name of names) {
      // A whole folder, with maybe tens of thousands of files in it.
      if (name.startsWith("t")) {
        const all = stays.has(name) ? (await readdir(`${dir}/${name}`)).map((one) => `${name}/${one}`) : [name];
        for (const one of all) await rm(`${dir}/${one}`, { recursive: true, force: true });
        continue;
      }
      traced("rm", "aside", () => rmSync(`${dir}/${name}`, { recursive: true, force: true }), this.#asideId);
      if (performance.now() >= until) {
        await new Promise(setImmediate);
        until = performance.now() + TURN_MS;
      }
    }
  }

  /** Writes down what came into its place whole and wasn't yet: this process was ended in that moment or the one before, or
   * the disk was full. What a command took out of it since is then missing, and isn't taken for something that never came. */
  async #came(path: string, moved: boolean): Promise<void> {
    const { files } = this;
    const { state } = files;
    if (moved) for (const rows of state.rowsOf(path)) {
      state.db.transaction(() => files.putAll(path, JSON.parse(rows) as Made[], true))();
      await new Promise(setImmediate);
    }
    state.came(path);
  }

  /** Nothing is built any more once it returns. */
  async stop(): Promise<void> {
    const unpacking = this.#unpacking;
    this.#unpacking = undefined;
    await unpacking?.stop();
  }

  close(skip?: ReadonlySet<number>): void {
    if (this.#closed) return;
    this.#closed = true;
    closeLongFd(this.#asideId, skip);
  }

  /** One more piece. True when it was the last, and all the others are here: then the lot can be `built`. */
  async add(lot: Lot, data: Uint8Array): Promise<boolean> {
    if (lot.piece === 0) {
      await this.drop();
      if (this.files.state.coming().length) throw Object.assign(new Error("no disk room to forget the last lot"), { code: "ENOSPC" });
      this.#lot = { no: lot.no, next: 0, initial: !!lot.initial, late: !!lot.late, whole: this.#unpacks && !!(lot.initial || lot.late), ready: [], folders: [] };
    }
    const have = this.#lot;
    if (have?.no !== lot.no || have.next !== lot.piece) return false;
    if (lot.initial) have.initial = true;
    have.next++;
    let at = 0;
    const apart: Apart[] = [];
    try {
      // One piece can itself hold thousands of files. Batch `tree.as` per slice and yield outside it.
      let i = 0;
      while (i < lot.entries.length) {
        const until = performance.now() + TURN_MS;
        this.tree.as(() => {
          while (i < lot.entries.length) {
            const entry = lot.entries[i++]!;
            const from = at;
            at += entry.size;
            const folder = have.whole ? this.#folder(entry.kind === "dir" ? entry.path : split(entry.path).dir) : undefined;
            if (folder === undefined && entry.kind !== "dir" && this.#in.get(entry.path) !== undefined) {
              this.#unpacks = false;
              throw new Error("a folder of the lot is something else later on");
            }
            // Nothing is there that could go, and one of which only the time comes is missing.
            if (folder === undefined || entry.kind === "same") this.#keep(have.ready, entry, data.subarray(from, at));
            else if (entry.kind !== "gone") apart.push({ folder, at: entry.path.slice(have.folders[folder]!.path.length), entry, from });
            if (performance.now() >= until) break;
          }
        });
        if (i < lot.entries.length) await new Promise(setImmediate);
      }
      if (apart.length) await this.#apart(apart, data, have.late);
    } catch (e) {
      if (!isBadFd(e)) await this.drop();
      throw e;
    }
    return lot.last;
  }

  /** When it is through with the pieces it was given. */
  async idle(): Promise<void> {
    await this.#unpacking?.idle();
  }
  /** When all folders are built, or can't be. Nothing if there are none to build. */
  through(): Promise<unknown> | undefined {
    return this.#unpacking?.finish().catch(() => {});
  }

  /** Waits for the folders of the lot whose last piece is here. After it the lot can be applied. */
  async built(): Promise<void> {
    if (!this.#unpacking) return;
    // Whatever else the place is asked waits for it now.
    this.#unpacking.hurry();
    try {
      const built = await this.#unpacked(this.#unpacking.finish());
      this.#lot!.folders.forEach((folder, i) => (folder.built = built[i]));
    } catch (e) {
      if (!isBadFd(e)) await this.drop();
      throw e;
    }
  }

  /** Which of the lot's folders that aren't here `dir` is, or is in. */
  #folder(dir: string): number | undefined {
    if (this.#in.has(dir)) return this.#in.get(dir);
    const { files, tree } = this;
    const { folders } = this.#lot!;
    let folder: number | undefined;
    if (under(dir, tree.roots) && !tree.roots.includes(dir)) {
      folder = this.#folder(split(dir).dir);
      if (folder === undefined && !files.knows(dir) && !tree.roots.some((root) => under(root, [dir])) && !this.#there(dir)) folder = folders.push({ path: dir }) - 1;
    }
    this.#in.set(dir, folder);
    return folder;
  }

  /** Something is, or nobody can say: then each file finds out for itself. */
  #there(path: string): boolean {
    try {
      return !!this.tree.stat(path);
    } catch (e) {
      if (denied(e)) return true;
      throw e;
    }
  }

  async #apart(entries: Apart[], data: Uint8Array, late: boolean): Promise<void> {
    if (!this.#unpacking) {
      const fd = openSync(self(this.#aside), constants.O_RDONLY | constants.O_DIRECTORY | O_CLOEXEC);
      this.#unpacking = new Unpacking(this.program!, fd, this.owner, late);
    }
    await this.#unpacked(this.#unpacking.add(entries, data));
  }

  /** One that failed isn't asked again: the lot comes once more, and every file of it by itself. */
  async #unpacked<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (e) {
      this.#unpacks = false;
      throw e;
    }
  }

  #keep(ready: Ready[], entry: Entry, content: Uint8Array): void {
    const { roots } = this.tree;
    const next = `${self(this.#aside)}/${ready.length}`;
    if (!under(entry.path, roots)) throw new BadMessage(`${entry.path} isn't in a folder that is kept in step`);
    if (roots.some((root) => under(root, [entry.path]))) {
      if (entry.kind !== "dir") throw new BadMessage(`${entry.path} can only be a folder`);
      return;
    }
    if (entry.kind === "file") {
      const [part, parts] = entry.part ?? [0, 1];
      const before = ready.at(-1);
      let from = next;
      if (part) {
        if (before?.entry.path !== entry.path || before.entry.part?.[0] !== part - 1 || before.entry.part[1] !== parts) throw new BadMessage(`part ${part} of ${entry.path} follows no part`);
        from = before.from!;
        before.entry = entry;
        before.hasher!.push(content);
        if (part === parts - 1) {
          before.hash = before.hasher!.finish();
          before.hasher = undefined;
        }
      } else if (parts > 1) {
        const hasher = new ContentHash();
        hasher.push(content);
        ready.push({ entry, from, hasher });
      } else ready.push({ entry, from, hash: hashBytes(content) });
      traced("append_file", "aside", () => {
        const fd = openSync(from, constants.O_WRONLY | constants.O_APPEND | (part ? 0 : constants.O_CREAT | constants.O_EXCL) | O_CLOEXEC, 0o600);
        try {
          fill(fd, content, part ? fstatSync(fd).size : 0);
        } finally {
          closeSync(fd);
        }
      }, this.#asideId);
      if (part === parts - 1) dress(from, entry.mode!, entry.mtime!, "aside");
    } else if (entry.kind === "link") {
      traced("symlink", "aside", () => symlinkSync(Buffer.from(content), next), this.#asideId);
      ready.push({ entry, from: next, hash: Buffer.from(content).toString("base64") });
    } else ready.push({ entry });
  }

  /** Moves the whole lot into place, but for the paths it returns. Those and its number are the caller's to keep. */
  async apply(lot: Lot, took?: (refused: string[]) => void): Promise<string[]> {
    const { files } = this;
    const { ready, folders } = this.#lot!;
    let badFd = false;
    try {
      // A first lot also removes what it doesn't name.
      const compared = await files.compare(lot.after ? { edits: [...ready, ...folders.map(({ path }) => ({ entry: { path, kind: "dir" as const, size: 0 } }))] } : "all");
      if (!compared || !(await files.look(true))) throw Object.assign(new Error("no disk room to apply lot"), { code: "ENOSPC" });
      if (this.late && !this.#fits(folders)) throw Object.assign(new Error("no disk room for the lot's rows"), { code: "ENOSPC" });
      if (this.late) for (const [i, { path, built }] of folders.entries()) {
        if (!built) continue;
        const [{ ino }] = JSON.parse(built.dirs[0]!) as [Made];
        for (const rows of [...built.dirs, ...built.rest]) {
          files.state.comes(path, folderName(i), ino, rows);
          await new Promise(setImmediate);
        }
      }
      for (const { entry } of ready) {
        if (entry.kind !== "same" || files.get(entry.path)?.kind === "file") continue;
        // Removed here past what the sender had seen: that is refused below, as any other change is.
        if (lot.after === 0 || !this.#stands(entry, undefined, lot.seen)) throw new MissingFile(`${entry.path} isn't here, and only its time came`);
      }
      const refused: string[] = [];
      const kept: string[] = [];
      await files.steps(this.#moves(lot, ready, folders, refused, kept), false, true);
      // The refusal promises our version in the next lot, even when no command is running to finish the scan.
      if (kept.length && !(await files.fitWork(this.owner))) throw new Error("could not check ignored folders before refusing an edit");
      files.state.db.transaction(() => {
        for (const path of kept) files.keep(path);
        files.forgetGone(lot.seen);
        took?.(refused);
      })();
      files.clearPlaced();
      return refused;
    } catch (e) {
      badFd = isBadFd(e);
      throw e;
    } finally {
      if (!badFd) await this.drop();
    }
  }

  /** Whether the database has room for all that it is to hold of them. */
  #fits(folders: readonly Folder[]): boolean {
    const { bavail, bsize } = traced("statfs", "aside", () => statfsSync(self(this.#aside)), this.#asideId);
    let bytes = 0;
    for (const { built } of folders) for (const list of [built?.dirs, built?.rest]) for (const rows of list ?? []) bytes += Buffer.byteLength(rows);
    return bavail * bsize >= INDEX_KEEP + bytes * ROWS_TAKE;
  }

  *#moves(lot: Lot, ready: Ready[], folders: Folder[], refused: string[], kept: string[]): Generator<void> {
    const { files, tree } = this;
    const last: Entry[] = [];
    const keep = (path: string): void => {
      refused.push(path);
      kept.push(path);
    };
    for (const item of ready) if (!(yield* this.#tried(item.entry.path, lot, () => this.#take(item, lot, last)))) keep(item.entry.path);
    const whole: string[] = [];
    for (const [i, { path, built }] of folders.entries()) {
      if (!built) continue;
      const from = `${self(this.#aside)}/${folderName(i)}`;
      if (yield* this.#whole(path, from, built, lot, last)) whole.push(path);
      else for (const item of this.#one(path, from, built)) {
        ready.push(item);
        if (!(yield* this.#tried(item.entry.path, lot, () => this.#take(item, lot, last)))) keep(item.entry.path);
      }
    }
    if (lot.after === 0) {
      const names = new Set<string>();
      // With a file come the folders it is in.
      for (const some of [whole, ready.map(({ entry }) => entry.path)]) for (let path of some) for (; path && !names.has(path); path = split(path).dir) names.add(path);
      for (const path of files.others(names)) {
        if (under(path, whole)) continue;
        const clear = function* (this: Incoming): Generator<void, boolean> {
          if (files.get(path)) yield* this.#clear(path, lot.seen);
          return true;
        };
        // It is no path of the lot, so it isn't refused either: the keeper hears that it is here.
        if (!(yield* this.#tried(path, lot, clear.bind(this)))) kept.push(path);
      }
    }
    // A folder that can't be written to gets its rights last, the innermost first.
    for (const { path, mode } of last.reverse()) {
      const dress = function* (): Generator<void, boolean> {
        if (!tree.has(path)) return true;
        const missing = files.missingDir(split(path).dir, true);
        if (missing) {
          files.notices.add(missing, NAMED);
          throw gone(missing);
        }
        tree.mode(path, mode!);
        files.placed(path, { kind: "dir", mode: mode!, seen: lot.seen });
        files.put(path, { kind: "dir", mode });
        return true;
      };
      if (!(yield* this.#tried(path, lot, dress))) keep(path);
    }
  }

  /** Moves a folder that was built aside into its place with all that is in it, if that is as empty as it was. */
  *#whole(path: string, from: string, built: Built, lot: Lot, last: Entry[]): Generator<void, boolean> {
    const { files, tree } = this;
    let top = 0;
    // Before it is there: a command may change something in it the moment it is.
    for (const some of made(built.dirs)) {
      for (const { at, ino } of some) {
        if (!at) top = ino;
        files.notices.watch(path + at, from + at);
      }
      yield;
    }
    yield* files.caughtUp(path);
    // From here on nobody else looks at the index until it has all of this.
    const { dir } = split(path);
    // A change here on the way to it is one that each file has to be held against.
    if (lot.after && this.#stands({ path, kind: "dir", size: 0 }, undefined, lot.seen)) return false;
    if (files.knows(path) || files.missingDir(dir, true) || !tree.has(dir) || !tree.move(from, path)) return false;
    files.arrived(path, top);
    for (const some of made(built.dirs, built.rest)) {
      files.putAll(path, some satisfies Here[]);
      for (const { at, kind, mode, want } of some) if (kind === "dir" && want !== undefined && want !== mode) last.push({ path: path + at, kind, mode: want, size: 0 });
      yield;
    }
    files.state.came(path);
    return true;
  }

  /** What is in such a folder, as if each thing had come by itself. */
  *#one(path: string, from: string, built: Built): Generator<Ready> {
    for (const some of made(built.dirs, built.rest)) for (const { at, kind, mode, want, mtime, size, hash } of some) {
      if (kind !== "dir") yield { entry: { path: path + at, kind, mode, mtime, size }, from: from + at, hash };
      else if (want !== undefined) yield { entry: { path: path + at, kind, mode: want, size: 0 } };
    }
  }

  /** Whether normal file rights keep this user from `path` (as opposed to an unexpected filesystem error). */
  #barred(path: string): boolean {
    if (this.owner?.sudo) return false;
    const { roots } = this.tree;
    for (let at = path; at && !roots.includes(at); at = split(at).dir) {
      if (this.files.isUnreadable(at)) return true;
      let st: Stats | undefined;
      try {
        st = this.tree.stat(at);
      } catch (e) {
        if (denied(e)) return true;
        throw e;
      }
      if (st?.isDirectory()) {
        if (this.tree.names(at) === undefined) return true;
        if (!this.owner && !(st.mode & 0o200)) return true;
        if (this.owner && st.uid !== this.owner.uid && (st.gid === this.owner.gid ? !(st.mode & 0o020) : !(st.mode & 0o002))) return true;
      } else if (st && at === path && st.uid !== (this.owner?.uid ?? process.getuid?.())) return true;
    }
    return false;
  }

  /** Does `work` on what the index knows to be at `path`, and again when a command changed something there in the moment
   * before. False if it says so, or something there isn't to be changed. */
  *#tried(path: string, _lot: Lot, work: () => Generator<void, boolean>): Generator<void, boolean> {
    for (let tries = 1; ; tries++) {
      yield;
      // Whatever runs here may have changed something since the last one.
      yield* this.files.caughtUp(path);
      try {
        return yield* work();
      } catch (e) {
        if (isBadFd(e)) throw e;
        // A folder on the way may have gone in this moment: then the notices have it now.
        this.files.heal();
        if (denied(e) && this.#barred(path)) return false;
        if (tries === TRIES || !MOVED.has((e as NodeJS.ErrnoException).code ?? "")) throw e;
        this.files.notices.add(path, NAMED);
      }
    }
  }

  /** Puts one entry into its place, or says false if what is there stands. */
  *#take(item: Ready, lot: Lot, last: Entry[]): Generator<void, boolean> {
    const stands = lot.after === 0 ? undefined : this.#stands(item.entry, item.from, lot.seen);
    // What is the same already stays our change all the same: it reaches the keeper after theirs, and counts there.
    if (!stands) return yield* this.#move(item, lot.seen, last);
    // No command runs yet, so it is one of ours that was cut off before it got its rights.
    const { entry } = item;
    if (stands === "same" && this.initial && entry.kind === "dir" && (entry.mode! & 0o700) !== 0o700 && this.files.get(entry.path)?.mode === 0o700) last.push(entry);
    return stands !== "other";
  }

  *#move({ entry, from, hash }: Ready, seen: number, last: Entry[]): Generator<void, boolean> {
    const { files, tree } = this;
    const { path, kind } = entry;
    if (kind === "gone") {
      yield* this.#clear(path, seen);
      return true;
    }
    yield* this.#way(split(path).dir, seen);
    if (kind === "dir") {
      const mode = entry.mode!;
      const can = (mode & 0o700) === 0o700;
      if (!tree.stat(path)?.isDirectory()) yield* this.#make(path, seen);
      if (can) {
        tree.mode(path, mode);
        files.placed(path, { kind: "dir", mode, seen });
      } else last.push(entry);
      files.put(path, can ? { kind, mode } : { kind });
    } else if (kind === "same") {
      const prev = files.get(path);
      const { ino, size, mtime: mtimeMs } = prev ?? {};
      const knownHash = prev?.hash ?? null;
      let placedHash = knownHash;
      if (!placedHash && prev && prev.size > 0 && !prev.young && !files.isMapped(ino!)) {
        const before = tree.stat(path);
        if (before?.isFile() && before.ino === ino && before.size === size && before.ctimeMs === prev.ctime && sameMtime(mtimeMs!, before.mtimeMs)) {
          const got = yield* files.hashOf(path);
          const after = tree.stat(path);
          if (got && after?.isFile() && after.ino === ino && after.size === size && after.ctimeMs === before.ctimeMs && sameMtime(before.mtimeMs, after.mtimeMs) && !files.isMapped(ino!)) placedHash = got;
        }
      }
      const now = tree.redress(path, entry.mode!, entry.mtime!, { ino, size, mtimeMs, ctimeMs: prev?.ctime });
      if (now && (now.size === 0 || placedHash !== null)) {
        files.placed(path, { kind: "file", size: now.size, mode: entry.mode!, mtime: now.mtimeMs, hash: placedHash, ...(knownHash === null && placedHash !== null ? { unhashed: true } : {}), seen });
      }
      files.put(path, now ? { kind: "file", ino: now.ino, size: now.size, mtimeMs: now.mtimeMs } : { kind: "file", ino: 0 }, 1, now ? knownHash : null);
    } else {
      const { ino, size, mtimeMs } = traced("lstat", "aside", () => lstatSync(from!), this.#asideId);
      const goal: Placed =
        kind === "file"
          ? { kind: "file", size, mode: entry.mode!, mtime: mtimeMs, hash: hash ?? null, seen }
          : { kind: "link", size, hash: hash!, seen };
      files.placed(path, goal);
      let ok: boolean;
      try {
        ok = yield* tree.put(from!, path, this.known);
      } catch (e) {
        if (!isBadFd(e) && traced("lstat", "aside", () => lstatSync(from!, { throwIfNoEntry: false }), this.#asideId)) files.unplaced(path);
        throw e;
      }
      if (!ok) {
        files.unplaced(path);
        files.notices.add(path, NAMED);
        return false;
      }
      if (files.get(path)?.kind === "dir") files.drop(path, seen);
      files.put(path, { kind, ino, size, mtimeMs, ...(kind === "file" ? { mode: entry.mode! } : {}) }, 0, hash ?? null);
    }
    return true;
  }

  /** Takes away what the index knows to be there, and nothing that came there since. */
  *#clear(path: string, seen: number): Generator<void> {
    this.files.placed(path, { kind: "gone", seen });
    try {
      yield* this.tree.clear(path, this.known);
    } catch (e) {
      if (!isBadFd(e)) {
        try {
          if (this.tree.stat(path)) this.files.unplaced(path);
          else this.files.cleared(path, seen);
        } catch {}
      }
      throw e;
    }
    this.files.cleared(path, seen);
    this.files.drop(path, seen);
  }

  /** The folders to `dir`: the lot's sender has them, or it wouldn't have something in them. */
  *#way(dir: string, seen: number): Generator<void> {
    if (this.tree.has(dir)) {
      const missing = this.files.missingDir(dir, true);
      if (!missing) return;
      this.files.notices.add(missing, NAMED);
      throw gone(missing);
    }
    yield* this.#way(split(dir).dir, seen);
    yield* this.#make(dir, seen);
    this.tree.mode(dir, 0o755);
    this.files.placed(dir, { kind: "dir", mode: 0o755, seen });
    this.files.put(dir, { kind: "dir", mode: 0o755 });
  }

  *#make(path: string, seen: number): Generator<void> {
    const { files, tree } = this;
    // One that was here until this moment took files along that only a look finds gone.
    if (files.get(path)?.kind === "dir") throw gone(path);
    if (tree.stat(path)) yield* this.#clear(path, seen);
    files.placed(path, { kind: "dir", mode: 0o700, seen });
    try {
      tree.make(path);
    } catch (e) {
      if (!isBadFd(e)) {
        try {
          if (!tree.stat(path)?.isDirectory()) files.unplaced(path);
        } catch {}
      }
      throw e;
    }
    tree.names(path, (folder) => files.notices.watch(path, folder));
  }

  /** Whether something changed here past `seen` that can't be along with this entry (`meets`), or made the same of it. */
  #stands(entry: Entry, from: string | undefined, seen: number): "same" | "other" | undefined {
    const { files } = this;
    const newer = (row: Row | undefined): row is Row => !!row && files.newer(row, seen);
    const row = files.get(entry.path);
    if (newer(row) && !this.#same(row, entry, from)) return "other";
    if (entry.kind !== "dir" && files.changedIn(entry.path, seen)) return "other";
    for (let { dir } = split(entry.path); dir; { dir } = split(dir)) {
      const folder = files.get(dir);
      // One that went and is there again: the lot that says it went takes this entry's file along.
      if (newer(folder) && (folder.kind !== "dir" || folder.went > seen)) return entry.kind === "gone" ? "same" : "other";
    }
    return newer(row) ? "same" : undefined;
  }

  /** Both sides made the same of it. */
  #same(row: Row, entry: Entry, from: string | undefined): boolean {
    if (row.kind === "file" && entry.kind === "file") {
      const here = this.tree.open(pathOf(row));
      if (!here) return false;
      let there: number | undefined;
      let err: unknown;
      try {
        there = traced("open", "aside", () => openSync(from!, "r"), this.#asideId);
        return sameBytes(here.fd, there);
      } catch (e) {
        err = e;
        throw e;
      } finally {
        closeAfter(here.fd, "file", err);
        if (there !== undefined) closeAfter(there, "aside", err);
      }
    }
    if (row.kind === "link" && entry.kind === "link") return !!this.tree.link(pathOf(row))?.equals(traced("readlink", "aside", () => readlinkSync(from!, "buffer"), this.#asideId));
    return row.kind === entry.kind && (row.kind === "gone" || row.kind === "dir");
  }
}

function sameBytes(a: number, b: number): boolean {
  if (traced("fstat", "file", () => fstatSync(a), shortFd(a)).size !== traced("fstat", "aside", () => fstatSync(b), shortFd(b)).size) return false;
  const [one, other] = [Buffer.allocUnsafe(256 << 10), Buffer.allocUnsafe(256 << 10)];
  for (;;) {
    const n = traced("read", "file", () => readSync(a, one), shortFd(a));
    if (n !== traced("read", "aside", () => readSync(b, other), shortFd(b)) || one.compare(other, 0, n, 0, n) !== 0) return false;
    if (!n) return true;
  }
}

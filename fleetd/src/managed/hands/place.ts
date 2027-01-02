// A place where commands run: the command box beside a coding program, or the agent's computer. One `Place` for each
// disk, on the messages of ../../shared/managed/operation.ts; what they promise is kept here:
//
//  - A command's name is written down before anything of it runs, and never forgotten, so it can't run twice. What
//    still ran when this process ended is stopped as the next one starts, and ends "unknown".
//  - Its output (./run.ts) and its end (./state.ts) stay on the disk until the keeper has saved them, and go out from
//    there, from any position, on any link.
//  - What it changed is found by looking (./files.ts) and goes out in lots (./out.ts); `end` goes after them.
//
// One thing at a time comes in, in the order it was sent, whichever link it is on.
import { appendFileSync, chmodSync, chownSync, constants, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { basename, join } from "node:path";
import { ALSO, answer, type Lot, named, type Spent, take } from "../../shared/managed/files.ts";
import { type Begin, type End, type Gate, type Keeperward, type Placeward, placeward, type Refused, type Result, type Two } from "../../shared/managed/operation.ts";
import type { Most } from "../../shared/managed/parts.ts";
import { BadMessage, encode, type Framed, LIMITS, OtherProtocol, PROTOCOL, Reader } from "../../shared/managed/wire.ts";
import { Files, type Limited, YOUNG_MS } from "./files.ts";
import { Incoming, MissingFile } from "./in.ts";
import { Leaf } from "./leaf.ts";
import { closeAfter, closeLongFd, closeQuietly, ebadfInfo, errorTag, type FdCheck, isBadFd, longFd, O_CLOEXEC, self, shortFd, traced } from "./libc.ts";
import { FOLDER_LIMIT_MS, Notices } from "./notices.ts";
import { hashOf, outgoing } from "./out.ts";
import { type Launch, launchHere, Run } from "./run.ts";
import { type Op, State } from "./state.ts";
import { type Root, Tree } from "./tree.ts";
import type { Owner } from "./user.ts";

/** One link to the keeper, whole messages out and any pieces in. A `send` that waits holds back what isn't urgent. */
export interface Link {
  send(message: Uint8Array): void | Promise<void>;
  close(): void;
  listen(on: { bytes: (chunk: Uint8Array) => void | Promise<void>; closed: () => void }): void;
}

const SAFE_CODE = /^(E|SQLITE_)[A-Z0-9_]{1,48}$/;
const SAFE_PART = /^[a-z][a-z0-9_]{0,23}$/;

/** Safe, path-free diagnostic summary for logs and `refused.detail`: `<CODE>` or `<CODE>.<call>.<kind>[.<state>]`. */
export function errorDetail(error: unknown, fallback = ""): string {
  const err = error as NodeJS.ErrnoException | undefined;
  const code = typeof err?.code === "string" && SAFE_CODE.test(err.code) ? err.code : undefined;
  if (!code) return fallback || (error instanceof Error ? error.name : "");
  const tag = errorTag(error);
  const call = tag?.call ?? (typeof err?.syscall === "string" ? err.syscall : undefined);
  const kind = tag?.kind ?? (call ? "unknown" : undefined);
  if (call && kind && SAFE_PART.test(call) && SAFE_PART.test(kind)) {
    const info = ebadfInfo(error);
    const state = info ? (!info.open ? "closed" : info.sameFile === false ? "reused" : info.sameFile === true ? "same" : "open") : undefined;
    const detail = state ? `${code}.${call}.${kind}.${state}` : `${code}.${call}.${kind}`;
    if (detail.length <= 100) return detail;
  }
  return code;
}

/** What the processors did since they started: all of it in this program, the rest as the whole machine has it. */
function times(): { at: number; program: number; disk: number; stolen: number } {
  const { user, system } = process.cpuUsage();
  const all = process.platform === "linux" ? readFileSync("/proc/stat", "utf8").split("\n", 1)[0]!.split(/ +/) : [];
  // In hundredths of a second (proc_stat(5)).
  return { at: performance.now(), program: (user + system) / 1000, disk: Number(all[5] ?? 0) * 10, stolen: Number(all[8] ?? 0) * 10 };
}

/** Errors may contain paths or command data. Keep the operation, error code, call and path kind in the helper log. */
function disconnect(link: Link, why: string, error?: unknown): void {
  console.error("Command connection closed:", why, errorDetail(error));
  link.close();
}

export type Options = {
  /** The disk's name, which the keeper gave it. */
  disk: string;
  /** For a new disk that was made with the files as of a lot of the keeper's: its number. */
  base?: number;
  /** A folder for what is kept here. No command can see it, and it is on the same mount as the folders below. */
  state: string;
  /** The folders kept in step. */
  files: Root[];
  /** A cgroup to make each command's in. No process is in it itself, and its children have the memory controller. */
  cgroup: string;
  /** Whose the files are, and the commands' streams. */
  owner?: Owner;
  launch?: Launch;
  /** A variable's value that no message holds. */
  secret?: (name: string) => string | undefined;
  /** Where a command's whole output goes when it is more than is passed on: `dir` here is `path` for commands. On the same mount. */
  output: Root;
  /** The most memory one command gets. */
  memory?: number;
  /** The names of the processes that each stand for a container, where commands can start any: one that a command left
   * running counts as any other program it left. */
  containers?: readonly string[];
  /** The most a command may write, both streams together: it is ended there. */
  outputBytes?: number;
  /** The most that goes back at a command's end. What is over it stays here, with the files (`left: "size"`). */
  returnBytes?: number;
  /** The most that is passed on of each of `files` that is kept in part (`also`), instead of its own limits. */
  part?: Most;
  /** On the computer, leave whole ignored folders there to keep the saved files within this much. */
  workMost?: Most;
  /** What the agent is told of the rest, between the name of the folder and the paths. */
  stays?: string;
  /** A file that is there while the disk rests (`#rest`): whoever puts the machine to sleep looks for it. */
  rested?: string;
  /** A program that imports ./unpack.ts, for a thread that builds a new disk's folders. */
  unpack?: string;
};

const TICK_MS = 100;
/** For Git in all at a command's end, and in the background look that one may have to wait for. Past it, package folders
 * that Git said nothing of wait for the next batch. Not for what stays of a folder over its limit: that waits for Git. */
const GIT_LOOK_MS = 5_000;
/** Back-to-back commands holding off tool batches on FUSE get one batch in a gap after this long. */
export const TOOL_STARVE_MS = 120_000;
const OUTPUT_BYTES = 1 << 30;
const RETURN_BYTES = 512 << 20;
/** So much output goes in one message: others take their turn in between. */
const OUTPUT_PIECE = 256 << 10;
const OUTPUTS_KEPT = 4;
/** User-space margin kept before optional index writes stop, above WAL checkpoint size so they never touch root's 1% reserve. */
const INDEX_KEEP = 2 << 20;
/** Minimum free space (in root's saving reserve when running as root, else user space) kept below essential saving scans. */
const SAVE_KEEP = 512 << 10;
/** Maximum SQLite growth allowed into root's saving reserve while user space is below INDEX_KEEP.
 *  Plus one WAL autocheckpoint (256 pages = 1 MiB), this stays under 1.5 MiB so a 2 GiB disk keeps its root headroom. */
const SAVE_INDEX_BUDGET = 512 << 10;

const isDiskFull = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOSPC" || code === "SQLITE_FULL" || /database or disk is full|No space left on device/.test(String(error));
};

const unescapeMount = (s: string): string => s.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));

function blockReservePath(dir: string): string | undefined {
  const dev = BigInt(statSync(dir).dev);
  const major = Number(((dev & 0xfff00n) >> 8n) | ((dev & 0xfffff00000000000n) >> 32n));
  if (major === 0) return undefined;
  const minor = Number((dev & 0xffn) | ((dev & 0xffffff00000n) >> 12n));
  const name = basename(readlinkSync(`/sys/dev/block/${major}:${minor}`));
  const file = `/sys/fs/ext4/${name}/reserved_clusters`;
  return existsSync(file) ? file : undefined;
}

/** On ext4 as root, `bfree` includes `reserved_clusters` (which even root cannot allocate). */
function ext4ReservePath(dir: string): string | undefined {
  if (process.geteuid?.() !== 0) return undefined;
  try {
    const direct = blockReservePath(dir);
    if (direct) return direct;
    // On overlayfs (repo-backed agents), `stat(dir).dev` has major 0; follow `upperdir` to the backing block device.
    const target = realpathSync(dir);
    let upper: string | undefined;
    let best = -1;
    for (const line of readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
      const sep = line.indexOf(" - ");
      if (sep < 0) continue;
      const mountPoint = unescapeMount(line.slice(0, sep).split(" ")[4] ?? "");
      if (!mountPoint) continue;
      const matches = target === mountPoint || (mountPoint === "/" ? target.startsWith("/") : target.startsWith(`${mountPoint}/`));
      if (!matches || mountPoint.length < best) continue;
      const after = line.slice(sep + 3).split(" ");
      best = mountPoint.length;
      if (after[0] !== "overlay") {
        upper = undefined;
        continue;
      }
      const match = /(?:^|,)upperdir=([^,]+)/.exec(after[2] ?? "");
      upper = match ? unescapeMount(match[1]!) : undefined;
    }
    return upper ? blockReservePath(upper) : undefined;
  } catch {
    return undefined;
  }
}

/** A gate before sleep that still compares folders, and those it answers with it. */
type SleepGate = { link: Link; asked: Asked; m: Gate; also: readonly Gate[] };

/** What one link asked for, and has had. */
type Asked = {
  link: Link;
  sleep?: boolean;
  /** The newest of our lots it has, and the one on its way. */
  own: number;
  lot?: { no: number; after: number; paused: boolean; pieces: Generator<Framed<Lot> | undefined, void> };
  /** Operations it follows, up to where. */
  ops: Map<string, { sent: Two; ended: boolean }>;
  /** Said once our lots up to `lot` went out. */
  after: { lot: number; message: Keeperward }[];
  /** `gate({ tools: "next" })` requests parked while ignored folders are resting on FUSE. */
  nextGates: Gate[];
  /** Whether this link was last told that tool work is pending (`tools: true`). */
  toldTools: boolean;
  wake: () => void;
};

export class Place {
  readonly #state: State;
  readonly #rested: boolean;
  readonly #tree: Tree;
  readonly #notices = new Notices();
  readonly #files: Files;
  readonly #in: Incoming;
  readonly #out: string;
  /** The folder for whole outputs, held open: commands see it. */
  readonly #whole: number;
  readonly #wholeId: FdCheck;
  /** Those that run, or left something that does. */
  readonly #runs = new Map<string, Run>();
  /** Commands whose processes are still running (O(1) check for `Files.running`). */
  readonly #live = new Set<string>();
  /** Ended commands with detached processes still alive (refreshed on ticks and boundaries). */
  readonly #detached = new Set<string>();
  /** True while a sleep gate with no active command is scanning so detached resting is bypassed. */
  #sleepFlushing = false;
  /** Waits for its next batch. Any message that asks for something calls it off. */
  #sleepGate?: SleepGate;
  /** True after a detached-only tick observed `toolsPaused` so the first unpaused tick runs `prioritize`. */
  #detachedPaused = false;
  /** When tool work on FUSE first waited under running commands. */
  #toolStarvedAt: number | undefined;
  /** Lot number of the most recent tool batch on FUSE, cleared when it finishes unpaused. */
  #toolLot: number | undefined;
  #drainingNext = false;
  #activeNext: Promise<number | undefined> | undefined;
  #gapBatch = false;
  #lotDone: { no: number; resolve: () => void } | undefined;
  /** Those that end by and by. */
  readonly #ends = new Set<Promise<void>>();
  #queued: { running?: string; finish: (started: number, held: boolean, took: Limited) => boolean; answer: PromiseWithResolvers<boolean> }[] = [];
  readonly #times = new Map<string, { exited: number; queued: number; started: number; ready: number; git: number; source: number; search: number }>();
  /** What came for operations that are over: it does nothing, but the keeper wants to hear that it came. */
  readonly #late = new Map<string, { input: number; closed: boolean; seq: number }>();
  /** Ends that could not be written to SQLite yet: retried when room returns or on reconnect. */
  readonly #pendingEnds = new Map<string, { end: End; left: boolean }>();
  #asked: Asked | undefined;
  /** A released background file belongs to the disk until acknowledged, even across a new link. */
  #large?: { path: string; lot: number; sent?: boolean };
  readonly #interrupted = new Map<string, number>();
  #applying = false;
  #turn: Promise<void> = Promise.resolve();
  /** A late lot that is all here, and whose folders are still being built. */
  #building?: { link: Link; lot: Lot };
  #ticker: ReturnType<typeof setInterval> | undefined;
  #ticking = false;
  /** A sleep gate followed by disconnect. Leave the database alone until a new keeper is admitted. */
  #cutoff = false;
  /** An initial restore ran out of disk space: refuse every further operation so half-restored files are never used. */
  #poisoned = false;
  /** Bytes of files sent while commands ran, since none did. */
  #streamed = 0;
  #closed = false;
  readonly #badFds = new Set<number>();
  #closing: Promise<void> | undefined;

  get closed(): boolean {
    return this.#closed;
  }

  /** Opens the disk, whoever used it before. Throws `Lost` if it isn't what it was. */
  /** Those of this program that are open. */
  static readonly #all = new Set<Place>();
  /** A new disk's first lot, since its first piece. */
  #first?: ReturnType<typeof times> & { entries: number };

  static async open(options: Options): Promise<Place> {
    const place = new Place(options);
    try {
      await place.#open();
      Place.#all.add(place);
    } catch (e) {
      await place.close();
      throw e;
    }
    return place;
  }

  private constructor(readonly options: Options) {
    const { state, disk, base = 0, files, owner } = options;
    let whole: number | undefined;
    let st: State | undefined;
    let tree: Tree | undefined;
    let incoming: Incoming | undefined;
    try {
      // A nonempty marker names a boot that could still have writers. Consume it before doing any work.
      const marker = options.rested && lstatSync(options.rested, { throwIfNoEntry: false });
      this.#rested = !!marker && marker.isFile() && marker.size === 0;
      if (options.rested) rmSync(options.rested, { force: true });
      mkdirSync(state, { recursive: true, mode: 0o700 });
      this.#out = join(state, "output");
      mkdirSync(this.#out, { recursive: true });
      mkdirSync(options.output.dir, { recursive: true });
      whole = openSync(options.output.dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | O_CLOEXEC);
      this.#whole = whole;
      this.#wholeId = longFd(whole);
      for (const { path, dir } of files) {
        if (statfsSync(dir).type === 0x65735546) this.#notices.fuse.add(path); // FUSE_SUPER_MAGIC
      }
      const roots = files.map(({ dir }) => statSync(dir)).map(({ dev, ino }) => `${dev}:${ino}`);
      st = new State(join(state, "state.sqlite"), disk, base, roots.join(" "));
      this.#state = st;
      const bin = join(state, "bin");
      mkdirSync(bin, { recursive: true });
      if (owner) chownSync(bin, owner.uid, owner.gid);
      tree = new Tree(files, bin, owner);
      this.#tree = tree;
      const dbPath = join(state, "state.sqlite");
      const pageSize = this.#state.db.query<{ page_size: number }, []>("PRAGMA page_size").get()?.page_size || 4096;
      const pageCount = this.#state.db.query<{ page_count: number }, []>("PRAGMA page_count");
      const reservePath = ext4ReservePath(state);
      let lowSpacePages: number | undefined;
      this.#files = new Files(this.#state, this.#tree, this.#notices, (path) => hashOf(this.#tree, path), () => [...this.#runs.values()].flatMap((run) => run.leaf.mapped()), (essential) => {
        const { bavail, bfree, bsize } = traced("statfs", "state", () => statfsSync(state));
        const block = bsize || 4096;
        const userFree = bavail * block;
        if (userFree >= INDEX_KEEP) {
          lowSpacePages = undefined;
          return true;
        }
        if (!essential) return false;
        let avail = userFree;
        if (process.geteuid?.() === 0) {
          let reserved = 0;
          if (reservePath) {
            try {
              reserved = Number(readFileSync(reservePath, "utf8")) || 0;
            } catch {}
          }
          avail = Math.max(0, bfree - reserved) * block;
        }
        const pages = pageCount.get()?.page_count ?? 0;
        const diskDb = statSync(dbPath, { throwIfNoEntry: false })?.size ?? 0;
        const pendingDb = Math.max(0, pages * pageSize - diskDb);
        if (avail - pendingDb < SAVE_KEEP) return false;
        lowSpacePages ??= pages;
        return (pages - lowSpacePages) * pageSize < SAVE_INDEX_BUDGET;
      });
      this.#files.running = () => this.#running();
      this.#files.detached = () => this.#hasDetached();
      if (options.workMost) this.#files.work = { root: files[0]!, most: options.workMost, part: options.part };
      incoming = new Incoming(this.#files, this.#tree, join(state, "in"), owner, options.unpack);
      this.#in = incoming;
    } catch (e) {
      incoming?.close();
      void tree?.close();
      try {
        st?.close(false);
      } catch {}
      closeQuietly(whole);
      this.#notices.close();
      throw e;
    }
  }

  async #open(): Promise<void> {
    await this.#in.drop();
    for (const leaf of Leaf.left(this.options.cgroup)) {
      leaf.signal("SIGKILL");
      if (!(await leaf.empty(10_000))) throw new Error(`what ran in ${leaf.dir} can't be stopped`);
      leaf.remove();
    }
    await this.#files.alone(async () => {
      // No work of its own: it only ends what was begun, and then the bin can go before anything needs room.
      await this.#files.steps([]);
      await this.#tree.empty();
      if (!(await this.#files.first())) this.#notices.lost = true;
      // A replacement process may open a disk between two requests for tool output.
      if (this.#files.pending || this.#state.left().length) this.#files.tools = this.options.files[0];
      const { closed } = this.#state.meta;
      const wake = this.#rested && closed === 1;
      await this.#look(new Set(), true, wake);
    });
    const size = this.#state.left().length > 0 || this.#files.pending || this.#notices.lost;
    for (const op of this.#state.open()) {
      if (op.ended) continue;
      this.#sayFiles(op.op, true);
      this.#state.ended(this.#end(op.op, { result: { how: "unknown" } }, size ? "size" : undefined));
    }
  }

  /** Stops using this Place at once (e.g. after a closed/reused descriptor) and tears it down once the current turn ends. */
  #failClose(error?: unknown): void {
    const fd = ebadfInfo(error)?.fd;
    if (fd !== undefined) this.#badFds.add(fd);
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#ticker);
    this.#ticker = undefined;
    this.#asked?.link.close();
    void this.#closeOnce();
  }

  /** Stops what runs and writes everything down. The disk can be opened again, on another machine too. */
  close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#ticker);
    this.#ticker = undefined;
    this.#asked?.link.close();
    return this.#closeOnce();
  }

  #closeOnce(): Promise<void> {
    Place.#all.delete(this);
    return (this.#closing ??= (async () => {
      await this.#turn;
      await Promise.all([...this.#runs.values()].map((run) => run.kill()));
      await Promise.all(this.#ends);
      this.#flushEnds();
      await this.#files.alone(async () => {});
      for (const run of this.#runs.values()) run.over();
      try {
        let saved = false;
        try {
          if (!this.#badFds.size && !this.#poisoned) this.#files.saveDeferred(this.options.files[0]!);
          else this.#state.set({ deferred: "" });
          saved = true;
        } catch (error) {
          if (!isDiskFull(error)) {
            this.#state.close(false);
            throw error;
          }
        }
        this.#state.close(saved && (await this.#sync()));
      } catch (error) {
        if (!isDiskFull(error)) throw error;
      } finally {
        await this.#sync();
        await this.#in.stop();
        this.#in.close(this.#badFds);
        await this.#tree.close(this.#badFds);
        closeLongFd(this.#wholeId, this.#badFds);
        this.#notices.close(this.#badFds);
      }
    })());
  }

  async #sync(): Promise<boolean> {
    return (await Bun.spawn(["sync", "-f", this.options.state], { stdio: ["ignore", "ignore", "ignore"] }).exited) === 0;
  }

  /** Nobody is there and nothing has still to end: the machine may go for good now, as it does when it sleeps for long, and
   * the disk go on with another. A new link, even one that has already gone again, needs a fresh look and sync. */
  #idle(): void {
    if (!this.#closed && !this.#asked && !this.#poisoned && (!this.#runs.size || this.#cutoff) && this.options.rested) {
      void this.#rest(this.options.rested).catch((e) => {
        if (isBadFd(e)) this.#failClose(e);
        console.error("Could not prepare for sleep", e);
      });
    }
  }

  async #rest(rested: string): Promise<void> {
    const turn = this.#turn;
    const may = () => !this.#closed && !this.#asked && !this.#poisoned && (!this.#runs.size || this.#cutoff) && this.#turn === turn && this.#state.open().every(({ ended }) => ended);
    await turn;
    // By then no file is too young for its time to say that it is as it was.
    await Bun.sleep(YOUNG_MS + 1);
    if (!may()) return;
    let incomplete = false;
    await this.#files.alone(async () => {
      ({ incomplete } = await this.#look(new Set()));
      if (!incomplete && !this.#runs.size && (await this.#files.steps(this.#files.remember(may), "optional")) && may()) ({ incomplete } = await this.#look(new Set()));
      // A keeper that came back waits for this.
      if (!incomplete && may()) {
        try {
          this.#state.ensureIndexes();
        } catch (e) {
          if (!isDiskFull(e)) throw e;
        }
        try {
          this.#files.saveDeferred(this.options.files[0]!);
        } catch (e) {
          if (!isDiskFull(e)) throw e;
          incomplete = true;
        }
      }
    });
    if (incomplete || !may() || !(await this.#sync()) || !may()) return;
    // Only a deliberate cutoff may leave writers behind. Their last writes may not survive a cold wake.
    // The boot ID lets the keeper distinguish that from a short sleep on the same machine.
    const background = this.#runs.size > 0;
    writeFileSync(`${rested}.new`, background ? this.#state.meta.kernel : "", { flush: true });
    try {
      this.#state.rest(background);
      renameSync(`${rested}.new`, rested);
    } catch (error) {
      this.#state.wake(this.#state.meta.holder);
      throw error;
    }
  }

  // ---- A link

  join(link: Link): void {
    if (this.#closed) return link.close();
    const reader = new Reader(placeward);
    let ended = false;
    link.listen({
      bytes: (chunk) => {
        // Hold just this channel while its bytes are in turn, including any packed messages still in this chunk.
        this.#turn = this.#turn.then(async () => {
          if (this.#closed || ended) return;
          try {
            for (const m of reader.read(chunk)) {
              await this.#take(link, m, () => ended);
              if (m.message.t === "lot") await new Promise(setImmediate);
              if (this.#closed || ended) return;
            }
          } catch (e) {
            // What can't be read or done ends the link: the keeper starts again on the next one with what is here.
            if (e instanceof OtherProtocol) this.#fire(link, { t: "refused", why: "protocol", protocol: PROTOCOL });
            if (isBadFd(e)) this.#failClose(e);
            disconnect(link, "handling a message", e);
          }
        });
        return this.#turn;
      },
      closed: () => {
        ended = true;
        if (this.#asked?.link !== link) return;
        const { wake, sleep } = this.#asked;
        this.#cutoff = !!sleep && !!this.options.rested;
        this.#asked = undefined;
        this.#resolveLotDone();
        wake();
        this.#maybeIdle();
        this.#turn = this.#turn.then(() => this.#dropLate());
        this.#idle();
      },
    });
  }

  #say(link: Link, message: Keeperward, data?: Uint8Array): void | Promise<void> {
    // Queued gates and homes, and even a replayed end on a new link, may outlive the comparison.
    if ("tools" in message && message.tools && !(message.t === "gated" && message.incomplete)) {
      const { own, got } = this.#state.meta;
      const sent = message.t === "ready" ? got : this.#asked?.own;
      if (sent === own && !this.#large && this.#files.comparing) message = { ...message, comparing: true };
    }
    return link.send(encode(message, data));
  }
  #fire(link: Link, message: Keeperward): void {
    try {
      const done = this.#say(link, message);
      if (done instanceof Promise) done.catch((e) => disconnect(link, "sending a reply", e));
    } catch (e) {
      disconnect(link, "sending a reply", e);
    }
  }
  /** To the keeper, if it is there. */
  #tell(message: Keeperward): void {
    if (this.#asked) this.#fire(this.#asked.link, message);
  }

  async #take(link: Link, { message: m, data }: Framed<Placeward>, ended: () => boolean): Promise<void> {
    if (m.t === "hello") return this.#hello(link, m, ended);
    // Nothing counts before hello, nor on a link that another has taken the place of.
    const asked = this.#asked;
    if (asked?.link !== link) return;
    if (m.t !== "got" && m.t !== "saved") this.#callOffSleep(asked);
    switch (m.t) {
      case "lot":
        return this.#lot(link, m, data);
      case "got":
        return m.last ? this.#got(m.no) : undefined;
      case "gate": {
        if (this.#poisoned) {
          await this.#say(link, { t: "refused", why: "room" });
          return;
        }
        if (!m.sleep && m.tools === "next" && this.#files.tools && this.#pauseNextGate()) {
          asked.nextGates.push(m);
          this.#noteToolStarved();
          this.#ticker ??= setInterval(() => void this.#tick(), TICK_MS);
          return;
        }
        if (m.sleep && !this.#running()) {
          this.#refreshDetached();
          const parked = asked.nextGates.splice(0);
          // Only this one can be told that it is incomplete.
          if (m.check) return this.#compareForSleep((this.#sleepGate = { link, asked, m, also: parked }));
          this.#sleepFlushing = true;
          try {
            await this.#handleGate(link, asked, m, parked);
          } finally {
            this.#sleepFlushing = false;
          }
          return;
        }
        if (m.tools !== "later" && asked.nextGates.length && !this.#pauseNextGate()) {
          while (asked.nextGates.length && this.#asked === asked && !this.#closed && !ended() && !this.#pauseNextGate()) {
            const next = asked.nextGates.shift()!;
            await this.#handleGate(link, asked, next);
          }
          if (this.#asked !== asked || this.#closed || ended()) return;
        }
        await this.#handleGate(link, asked, m);
        return;
      }
      case "begin":
        if (this.#poisoned) {
          await this.#say(link, { t: "refused", why: "room", op: m.op });
          return;
        }
        asked.sleep = false;
        if (m.disk === this.#state.meta.disk && !this.#state.op(m.op) && m.edits.to <= this.#state.meta.us && this.#needGapBatch()) {
          await this.#runGapBatch(asked, ended);
          if (this.#asked !== asked || this.#closed || ended()) return;
        }
        return this.#begin(asked, m);
    }
    const op = this.#state.op(m.op);
    if (!op) return this.#tell({ t: "unknown", op: m.op });
    if (m.t === "saved") return this.#saved(op);
    if (op.saved) return this.#tell({ t: "refused", why: "saved", op: m.op });
    const run = this.#runs.get(m.op);
    const at = run && !op.ended ? run : this.#afterEnd(m.op);
    if (m.t === "follow") {
      this.#follow(asked, m.op, m.from);
    } else if (at instanceof Run) {
      // While its input is full nothing is said. Once there is room, `taken` is, and what is missing comes again.
      if (m.t === "input" && !at.write(m.at, data, m.last)) return;
      if (m.t === "signal") at.signal(m.seq, m.name);
      if (m.t === "resize") at.resize(m.seq, m.cols, m.rows);
    } else if (m.t === "input") {
      if (!at.closed && m.at <= at.input) Object.assign(at, { input: Math.max(at.input, m.at + data.length), closed: m.last });
    } else if (m.seq === at.seq + 1) {
      at.seq = m.seq;
      // What it left hears its signals still.
      if (m.t === "signal") run?.leaf.signal(m.name);
    }
    this.#taken(m.op);
  }

  async #hello(link: Link, m: Extract<Placeward, { t: "hello" }>, ended: () => boolean): Promise<void> {
    if (m.holder < this.#state.meta.holder) {
      this.#fire(link, { t: "refused", why: "holder" });
      return disconnect(link, "older holder");
    }
    if (this.#poisoned) {
      await this.#say(link, { t: "refused", why: "room" });
      return disconnect(link, "disk full");
    }
    // Prepare the reply before marking the disk in use. If the restored mount fails here,
    // a new machine can still take the last completed save.
    this.#building = undefined;
    await this.#in.drop();
    if (ended()) return;
    if (this.#closed) return link.close();
    this.#flushEnds();
    this.#files.also(m.also ?? []);
    const tools = m.tools ? this.options.files[0] : undefined;
    const ignored = !!tools && !!m.ignored;
    if (tools !== this.#files.tools || ignored !== this.#files.ignored) {
      await this.#files.alone(async () => {
        const downgrade = this.#files.ignored && !ignored;
        this.#files.tools = tools;
        this.#files.ignored = ignored;
        if (!tools || downgrade) await this.#look(new Set(), !!tools);
      });
    }
    if (ended() || this.#closed) return link.close();
    const mine = m.disk === this.#state.meta.disk;
    const open = this.#state.open().map(({ op }) => op);
    const left = this.#state.left();
    const refusedLots = mine ? this.#state.refused(m.us) : [];
    if (mine) {
      this.#got(m.own);
      if (this.#large) this.#large.sent = false;
      if (this.#files.owedReady) this.#files.lot();
    }
    const { meta } = this.#state;
    if (this.options.rested) rmSync(this.options.rested, { force: true });
    this.#state.wake(m.holder);
    this.#cutoff = false;
    const old = this.#asked;
    const { promise, resolve } = Promise.withResolvers<void>();
    const pendingTools = !!(m.tools && (this.#large || this.#files.pending));
    const asked: Asked = { link, own: meta.own, ops: new Map(), after: [], nextGates: [], toldTools: pendingTools, wake: resolve };
    this.#asked = asked;
    if (old && old.link !== link) disconnect(old.link, "replaced by another connection");
    this.#resolveLotDone();
    old?.wake();
    const also = ALSO.filter((path) => this.#tree.roots.includes(path));
    this.#fire(link, {
      t: "ready",
      protocol: PROTOCOL,
      disk: meta.disk,
      boot: `boot-${meta.boot}`,
      us: meta.us,
      own: meta.own,
      open,
      left,
      ...(pendingTools && { tools: true }),
      ...(also.length ? { also } : {}),
      ...(this.#in.unpacks && { late: true }),
    });
    // One that means another disk gets nothing but that answer.
    if (!mine) return;
    // The answers it may not have had: to each lot with paths refused, and to the newest.
    let after = m.us;
    for (const { no, refused } of refusedLots) {
      this.#answer({ no, after }, refused);
      after = no;
    }
    if (after < meta.us) this.#answer({ no: meta.us, after }, []);
    asked.own = Math.min(m.own, meta.own);
    void this.#pump(asked, promise);
  }

  #taken(name: string): void {
    const run = this.#runs.get(name);
    const { input, closed, seq } = run && !this.#state.op(name)?.ended ? run : this.#afterEnd(name);
    this.#tell({ t: "taken", op: name, input, closed, seq });
  }
  #afterEnd(name: string): { input: number; closed: boolean; seq: number } {
    const run = this.#runs.get(name);
    let late = this.#late.get(name);
    if (!late) this.#late.set(name, (late = { input: run?.input ?? 0, closed: run?.closed ?? false, seq: run?.seq ?? 0 }));
    return late;
  }

  // ---- Commands

  #begin(asked: Asked, m: Begin): void {
    const refuse = (why: Refused["why"]) => this.#tell({ t: "refused", why, op: m.op });
    const { meta } = this.#state;
    if (m.disk !== meta.disk) return refuse("disk");
    const hash = new Bun.CryptoHasher("sha256").update(JSON.stringify(m)).digest("hex");
    const op = this.#state.op(m.op);
    if (op && op.asked !== hash) return refuse("other");
    if (op?.saved) return refuse("saved");
    if (!op) {
      if (m.edits.to > meta.us) return refuse("files");
      if (this.#state.open().length >= LIMITS.open) return refuse("full");
      this.#state.begun(m.op, hash);
      if (this.#state.refused(m.edits.after, m.edits.to).length) this.#notRun(m.op, "files changed there since");
      else this.#run(m);
    }
    this.#taken(m.op);
    this.#follow(asked, m.op, [0, 0]);
  }

  /** Its end goes out after what stands here, which may be the reason. */
  #notRun(op: string, why: string): void {
    this.#state.ended({ t: "end", op, result: { how: "not run", why }, output: [0, 0], lot: this.#state.meta.own });
  }

  #run({ t: _, disk: __, edits: ___, ...command }: Begin): void {
    const { options } = this;
    const env = { ...command.env };
    for (const name of command.secrets) {
      const value = options.secret?.(name);
      if (value === undefined) return this.#notRun(command.op, `${name} isn't known here`);
      env[name] = value;
    }
    let run: Run;
    this.#live.add(command.op);
    try {
      run = new Run(
        { ...command, env },
        {
          cgroup: options.cgroup,
          launch: options.launch ?? launchHere,
          owner: options.owner,
          files: [this.#output(command.op, 1), this.#output(command.op, 2)],
          memory: options.memory,
          containers: options.containers,
          outputBytes: options.outputBytes ?? OUTPUT_BYTES,
          more: () => this.#asked?.wake(),
          room: () => this.#taken(command.op),
          full: (passed) => this.#state.passed(command.op, passed),
        },
      );
    } catch (e) {
      this.#live.delete(command.op);
      return this.#notRun(command.op, (e as Error).message);
    }
    this.#runs.set(command.op, run);
    if (this.#notices.fuse.size && this.#files.pending) this.#noteToolStarved();
    const over = this.#ended(command.op, run)
      .catch((e) => console.error("command end failed", e))
      .finally(() => this.#ends.delete(over));
    this.#ends.add(over);
    this.#ticker ??= setInterval(() => void this.#tick(), TICK_MS);
  }

  readonly #output = (op: string, fd: 1 | 2): string => join(this.#out, `${op}.${fd}`);

  /** How much of its output goes out: all, up to a limit for both streams together. */
  #passed(op: Op): Two {
    const run = this.#runs.get(op.op);
    if (run) return run.passed;
    const [out, err] = ([1, 2] as const).map((fd) => statSync(this.#output(op.op, fd), { throwIfNoEntry: false })?.size ?? 0) as Two;
    return op.passed ? [Math.min(op.passed[0], out), Math.min(op.passed[1], err)] : [out, err];
  }

  async #limited<T>(look: (took: Limited) => Promise<T>): Promise<T> {
    const took = (this.#files.limited = { git: { left: GIT_LOOK_MS, took: 0 }, source: 0, search: 0 });
    try {
      return await look(took);
    } finally {
      this.#files.limited = undefined;
    }
  }

  /** Ends waiting for the same look can share it. Close the group before looking at even the first path:
   * anything ending after that must have a new look. Record each result while the files are still ours. */
  #afterLook(running: string | undefined, finish: (started: number, held: boolean, took: Limited) => boolean): Promise<boolean> {
    // Time queued behind another end counts towards the same wait limit.
    const until = performance.now() + FOLDER_LIMIT_MS;
    const group = this.#queued;
    const answer = Promise.withResolvers<boolean>();
    group.push({ running, finish, answer });
    if (group.length === 1) void this.#files.alone(async () => {
      this.#queued = [];
      const started = Math.round(performance.now());
      const { took, incomplete, held } = await this.#limited(async (took) => ({ took, ...(await this.#look(new Set(group.flatMap(({ running }) => running ? [running] : [])), true, false, until)) }));
      for (const one of group) {
        try {
          one.answer.resolve(one.finish(started, incomplete || held, took));
        } catch (error) {
          one.answer.reject(error);
        }
      }
    }).catch((error) => {
      for (const one of group) one.answer.reject(error);
    });
    return answer.promise;
  }

  async #ended(name: string, run: Run): Promise<void> {
    const ended = await run.ended;
    // What still runs before the look may change more after it.
    const left = await run.left();
    this.#live.delete(name);
    if (left) this.#detached.add(name);
    this.#refreshDetached();
    let recorded = false;
    const queued = Math.round(performance.now());
    // A later scan can bring these changes back, as for files too big to send. Don't keep the agent
    // waiting for space that only it can free. The helper can still write in the disk's root reserve.
    for (;;) {
      try {
        recorded = await this.#afterLook(left ? name : undefined, (started, held, { git, source, search }) => {
          this.#sayFiles(name);
          const saved = this.#recordEnd(name, this.#end(name, ended, left ? "running" : held ? "size" : undefined), left);
          if (this.#files.tools) this.#times.set(name, { exited: ended.exited, queued, started, ready: Math.round(performance.now()), git: Math.round(git.took), source: Math.round(source), search: Math.round(search) });
          return saved;
        });
        break;
      } catch (error) {
        if (!isDiskFull(error)) {
          if (isBadFd(error)) {
            this.#failClose(error);
            return;
          }
          if (this.#closed) return;
          await Bun.sleep(1_000);
          continue;
        }
        this.#notices.lost = true;
        const text = Buffer.from("\nfleetd: The disk is full. Some changes may still be here. Free space and check your files before trying again.\n");
        const fd = run.command.merge || run.command.tty ? 1 : 2;
        const output: Two = [...run.passed];
        if (output[0] + output[1] + text.length <= LIMITS.outputBytes) {
          try {
            appendFileSync(this.#output(name, fd), text);
            output[fd - 1]! += text.length;
            run.passed[fd - 1]! += text.length;
          } catch {
            // The output may be full while SQLite still has space for the end.
          }
        }
        recorded = this.#recordEnd(name, { t: "end", op: name, result: ended.result, ...(ended.limit ? { limit: ended.limit } : {}), output, left: left ? "running" : "size", lot: this.#state.meta.own }, left);
        break;
      }
    }
    if (recorded && !left) this.#over(name, run);
    this.#asked?.wake();
    this.#maybeDrainNext();
  }

  #recordEnd(name: string, end: End, left: boolean): boolean {
    for (let tried = 0; tried < 2; tried++) {
      try {
        this.#state.ended(end);
        return true;
      } catch {
        if (!tried) this.#freeSavedOutput();
      }
    }
    this.#pendingEnds.set(name, { end, left });
    this.#ticker ??= setInterval(() => void this.#tick(), TICK_MS);
    return false;
  }

  #freeSavedOutput(): void {
    for (const folder of [self(this.#whole), this.#out]) {
      try {
        for (const one of readdirSync(`${folder}/.`)) {
          if (this.#state.op(one.replace(/\.[12]$/, ""))?.saved) rmSync(join(folder, one), { force: true });
        }
      } catch {}
    }
  }

  #flushEnds(): void {
    for (const [name, pending] of this.#pendingEnds) {
      try {
        this.#state.ended({ ...pending.end, lot: this.#state.meta.own });
      } catch {
        continue;
      }
      this.#pendingEnds.delete(name);
      const run = this.#runs.get(name);
      if (run && !pending.left) this.#over(name, run);
      this.#asked?.wake();
    }
    this.#maybeIdle();
  }

  #end(name: string, { result, limit }: { result: Result; limit?: End["limit"] }, left?: End["left"]): End {
    const run = this.#runs.get(name);
    const output: Two = [...this.#passed(this.#state.op(name)!)];
    // Never hard-link an oversized output into read-only /output when the disk is full: saved must free it.
    const keep = !run?.diskFull && statfsSync(this.#out).bavail > 0;
    const over = keep
      ? ([1, 2] as const).flatMap((fd) => {
          const size = statSync(this.#output(name, fd), { throwIfNoEntry: false })?.size ?? 0;
          return size > output[fd - 1]! ? [{ fd, path: this.#keepOutput(name, fd), size }] : [];
        })
      : [];
    const stays = this.#files.stays();
    return { t: "end", op: name, result, ...(limit ? { limit } : {}), output, ...(over.length ? { over } : {}), ...(left ? { left } : {}), lot: this.#state.meta.own, ...(stays.length ? { stays } : {}), ...(this.#files.pending && { tools: true }) };
  }

  /** What changed and isn't passed on is said at the end of the output, as the agent would think it is: what nobody but
   * another user may read, and what is too much of a folder that is kept in part. */
  #sayFiles(name: string, interrupted = false): void {
    const unread = this.#files.unread();
    const stayed = this.#files.stayed(interrupted);
    const run = this.#runs.get(name);
    const lines = [
      ...(run?.diskFull ? ["fleetd: The disk is full; output was cut. Free space before trying again."] : []),
      ...(unread.length ? [`fleetd: can't be read, so not brought back: ${named(unread).join(", ")}`] : []),
      ...stayed.map(({ folder, paths }) => `fleetd: ${folder} ${this.options.stays}: ${named(paths).join(", ")}`),
    ];
    if (!lines.length) return;
    const sizes = ([1, 2] as const).map((fd) => statSync(this.#output(name, fd), { throwIfNoEntry: false })?.size);
    const i = sizes[1] === undefined ? 0 : 1;
    const file = this.#output(name, i ? 2 : 1);
    const size = sizes[i] ?? 0;
    const line = run?.command.tty ? "\r\n" : "\n";
    const text = Buffer.from(`${size && readAt(file, size - 1, 1)[0] !== 10 ? line : ""}${lines.map((one) => one + line).join("")}`);
    const passed = this.#passed(this.#state.op(name)!);
    // Beyond what is passed on it is in the whole output.
    const fits = passed[0] + passed[1] + text.length <= LIMITS.outputBytes;
    try {
      if (!fits) this.#state.passed(name, passed);
      appendFileSync(file, text);
      if (fits && run) run.passed[i] += text.length;
      this.#files.said();
    } catch {
      // Leave recording the end to proceed even if the notice cannot be appended.
    }
  }

  /** Puts the whole of an output where commands can read it, and takes the oldest of those away. */
  #keepOutput(name: string, fd: 1 | 2): string {
    const dir = self(this.#whole);
    const file = `${name}.${fd}`;
    chmodSync(this.#output(name, fd), 0o444);
    rmSync(join(dir, file), { force: true });
    linkSync(this.#output(name, fd), join(dir, file));
    const all = readdirSync(`${dir}/.`).map((one) => ({ one, at: lstatSync(join(dir, one)).mtimeMs }));
    for (const { one } of all.sort((a, b) => b.at - a.at).slice(OUTPUTS_KEPT)) if (one !== file) rmSync(join(dir, one), { force: true });
    return `${this.options.output.path}/${file}`;
  }

  #over(name: string, run: Run): void {
    run.over();
    this.#runs.delete(name);
    this.#live.delete(name);
    this.#detached.delete(name);
    this.#maybeIdle();
  }

  #maybeIdle(): void {
    if (this.#runs.size || this.#pendingEnds.size || this.#asked?.nextGates.length || !this.#ticker) return;
    clearInterval(this.#ticker);
    this.#ticker = undefined;
    this.#streamed = 0;
    if (!this.#cutoff) this.#idle();
  }

  #running(): boolean {
    return this.#live.size > 0;
  }

  // The process can exit during a background scan. Its final look still has
  // to group the changes before any of them can be released as a tool batch.
  #unended(): boolean {
    return this.#running() || [...this.#runs.keys()].some((op) => !this.#state.op(op)?.ended);
  }

  #hasDetached(): boolean {
    return !this.#sleepFlushing && !this.#asked?.sleep && this.#detached.size > 0;
  }

  #refreshDetached(): void {
    for (const op of this.#detached) {
      if (!this.#runs.get(op)?.running()) this.#detached.delete(op);
    }
  }

  #pauseNextGate(): boolean {
    if (!this.#notices.fuse.size || this.#sleepFlushing || this.#asked?.sleep) return false;
    if (!this.#running() && this.#unended()) return true;
    this.#refreshDetached();
    return (this.#running() || this.#hasDetached()) && this.#files.toolsPaused;
  }

  #noteToolStarved(): void {
    if (this.#notices.fuse.size && this.#files.pending) this.#toolStarvedAt ??= Date.now();
  }

  #resetToolStarved(): void {
    this.#toolStarvedAt = undefined;
    this.#toolLot = undefined;
  }

  #needGapBatch(): boolean {
    if (!this.#notices.fuse.size || this.#unended() || !this.#files.pending || this.#toolStarvedAt === undefined) return false;
    this.#refreshDetached();
    if (this.#files.toolsPaused) return false;
    return Date.now() - this.#toolStarvedAt >= TOOL_STARVE_MS;
  }

  #queueAfter(asked: Asked, lot: number, message: Keeperward): void {
    const at = asked.after.findIndex((entry) => entry.lot > lot);
    if (at < 0) asked.after.push({ lot, message });
    else asked.after.splice(at, 0, { lot, message });
  }

  /** A batch of what is still to compare, then the gate itself once nothing is. In between the link is read: one long
   * comparison kept a command waiting until it was over. */
  async #compareForSleep(gate: SleepGate): Promise<void> {
    const { link, asked, m, also } = gate;
    const on = () => this.#sleepGate === gate && this.#asked === asked && !this.#closed;
    const files = this.#files;
    this.#sleepFlushing = true;
    try {
      const more = await files.alone(async () => on() && files.unwalked && (await files.compare({ next: true, owner: this.options.owner })) && files.unwalked).catch((error) => {
        if (!isDiskFull(error)) throw error;
        this.#notices.lost = true;
        return false;
      });
      if (!on()) return;
      if (more) {
        asked.sleep = false;
        // Not once the link is gone: `#rest` counts on no turn after its own.
        setImmediate(() => {
          if (on()) this.#turn = this.#turn.then(() => this.#compareForSleep(gate));
        });
        return;
      }
      this.#sleepGate = undefined;
      await this.#handleGate(link, asked, m, also);
    } catch (e) {
      if (isBadFd(e)) this.#failClose(e);
      disconnect(link, "handling a gate", e);
    } finally {
      this.#sleepFlushing = false;
    }
  }

  /** What was compared stays so: the next gate goes on from there. */
  #callOffSleep(asked: Asked): void {
    const gate = this.#sleepGate;
    this.#sleepGate = undefined;
    if (gate?.asked !== asked) return;
    asked.sleep = false;
    this.#gated(asked, [...gate.also, gate.m], true);
  }

  #gated(asked: Asked, gates: readonly Gate[], incomplete: boolean): void {
    const { own } = this.#state.meta;
    const tools = !!this.#large || this.#files.pending;
    asked.toldTools = tools;
    for (const { n } of gates) this.#queueAfter(asked, own, { t: "gated", n, own, incomplete, ...(tools && { tools: true }) });
    asked.wake();
  }

  async #handleGate(link: Link, asked: Asked, m: Gate, also: readonly Gate[] = []): Promise<number | undefined> {
    let incomplete = false;
    let reparked = false;
    let isToolBatch = false;
    try {
      await this.#files.alone(async () => {
        if (this.#asked !== asked || this.#closed) return;
        if (!m.sleep && m.tools === "next" && this.#files.tools) {
          if (this.#pauseNextGate()) {
            asked.nextGates.unshift(m);
            this.#noteToolStarved();
            this.#ticker ??= setInterval(() => void this.#tick(), TICK_MS);
            reparked = true;
            return;
          }
          isToolBatch = true;
          incomplete = !(await this.#files.compare({ next: true, owner: this.options.owner }));
          if (incomplete) return;
          incomplete = !(await this.#files.fitWork(this.options.owner));
          if (incomplete) return;
          if (this.#pauseNextGate()) {
            asked.nextGates.unshift(m);
            this.#noteToolStarved();
            this.#ticker ??= setInterval(() => void this.#tick(), TICK_MS);
            reparked = true;
            return;
          }
          this.#large ??= this.#files.nextTools();
          if ((this.#large || this.#files.pending) && !this.#notices.lost) return;
        }
        ({ incomplete } = await this.#look(new Set(), !m.sleep && !!m.tools));
      });
    } catch (error) {
      if (!isDiskFull(error)) throw error;
      this.#notices.lost = true;
      incomplete = true;
    }
    if (reparked || this.#asked !== asked || this.#closed) return undefined;
    if (incomplete) {
      asked.sleep = false;
      if (!m.check) {
        disconnect(link, "incomplete file scan");
        return undefined;
      }
    } else {
      asked.sleep = m.sleep && this.#state.open().every(({ ended }) => ended);
    }
    const { own } = this.#state.meta;
    if (isToolBatch) this.#toolLot = own;
    this.#gated(asked, [...also, m], incomplete);
    return own;
  }

  #maybeDrainNext(): void {
    const asked = this.#asked;
    if (!asked || !asked.nextGates.length || this.#drainingNext || this.#gapBatch || this.#closed || this.#poisoned) return;
    if (this.#pauseNextGate()) return;
    this.#drainingNext = true;
    void this.#runNextGates(asked).finally(() => {
      this.#drainingNext = false;
      this.#maybeIdle();
    });
  }

  async #runNextGates(asked: Asked): Promise<void> {
    while (this.#asked === asked && !this.#closed && !this.#poisoned && asked.nextGates.length && !this.#gapBatch && !this.#pauseNextGate()) {
      const m = asked.nextGates.shift()!;
      const run = this.#handleGate(asked.link, asked, m);
      this.#activeNext = run;
      try {
        await run;
      } catch (e) {
        if (isBadFd(e)) this.#failClose(e);
        disconnect(asked.link, "handling a gate", e);
        return;
      } finally {
        if (this.#activeNext === run) this.#activeNext = undefined;
      }
    }
  }

  async #runGapBatch(asked: Asked, ended: () => boolean): Promise<void> {
    this.#gapBatch = true;
    try {
      let targetLot: number | undefined;
      if (this.#activeNext) {
        targetLot = await this.#activeNext;
      } else if (asked.nextGates.length) {
        const gate = asked.nextGates.shift()!;
        targetLot = await this.#handleGate(asked.link, asked, gate);
      } else {
        let incomplete = false;
        try {
          await this.#files.alone(async () => {
            if (this.#asked !== asked || this.#closed || ended() || this.#running() || this.#files.toolsPaused) return;
            if (this.#files.tools) {
              incomplete = !(await this.#files.compare({ next: true, owner: this.options.owner }));
              if (incomplete) return;
              incomplete = !(await this.#files.fitWork(this.options.owner));
              if (incomplete) return;
              if (this.#running() || this.#files.toolsPaused) return;
              this.#files.nextTools();
              if (this.#files.pending && !this.#notices.lost) return;
            }
            ({ incomplete } = await this.#look(new Set(), !!this.#files.tools));
          });
        } catch (error) {
          if (!isDiskFull(error)) throw error;
          this.#notices.lost = true;
          incomplete = true;
        }
        if (!incomplete && this.#asked === asked && !this.#closed && !ended()) {
          targetLot = this.#state.meta.own;
          this.#toolLot = targetLot;
          asked.wake();
        }
      }
      if (targetLot !== undefined && this.#asked === asked && !this.#closed && !ended()) {
        await this.#waitForLot(asked, targetLot);
      }
      this.#resetToolStarved();
    } finally {
      this.#gapBatch = false;
    }
  }

  #waitForLot(asked: Asked, no: number): Promise<void> {
    if (this.#asked !== asked || this.#closed || asked.own >= no) return Promise.resolve();
    asked.wake();
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#lotDone = { no, resolve };
    return promise;
  }

  #resolveLotDone(): void {
    const done = this.#lotDone;
    if (!done) return;
    this.#lotDone = undefined;
    done.resolve();
  }

  #onLotFinished(no: number, paused: boolean): void {
    if (this.#lotDone && no >= this.#lotDone.no) this.#resolveLotDone();
    if (!this.#files.pending || (!paused && this.#toolLot !== undefined && no >= this.#toolLot)) {
      this.#resetToolStarved();
    }
  }

  #onLotDeferred(asked: Asked, after: number, no: number): void {
    let notified = false;
    for (const entry of asked.after) {
      if (entry.lot <= after) continue;
      if (entry.message.t === "gated") {
        entry.message = { ...entry.message, tools: true };
        notified = true;
      } else if (entry.message.t === "home") {
        entry.message = { t: "home", ops: [], lot: entry.message.lot, tools: true };
        notified = true;
      }
    }
    if (notified) {
      asked.toldTools = true;
    } else if (this.#files.tools && !asked.toldTools) {
      this.#queueAfter(asked, no, { t: "home", ops: [], lot: no, tools: true });
      asked.toldTools = true;
    }
  }

  #saved(op: Op): void {
    if (!op.end) return;
    for (const fd of [1, 2] as const) rmSync(this.#output(op.op, fd), { force: true });
    this.#state.saved(op.op);
    this.#times.delete(op.op);
    this.#late.delete(op.op);
    this.#asked?.ops.delete(op.op);
    this.#flushEnds();
  }

  // ---- Files

  /** Everything that changed up to now is in our lots after this, but for what is too large, and those that left something
   * hear when it is gone. `running`: what is still at work here. */
  async #look(running: ReadonlySet<string>, later = true, wake = false, until = performance.now() + FOLDER_LIMIT_MS): Promise<{ incomplete: boolean; held: boolean }> {
    // A writer that stops during the look needs another one. At boot there are no writers,
    // and the look itself can reopen a command and finish its last batch.
    const stopped = wake ? undefined : this.#state.left().filter((op) => !running.has(op) && !this.#runs.get(op)?.running());
    const { owner, files } = this.options;
    // Interrupt before waiting for remade folders to settle on FUSE. A new piece zero
    // replaces the unfinished lot, and the final scan checks Git before releasing rows.
    // Even a growing file gets an uninterrupted turn a minute after its first restart.
    const asked = this.#asked;
    if (this.#large && !this.#large.sent) {
      const file = this.#large;
      this.#large = undefined;
      const now = performance.now(), since = this.#interrupted.get(file.path) ?? now;
      if (later && this.#files.writers && now - since < 60_000 && this.#files.rehold(file)) {
        this.#interrupted.set(file.path, since);
        if (asked?.lot && asked.lot.no >= file.lot) {
          asked.lot.pieces.return();
          asked.lot = undefined;
        }
      } else this.#interrupted.delete(file.path);
    }
    if (this.#notices.fuse.size && this.#runs.size && !this.#sleepFlushing) {
      // A short command can finish beside another writer, including a background
      // process. Keep saving quiet files until the queued folders can be drained.
      this.#notices.read();
      while (this.#notices.waiting && !this.#notices.lost && performance.now() < until && [...this.#runs.values()].some((run) => run.running())) {
        if (!(await this.#files.look(false, undefined, this.options)) || !(await this.#files.fitWork(owner))) break;
        this.#asked?.wake();
        const left = until - performance.now();
        if (left <= 0 || !this.#notices.waiting) break;
        await Bun.sleep(Math.min(TICK_MS, left));
        this.#notices.read();
      }
    }
    if (later && !wake) {
      // One look checks every file. Only a folder compared after it can hold what it missed, such as a hard link to source.
      if (!(await this.#files.look(true, undefined, { owner }))) return { incomplete: true, held: false };
      const before = this.#files.uncompared;
      if (!(await this.#files.compare({ owner, looked: true }))) return { incomplete: true, held: false };
      const again = this.#files.uncompared !== before || (this.#notices.lost && !this.#notices.blind);
      if (again && !(await this.#files.look(true, undefined, { owner }))) return { incomplete: true, held: false };
    } else {
      if (!(await this.#files.compare(later ? { owner } : "all"))) return { incomplete: true, held: false };
      if (!(await this.#files.look(true, wake ? { work: files[0]!, owner } : undefined))) return { incomplete: true, held: false };
    }
    if (!this.#files.work) this.#files.fit(this.options.part);
    else if (!(await this.#files.fitWork(owner))) return { incomplete: true, held: false };
    if (!(await this.#files.prioritize(this.options.owner, later))) return { incomplete: true, held: false };
    if (this.#interrupted.size && !this.#files.pending) this.#interrupted.clear();
    const held = this.#files.weigh(this.options.returnBytes ?? RETURN_BYTES) || this.#files.pending;
    const waiting = stopped ?? this.#state.left();
    if (held || !waiting.length) return { incomplete: false, held };
    const { own } = this.#state.meta;
    for (const op of waiting) this.#state.home(op, own);
    if (this.#asked) {
      this.#queueAfter(this.#asked, own, { t: "home", ops: waiting, lot: own });
      this.#asked.toldTools = false;
      this.#asked.wake();
    }
    return { incomplete: false, held };
  }
  #settle(): Promise<{ incomplete: boolean; held: boolean }> {
    return this.#files.alone(() => this.#limited(() => this.#look(new Set())));
  }

  /** While something runs: what has been left alone goes out, and what a command left is looked after. */
  async #tick(): Promise<void> {
    if (this.#ticking || this.#closed || this.#cutoff || this.#poisoned) return;
    this.#ticking = true;
    try {
      this.#flushEnds();
      this.#refreshDetached();
      const gone = [...this.#runs].filter(([op, run]) => this.#state.op(op)?.ended && !run.running());
      if (gone.length) {
        await this.#settle();
        // These files may have appeared after the command already sent its end.
        if (this.#files.pending && this.#asked) {
          const { own } = this.#state.meta;
          this.#queueAfter(this.#asked, own, { t: "home", ops: [], lot: own, tools: true });
          this.#asked.toldTools = true;
        }
        for (const [op, run] of gone) this.#over(op, run);
      } else if (this.#runs.size) {
        let detached = false, notify = false;
        await this.#files.alone(() => this.#limited(async () => {
          // A command that starts during this scan cannot record its end
          // until we release files.alone. Check both ends of the scan.
          const startedDetached = this.#notices.fuse.size && this.#hasDetached() && !this.#unended();
          const ownBefore = this.#state.meta.own;
          if (startedDetached && this.#notices.recheck && !this.#files.toolsPaused && !(await this.#files.compare({ owner: this.options.owner }))) return;
          if (await this.#files.look(false, undefined, this.options)) {
            if (!(await this.#files.fitWork(this.options.owner))) return;
            if (this.#files.unchecked && this.#files.writers) {
              notify = await this.#files.prioritize(this.options.owner, true, true) && this.#files.pending;
            } else if (startedDetached && this.#hasDetached() && !this.#unended()) {
              if (this.#notices.waiting || this.#files.toolsPaused) {
                this.#detachedPaused = true;
              } else if (this.#files.pending) {
                const unpaused = this.#detachedPaused;
                this.#detachedPaused = false;
                if (!this.#files.tools || unpaused || this.#state.meta.own !== ownBefore) {
                  await this.#files.prioritize(this.options.owner, true);
                }
                detached = true;
              } else {
                this.#detachedPaused = false;
                if (!this.#notices.paths.size && this.#files.owedReady) this.#files.lot();
              }
            }
          }
        }));
        const asked = this.#asked;
        if (
          this.#files.tools &&
          asked &&
          !asked.nextGates.length &&
          !asked.toldTools &&
          (notify || (this.#notices.paused ? this.#files.toolsPaused : detached && !this.#unended() && this.#files.pending && !this.#files.toolsPaused))
        ) {
          const { own } = this.#state.meta;
          this.#queueAfter(asked, own, { t: "home", ops: [], lot: own, tools: true });
          asked.toldTools = true;
        }
      } else {
        this.#detachedPaused = false;
      }
      this.#maybeDrainNext();
      this.#maybeIdle();
      this.#asked?.wake();
    } catch (e) {
      if (isBadFd(e)) this.#failClose(e);
      // The next one looks again.
    } finally {
      this.#ticking = false;
    }
  }

  async #lot(link: Link, m: Lot, data: Uint8Array): Promise<void> {
    if (this.#poisoned) return;
    // One after it builds on it.
    if (this.#building && m.no !== this.#building.lot.no) await this.#built();
    const what = take(m, this.#state.meta.us);
    if (what === "again") return m.last ? this.#answer(m, this.#state.refused(m.no - 1, m.no)[0]?.refused ?? []) : undefined;
    if (what === "gap") return;
    const initial = m.piece === 0 ? !!m.initial : !!m.initial || this.#in.initial;
    if (m.piece === 0) {
      this.#building = undefined;
      this.#first = m.initial || m.late ? { ...times(), entries: 0 } : undefined;
    }
    if (this.#first) this.#first.entries += m.entries.length;
    await this.#trying(link, initial, async () => {
      const last = await this.#in.add(m, data);
      if (this.#in.late) void this.#in.idle().then(() => this.#asked?.link === link && this.#tell({ t: "piece", no: m.no, piece: m.piece }));
      if (!last) return;
      const through = this.#in.late && this.#in.through();
      if (!through) return this.#apply(m);
      const building = (this.#building = { link, lot: m });
      void through.then(() => {
        this.#turn = this.#turn.then(async () => {
          if (this.#closed || this.#building !== building) return;
          try {
            await this.#built();
          } catch (e) {
            if (isBadFd(e)) this.#failClose(e);
            disconnect(link, "building a late lot", e);
          }
        });
      });
    });
  }

  /** With nobody there, a late lot isn't worth keeping the machine busy for: it comes again. */
  async #dropLate(): Promise<void> {
    if (this.#asked || this.#closed || !this.#in.late) return;
    this.#building = undefined;
    try {
      await this.#in.drop();
    } catch (e) {
      if (isBadFd(e)) this.#failClose(e);
      console.error("Could not drop a lot", e);
    }
  }

  /** Puts the late lot into its place. */
  async #built(): Promise<void> {
    const { link, lot } = this.#building!;
    this.#building = undefined;
    await this.#trying(link, false, () => this.#apply(lot));
  }

  async #apply(m: Lot): Promise<void> {
    await this.#in.built();
    this.#applying = true;
    const refused = await this.#files.alone(() => this.#in.apply(m, (refused) => this.#state.took(m.no, refused)));
    void this.#tree.empty().catch((e) => {
      if (isBadFd(e)) this.#failClose(e);
    });
    this.#answer(m, refused, this.#spent());
    this.#applying = false;
    // What it refused goes back as it is here.
    this.#asked?.wake();
  }

  /** Does `work` on a lot, and tells the keeper when it can't be done. */
  async #trying(link: Link, initial: boolean, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (!isDiskFull(error)) {
        // Never send an exception's text: it can include a private path.
        const detail = error instanceof MissingFile ? "missing-file" : error instanceof BadMessage ? "invalid-lot" : errorDetail(error, "apply-failed");
        await this.#say(link, { t: "refused", why: "files", detail });
        if (isBadFd(error)) this.#failClose(error);
        throw error;
      }
      try {
        await this.#in.drop();
      } catch {}
      void this.#tree.empty().catch(() => {});
      if (initial) this.#poisoned = true;
      await this.#say(link, { t: "refused", why: "room" });
    } finally {
      this.#applying = false;
    }
  }

  #answer(lot: Pick<Lot, "no" | "after">, refused: readonly string[], spent?: Spent): void {
    for (const piece of answer(lot, refused, spent)) this.#tell(piece);
  }

  #spent(): Spent | undefined {
    const from = this.#first;
    this.#first = undefined;
    if (!from) return;
    const to = times();
    const ms = (key: "at" | "program" | "disk" | "stolen") => Math.max(0, Math.round(to[key] - from[key]));
    return { entries: from.entries, ms: ms("at"), program: ms("program"), disk: ms("disk"), stolen: ms("stolen"), processors: availableParallelism(), places: Place.#all.size };
  }

  /** The keeper has our lots up to `no`. */
  #got(no: number): void {
    this.#state.got(no);
    if (this.#large && no >= this.#large.lot) {
      this.#interrupted.delete(this.#large.path);
      this.#large = undefined;
    }
  }

  // ---- What goes out

  #follow(asked: Asked, name: string, from: Two): void {
    asked.ops.set(name, { sent: [...from], ended: false });
    asked.wake();
  }

  /** Sends what there is, a piece of each in turn, until the link is over. */
  async #pump(asked: Asked, woken: Promise<void>): Promise<void> {
    try {
      while (this.#asked === asked) {
        let sent = false;
        for (const name of [...asked.ops.keys()]) if (await this.#sendOutput(asked, name)) sent = true;
        if (this.#asked === asked && (await this.#sendFiles(asked))) sent = true;
        if (this.#asked === asked) this.#sendLast(asked);
        if (sent) {
          // Links in memory never wait, and what comes in must have its turn.
          await new Promise(setImmediate);
          continue;
        }
        await woken;
        const next = Promise.withResolvers<void>();
        woken = next.promise;
        asked.wake = next.resolve;
      }
    } catch (e) {
      if (isBadFd(e)) this.#failClose(e);
      disconnect(asked.link, "sending files or output", e);
    } finally {
      // It may have a file open.
      asked.lot?.pieces.return();
      this.#resolveLotDone();
    }
  }

  async #sendOutput(asked: Asked, name: string): Promise<boolean> {
    const op = this.#state.op(name);
    const have = asked.ops.get(name);
    if (!op || !have) return false;
    const passed = op.end?.output ?? this.#passed(op);
    let any = false;
    for (const fd of [1, 2] as const) {
      const i = (fd - 1) as 0 | 1;
      const at = have.sent[i];
      if (at >= passed[i]) continue;
      const bytes = readAt(this.#output(name, fd), at, Math.min(passed[i] - at, OUTPUT_PIECE));
      have.sent[i] += bytes.length;
      any = true;
      await this.#say(asked.link, { t: "output", op: name, fd, at }, bytes);
      if (asked.ops.get(name) !== have) return true;
    }
    return any;
  }

  async #sendFiles(asked: Asked): Promise<boolean> {
    const { meta } = this.#state;
    if (!asked.lot) {
      // Cleanup can yield after the commit. The answer must precede any new lot reporting its refusals.
      if (this.#applying || meta.own <= asked.own) return false;
      const running = this.#running();
      const wanted = !running || asked.after.length > 0 || [...asked.ops].some(([op, { ended }]) => !ended && this.#state.op(op)?.end);
      if (!wanted && this.#streamed >= (this.options.returnBytes ?? RETURN_BYTES)) return false;
      const no = this.#files.seal();
      const after = asked.own;
      const fuse = this.#notices.fuse.size > 0;
      const lotState: NonNullable<Asked["lot"]> = {
        no,
        after,
        paused: false,
        pieces: fuse
          ? outgoing(this.#files, this.#tree, { no, after, seen: meta.us }, {
              slice: true,
              pause: (path) => (this.#running() || this.#hasDetached()) && this.#files.resting(path),
              onPause: (rows) => {
                lotState.paused = true;
                this.#files.defer(rows, after);
                this.#noteToolStarved();
                this.#onLotDeferred(asked, after, no);
              },
            })
          : outgoing(this.#files, this.#tree, { no, after, seen: meta.us }),
      };
      asked.lot = lotState;
    }
    this.#tree.forget();
    const { value, done } = asked.lot.pieces.next();
    if (done) {
      const { no, paused } = asked.lot;
      asked.own = no;
      asked.lot = undefined;
      this.#onLotFinished(no, paused);
      return true;
    }
    if (!value) return true;
    // Once the last piece goes on the wire the keeper may already have committed this lot.
    if (value.message.last && this.#large && asked.lot.no >= this.#large.lot) this.#large.sent = true;

    if (this.#runs.size) this.#streamed += value.data.length;
    await this.#say(asked.link, value.message, value.data);
    return true;
  }

  /** What may only be said once the rest went out. */
  #sendLast(asked: Asked): void {
    for (const [name, have] of asked.ops) {
      const op = this.#state.op(name);
      if (have.ended || !op?.end || op.end.lot > asked.own || have.sent[0] < op.end.output[0] || have.sent[1] < op.end.output[1]) continue;
      have.ended = true;
      if (op.end.tools) asked.toldTools = true;
      const time = this.#times.get(name);
      if (!time) this.#fire(asked.link, op.end);
      else {
        const { exited, queued, started, ready, ...looks } = time;
        const timing = { closing: queued - exited, waiting: started - queued, looking: ready - started, sending: Math.round(performance.now()) - ready, ...looks };
        this.#fire(asked.link, { ...op.end, timing });
      }
    }
    while (asked.after[0] && asked.after[0].lot <= asked.own) this.#fire(asked.link, asked.after.shift()!.message);
  }
}

function readAt(file: string, at: number, size: number): Uint8Array {
  const bytes = Buffer.allocUnsafe(size);
  const fd = traced("open", "output", () => openSync(file, "r"));
  let err: unknown;
  try {
    return bytes.subarray(0, traced("read", "output", () => readSync(fd, bytes, 0, size, at), shortFd(fd)));
  } catch (e) {
    err = e;
    throw e;
  } finally {
    closeAfter(fd, "output", err);
  }
}

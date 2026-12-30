// One copy of a repository per workspace machine, and a thin layer over it for each agent: what the agent writes is in
// its layer, all else is read from the copy every agent on it shares, disk and memory alike.
//
// A copy is a repository at one commit, laid out once and never written again: `files/work` is the working folder
// with its own `.git`. If history won't fit, git gets old file contents on demand in the asking agent's layer.
// A copy at another commit is itself a layer over the first, with what was fetched since and the files that differ,
// so no layer lies on more than two.
//
// What holds, and where:
//  - A copy counts only once it is whole: it is made in `new/` and moved to `copies/` with a last rename. Whatever is
//    in `new/` when this starts is thrown away.
//  - Copies of one repository are made one after the other, so agents that ask at once share one fetch.
//  - Nothing changes under an agent: new commits make a new copy beside, and a copy goes only when no agent and no
//    other copy is on it. The newest of each repository stays, idle, until its space is needed.
//  - A copy is no proof that an agent may read it. Each asks with the repositories its bot has now, and a fetch uses
//    its own sign-in.
//  - All of this is a cache. Lost with its machine, it is made again from the repository's host and the agent's
//    record. A copy the disk hadn't taken in before a restart of the machine's Linux is thrown away, and so is every
//    layer.
//
// On the disk: `copies/<n>/copy.json` and `files/`, `layers/<agent>.json`, `new/`.
import { chownSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statfsSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { cloneUrl, githubRepoOfKey, HOSTS, repoOfKey } from "../../shared/git_host.ts";
import { Git, type Guard, lastLine, plain, refusedByHost, type SignIn, unknownToHost } from "./git.ts";
import { mounts, overlay, unmount } from "./overlay.ts";

export type Ask = {
  agent: string;
  /** Where the layered folder is shown: the repository is in `<dir>/work`. Made if it isn't there. */
  dir: string;
  /** A folder on the agent's own disk, which gets all it writes. Its `up` and `work` are ours. */
  layer: string;
  /** "github.com/owner/name". */
  repo: string;
  /** The repositories the agent's bot has now. */
  may: readonly string[];
  /** A full commit id. */
  commit: string;
  /** The branch the agent's work goes into, and where the host has it now: `origin/<branch>` in the folder. */
  into: { branch: string; commit: string };
  /** The branch the agent is on, made at the commit. None: a detached HEAD. */
  branch?: string;
  signIn?: SignIn;
};

/** "access": the bot hasn't the repository, or the host refused the sign-in. "commit": the host hasn't the commit.
 * "host": it didn't answer; later may do. "room": the disk is full of what others use; later or another machine may
 * do. "big": it can't fit on this disk at all. */
export type Why = "access" | "commit" | "host" | "room" | "big";
/** `base` is the commit the folder is at; `text` one sentence for a person. */
export type Folder = { ok: true; base: string } | { ok: false; why: Why; text: string };

type Copy = {
  n: number;
  repo: string;
  commit: string;
  /** Commits it is known to have, its own and those its agents' work goes into. */
  has: string[];
  /** The whole copy this one is a layer over. */
  on?: number;
  /** All commits and trees, but only the file contents needed for checkout. */
  partial?: true;
  bytes: number;
  /** When an agent last came or went, in ms. */
  used: number;
  /** The start of the machine's Linux it was made under, until the disk has taken it in. */
  boot?: string;
};
/** `ready` once the folder was whole: one that wasn't when the machine program ended is made anew. */
type Layer = { agent: string; dir: string; layer: string; copy: number; ready?: true };

class No extends Error {
  constructor(readonly why: Why, text: string) {
    super(text);
  }
}

/** The disk was short of room, for `bytes` more if that is known. Never leaves this file. */
class Full extends Error {
  constructor(readonly bytes = 0) {
    super("the disk is full");
  }
}
/** The host's plain answer, which more room wouldn't change. */
const told = (error: unknown) => error instanceof No && error.why !== "host";

/** A layer over a whole copy that has grown past half of it, and this, is no longer thin: the next copy is a whole one. */
const THICK = 64 * 1024 * 1024;
/** Files whose reading again is worth less than a second's wait, once a copy. */
const MANY = 5_000;
const FILE_BLOCK = 4096;
/** The room is looked at every so often while a copy is made. */
const ROOM_EVERY_MS = 200;
const LEAVE_MS = 2_000;

export type Options = {
  /** The machine's folder for all of this. */
  dir: string;
  /** Whom the files belong to, the same for every agent. */
  owner: { uid: number; gid: number };
  /** How git is started outside the boxes. */
  guard?: Guard;
  /** Bytes of the disk never filled by a copy. A tenth of it unless given. */
  keep?: number;
  /** Space also promised to agents, changing as they write. */
  pending?: () => number;
  /** A different agent may occupy space even with no repository layer. */
  otherAgents?: () => boolean;
  /** Tests: where a repository is fetched from, and git's config for that. */
  host?: { url: (repo: string) => string; config?: [string, string][]; bytes?: number };
};

export class Repos {
  readonly #copies = new Map<number, Copy>();
  readonly #layers = new Map<string, Layer>();
  /** Whole copies another is being made on. */
  readonly #under: number[] = [];
  readonly #turns = new Map<string, Promise<unknown>>();
  readonly #git: Git;
  readonly #boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  #next = 1;
  /** How many copies have gone. */
  #gone = 0;

  private constructor(private readonly o: Options) {
    this.#git = new Git(o.guard ?? plain(o.owner), o.host?.config);
  }

  /** Takes up what is there: the folders in use, the copies that are whole. */
  static async open(o: Options): Promise<Repos> {
    const repos = new Repos(o);
    await repos.#open();
    return repos;
  }

  async #open(): Promise<void> {
    // Git gets through to `new`, as the files' owner; the rest is for this program alone.
    mkdirSync(this.o.dir, { recursive: true, mode: 0o711 });
    for (const name of ["copies", "layers", "new"]) mkdirSync(this.#at(name), { recursive: true, mode: name === "new" ? 0o711 : 0o700 });
    const mounted = new Set(mounts());
    // Git goes on without the program that started it.
    await stopIn(`${realpathSync(this.#at("new"))}/`);
    for (const name of readdirSync(this.#at("new"))) {
      unmount(this.#at("new", name, "at"), { inUse: true });
      await rm(this.#at("new", name), { recursive: true, force: true });
    }
    for (const name of readdirSync(this.#at("copies")).sort((a, b) => Number(a) - Number(b))) {
      const copy = read<Copy>(this.#at("copies", name, "copy.json"));
      if (copy) this.#copies.set(copy.n, copy);
      else await rm(this.#at("copies", name), { recursive: true, force: true });
      this.#next = Math.max(this.#next, Number(name) + 1);
    }
    for (const file of readdirSync(this.#at("layers"))) {
      // One not yet renamed says nothing.
      const layer = file.endsWith(".json") ? read<Layer>(this.#at("layers", file)) : undefined;
      if (layer?.ready && mounted.has(layer.dir) && this.#copies.has(layer.copy)) this.#layers.set(layer.agent, layer);
      else if (layer) await this.#remove(layer);
      else rmSync(this.#at("layers", file), { force: true });
    }
    for (const copy of [...this.#copies.values()]) if (copy.boot && copy.boot !== this.#boot) await this.#drop(copy);
    for (const copy of [...this.#copies.values()]) if (copy.on !== undefined && !this.#copies.has(copy.on)) await this.#drop(copy);
    await this.#tidy();
  }

  /** A folder for this agent, of this repository, at this commit. Asked again, it is the one the agent has. */
  async folder(ask: Ask): Promise<Folder> {
    check(ask);
    const { agent, repo, dir, layer } = ask;
    if (!ask.may.includes(repo)) return { ok: false, why: "access", text: `This agent's bot doesn't have the repository ${repo}.` };
    return this.#turn(`agent ${agent}`, async () => {
      const has = this.#layers.get(agent);
      if (has) {
        const copy = this.#copies.get(has.copy)!;
        if (copy.repo !== repo || has.dir !== dir) throw new Error(`${agent} already has a folder, of ${copy.repo} at ${has.dir}`);
        return { ok: true, base: copy.commit };
      }
      // An agent is on its copy from the moment there is one, with nothing awaited between: so none goes under it.
      const take = (copy: Copy) => {
        this.#layers.set(agent, { agent, dir, layer, copy: copy.n });
        copy.used = Date.now();
        return copy;
      };
      const find = () => {
        const copy = [...this.#copies.values()].findLast((c) => c.repo === repo && c.commit === ask.commit && c.has.includes(ask.into.commit));
        return copy && take(copy);
      };
      try {
        const copy = find() ?? (await this.#turn(`repo ${repo}`, async () => find() ?? this.#copy(ask, take)));
        await this.#roomy(() => this.#lay(this.#layers.get(agent)!, copy, ask));
        beside(this.#tidy());
        return { ok: true, base: copy.commit };
      } catch (error) {
        const layer = this.#layers.get(agent);
        if (layer) await this.#remove(layer);
        if (error instanceof No) return { ok: false, why: error.why, text: error.message };
        throw error;
      }
    });
  }

  /** The agent's folder goes, with all it wrote. Its boxes are gone before: a folder still in use is left, and said. */
  async end(agent: string): Promise<void> {
    await this.#turn(`agent ${agent}`, async () => {
      const layer = this.#layers.get(agent);
      if (!layer) return;
      const copy = this.#copies.get(layer.copy)!;
      await this.#remove(layer);
      copy.used = Date.now();
      if (this.#copies.has(copy.n)) this.#note(copy);
      await this.#tidy();
    });
  }

  /** What is on the disk, for whoever shares it out. A copy on another holds only what differs. */
  used(): { free: number; total: number; copies: { repo: string; commit: string; bytes: number; whole: boolean; agents: string[] }[] } {
    const { free, total } = this.#disk();
    const copies = [...this.#copies.values()].map((c) => ({ repo: c.repo, commit: c.commit, bytes: c.bytes, whole: c.on === undefined, agents: this.#on(c) }));
    return { free, total, copies };
  }

  /** Count whole copies too when all their layers can go. A fetch pins its base before it starts. */
  reclaimable(): number {
    const busy = new Set([...this.#under, ...[...this.#layers.values()].map((l) => l.copy)]);
    for (const n of busy) {
      const base = this.#copies.get(n)?.on;
      if (base !== undefined) busy.add(base);
    }
    let bytes = 0;
    for (const c of this.#copies.values()) if (!busy.has(c.n)) bytes += c.bytes;
    return bytes;
  }

  /** Ends idle copies, the one longest unused first, until `bytes` more fit on the disk. Whether they do. */
  async free(bytes: number): Promise<boolean> {
    while (this.#disk().free < bytes + this.#keep()) {
      const idle = this.#idle();
      if (!idle) return false;
      await this.#drop(idle);
    }
    return true;
  }

  // ---- Copies

  /** The one rule for a full disk: if a step fails and room was short, every copy no agent is on goes, and it is done once
   * more from its start. Only then is there no room. */
  async #roomy<T>(step: () => Promise<T>): Promise<T> {
    for (let again = false; ; again = true) {
      const before = this.#gone;
      try {
        return await step();
      } catch (error) {
        // A copy that went meanwhile may have been what the step lacked room for.
        if (told(error) || !(error instanceof Full || this.#short(error) || this.#gone !== before)) throw error;
        const never = error instanceof Full && error.bytes + this.#reserve() > this.#disk().total;
        for (let idle = this.#idle(); idle && !never; idle = this.#idle()) await this.#drop(idle);
        if (!never && !again && this.#gone !== before) continue;
        if (never || (!this.o.otherAgents?.() && this.#copies.size === 0 && this.#layers.size === 0 && readdirSync(this.#at("new")).length === 0)) throw new No("big", "Even without old file contents, this repository and its checked-out files need a larger disk on fleetd's server.");
        throw new No("room", "There's no room for this repository on the disk of fleetd's server right now: other agents' repositories fill it.");
      }
    }
  }

  /** Whether the disk is short of room now. Measured: git doesn't always say why it couldn't write. */
  #short(error: unknown): boolean {
    return this.#disk().free <= this.#keep() || (error as { code?: unknown }).code === "ENOSPC";
  }

  /** GitHub's size is an estimate, and says nothing about the space for checked-out files. If it is absent or
   * too low, the pack limit and the count before checkout still apply. Keep updates of a partial copy partial. */
  async #copy(ask: Ask, take: (copy: Copy) => Copy): Promise<Copy> {
    const make = (partial: boolean) => this.#roomy(() => this.#make(this.#base(ask.repo), ask, take, partial));
    const last = [...this.#copies.values()].findLast((c) => c.repo === ask.repo);
    if (last?.partial) return make(true);
    if (!this.#base(ask.repo)) {
      const bytes = this.o.host ? this.o.host.bytes : await githubBytes(ask);
      if (bytes && bytes > this.#disk().free - this.#keep()) return make(true);
    }
    try {
      return await make(false);
    } catch (error) {
      if (!(error instanceof No && (error.why === "big" || error.why === "room"))) throw error;
      return make(true);
    }
  }

  async #make(base: Copy | undefined, ask: Ask, take: (copy: Copy) => Copy, partial: boolean): Promise<Copy> {
    const { repo, commit } = ask;
    const n = this.#next++;
    const at = (...path: string[]) => this.#at("new", String(n), ...path);
    if (base) this.#under.push(base.n);
    const full = new AbortController();
    const over = Promise.withResolvers<void>();
    let done = false;
    const watch = (async () => {
      while (!done) {
        if (!(await this.free(0))) return full.abort();
        await Promise.race([Bun.sleep(ROOM_EVERY_MS), over.promise]);
      }
    })();
    try {
      for (const name of ["files", "work", "at"]) mkdirSync(at(name), { recursive: true });
      const copy: Copy = { n, repo, commit, has: [commit, ask.into.commit], ...(base ? { on: base.n } : {}), bytes: 0, used: Date.now(), boot: this.#boot };
      if (partial) copy.partial = true;
      if (base) {
        overlay(at("at"), [this.#files(base.n)], at("files"), at("work"));
        await this.#fill(ask, at("at", "work"), base, partial, full.signal);
        if (!(await gone(at("at")))) throw new Error("a new copy is still in use");
      } else {
        mkdirSync(at("files", "work"));
        chownSync(at("files", "work"), this.o.owner.uid, this.o.owner.gid);
        await this.#fill(ask, at("files", "work"), undefined, partial, full.signal);
      }
      await rm(at("work"), { recursive: true, force: true });
      rmdirSync(at("at"));
      copy.bytes = await size(at("files"));
      if (full.signal.aborted || !(await this.free(0))) throw new Full();
      write(at("copy.json"), copy);
      renameSync(at(), this.#at("copies", String(n)));
      this.#copies.set(n, copy);
      take(copy);
      beside(this.#keepSafe(copy));
      return copy;
    } catch (error) {
      const short = !told(error) && !(error instanceof Full) && (full.signal.aborted || this.#short(error));
      unmount(at("at"), { inUse: true });
      await rm(at(), { recursive: true, force: true });
      throw short ? new Full() : error;
    } finally {
      done = true;
      over.resolve();
      if (base) this.#under.splice(this.#under.indexOf(base.n), 1);
      await watch;
    }
  }

  /** The repository at `work` brought to the commit, from nothing or from the copy below. */
  async #fill(ask: Ask, work: string, base: Copy | undefined, partial: boolean, signal: AbortSignal): Promise<void> {
    const { repo, commit } = ask;
    const git = this.#git;
    const url = this.o.host?.url(repo) ?? `${cloneUrl(repoOfKey(repo)!)}.git`;
    const signed = { ...(ask.signIn ? { signIn: ask.signIn } : {}), signal };
    const fetch = async (wanted: string, refs: string[], input?: string) => {
      const maxFile = Math.floor(this.#disk().free - this.#keep());
      if (maxFile <= 0) throw new Full();
      const filter = partial ? ["--filter=blob:none"] : [];
      // Like git's lazy fetch, ask for blobs without advertising commits whose contents we lack.
      const negotiation = input === undefined ? [] : ["-c", "fetch.negotiationAlgorithm=noop"];
      const { code, err } = await git.say(work, [...negotiation, "fetch", "--quiet", "--force", "--no-write-fetch-head", ...filter, ...refs], { ...signed, input, maxFile });
      signal.throwIfAborted();
      if (code === 0) return;
      // SIGXFSZ. index-pack can also leave just a temporary file at the limit and say "invalid index-pack output".
      const packs = join(work, ".git/objects/pack");
      if (err.includes("died of signal 25") || readdirSync(packs).some((file) => file.startsWith("tmp_") && statSync(join(packs, file)).size === maxFile)) throw new Full();
      if (refusedByHost(err)) throw new No("access", `The host of ${repo} refused this agent's sign-in, or has no such repository.`);
      if (unknownToHost(err)) throw new No("commit", `The host of ${repo} doesn't have the commit ${wanted.slice(0, 12)}.`);
      console.warn(`repos: fetching ${repo} failed: ${lastLine(err)}`);
      throw new No("host", `The host of ${repo} didn't give the repository. Trying again later may work.`);
    };
    const missing = async () => {
      const ids = [...new Set([commit, ask.into.commit])];
      if (partial) {
        // cat-file -e can itself fetch an absent commit, outside the signed, size-limited fetch above.
        const local = await git.must(work, ["rev-parse", ...ids.map((id) => `--disambiguate=${id}`)], { signal });
        return ids.filter((id) => !local.includes(id));
      }
      const there = await Promise.all(ids.map((id) => git.say(work, ["cat-file", "-e", `${id}^{commit}`], { signal })));
      return ids.filter((_, i) => there[i]!.code !== 0);
    };
    if (!base) {
      await git.must(work, ["init", "--quiet", "--initial-branch=main", "."]);
      await git.must(work, ["config", "remote.origin.url", url]);
      await git.must(work, ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
    }
    if (partial && !base?.partial) {
      // Many lazy fetches otherwise trigger a background repack of the entire shared history into this agent's layer.
      await git.must(work, ["config", "gc.auto", "0"]);
    }
    if (!base || (await missing()).length > 0) {
      await fetch(commit, ["--prune", "origin", "+refs/heads/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*"]);
      // A commit no branch or tag leads to any more can still be had by its name.
      for (const id of await missing()) await fetch(id, ["origin", id]);
      await git.must(work, ["pack-refs", "--all"], { signal });
    }
    if (partial) {
      // Asking for sizes first would make git fetch one blob at a time. Ask for the missing contents of this
      // tree alone in one signed fetch. Once published, git's promisor remote uses the command box's own helper.
      const objects = await git.must(work, ["rev-list", "--objects", "--no-object-names", "--no-walk", "--missing=print", commit], { signal });
      const blobs = objects.split("\n").filter((id) => id.startsWith("?")).map((id) => id.slice(1));
      if (blobs.length) await fetch(commit, ["--no-tags", "--stdin", "origin"], blobs.join("\n") + "\n");
    }
    // What will be written: all files, or those that differ from the copy below, and git's index.
    let sizes: string;
    if (base) {
      const differ = await git.must(work, ["diff-tree", "-r", "--no-renames", "--diff-filter=d", base.commit, commit], { signal });
      sizes = await git.must(work, ["cat-file", "--batch-check=%(objectsize)"], { signal, input: differ.replace(/^\S+ \S+ \S+ (\S+) .*$/gm, "$1") });
    } else sizes = await git.must(work, ["ls-tree", "-r", "--format=%(objectsize)", commit], { signal });
    const files = sizes.split("\n");
    const bytes = files.reduce((sum, size) => sum + Math.ceil((Number(size) || 0) / FILE_BLOCK) * FILE_BLOCK + FILE_BLOCK / 4, base ? statSync(join(work, ".git", "index")).size : 0);
    if (!(await this.free(bytes))) throw new Full(bytes);
    // Which of origin's branches is its default: a clone knows.
    const head = base ? undefined : git.say(work, ["remote", "set-head", "origin", "--auto"], signed);
    try {
      await git.must(work, ["checkout", "--quiet", "--force", "--detach", commit], { signal });
    } finally {
      await head;
    }
    if (files.length < MANY) return;
    // Git reads again every file written in the same second as its index, since it could have changed unseen: here
    // thousands, at each agent's first `git status`. Dated into the next second, when none is written, it needn't.
    await Bun.sleep(1_010 - (Date.now() % 1_000));
    const now = new Date();
    utimesSync(join(work, ".git", "index"), now, now);
  }

  /** The newest whole copy of the repository, to make the next one on; none if what comes on top would be thick. */
  #base(repo: string): Copy | undefined {
    const all = [...this.#copies.values()].filter((c) => c.repo === repo);
    const base = all.findLast((c) => c.on === undefined);
    const last = all.findLast((c) => c.on === base?.n);
    return base && last && last.bytes > Math.max(THICK, base.bytes / 2) ? undefined : base;
  }

  /** After a restart of the machine's Linux only what the disk had taken in is whole. That can take long, and nobody waits. */
  async #keepSafe(copy: Copy): Promise<void> {
    const { on, n } = copy;
    if ((await Bun.spawn(["sync", "--file-system", this.#files(n)], { stdout: "ignore", stderr: "ignore" }).exited) !== 0) return;
    if (!this.#copies.has(n) || (on !== undefined && !this.#copies.has(on))) return;
    delete copy.boot;
    this.#note(copy);
  }

  /** A copy stays while an agent or another copy is on it, and the newest of its repository until space is needed. */
  async #tidy(): Promise<void> {
    for (;;) {
      const newest = new Map([...this.#copies.values()].map((c) => [c.repo, c.n]));
      const old = [...this.#copies.values()].find((c) => !this.#inUse(c) && newest.get(c.repo) !== c.n);
      if (!old) return;
      await this.#drop(old);
    }
  }

  #on(copy: Copy): string[] {
    return [...this.#layers.values()].flatMap((l) => (l.copy === copy.n ? [l.agent] : []));
  }

  #inUse(copy: Copy): boolean {
    return this.#on(copy).length > 0 || this.#under.includes(copy.n) || [...this.#copies.values()].some((c) => c.on === copy.n);
  }

  /** The copy longest unused of those that can go. */
  #idle(): Copy | undefined {
    return [...this.#copies.values()].filter((c) => !this.#inUse(c)).sort((a, b) => a.used - b.used)[0];
  }

  async #drop(copy: Copy): Promise<void> {
    this.#copies.delete(copy.n);
    const away = this.#at("new", `gone-${copy.n}`);
    renameSync(this.#at("copies", String(copy.n)), away);
    await rm(away, { recursive: true, force: true });
    this.#gone++;
  }

  // ---- Layers

  async #lay(l: Layer, copy: Copy, { into, branch }: Ask): Promise<void> {
    const up = join(l.layer, "up");
    const work = join(l.layer, "work");
    await gone(l.dir); // What a try before this one left.
    write(this.#at("layers", `${l.agent}.json`), l);
    for (const path of [up, work]) {
      rmSync(path, { recursive: true, force: true });
      mkdirSync(path, { recursive: true, mode: 0o755 });
    }
    mkdirSync(l.dir, { recursive: true });
    // The kernel tells what is mounted by its real path, and a restart finds it by that.
    if (realpathSync(l.dir) !== l.dir) throw new Error(`${l.dir} isn't a real path`);
    overlay(l.dir, [this.#files(copy.n), ...(copy.on === undefined ? [] : [this.#files(copy.on)])], up, work);
    const git = join(l.dir, "work", ".git");
    // The copy has origin's branches as they were when it was fetched.
    this.#point(git, `refs/remotes/origin/${into.branch}`, into.commit);
    if (branch !== undefined) {
      // As `git checkout -b` leaves it, in no time: the files are the commit's already.
      this.#say(git, `refs/heads/${branch}`, copy.commit);
      this.#say(git, "HEAD", `ref: refs/heads/${branch}`);
    }
    l.ready = true;
    write(this.#at("layers", `${l.agent}.json`), l);
  }

  /** Has git's list of refs say `commit` for `ref`, whose name is the host's choice and so never becomes a path here. The
   * list is in the order of the names' bytes, and read as such: a name may be in any encoding. */
  #point(git: string, ref: string, commit: string): void {
    const file = join(git, "packed-refs");
    const lines = existsSync(file) ? readFileSync(file, "latin1").split("\n").slice(0, -1) : [];
    const [name, line] = [ref, `${commit} ${ref}`].map((s) => Buffer.from(s).toString("latin1")) as [string, string];
    const found = lines.findIndex((l) => /^[0-9a-f]/.test(l) && l.slice(l.indexOf(" ") + 1) >= name);
    const at = found < 0 ? lines.length : found;
    if (lines[at] === line) return;
    lines.splice(at, lines[at]?.endsWith(` ${name}`) ? 1 : 0, line);
    writeFileSync(file, `${lines.join("\n")}\n`, "latin1");
    chownSync(file, this.o.owner.uid, this.o.owner.gid);
  }

  /** Writes one of git's refs. */
  #say(git: string, ref: string, text: string): void {
    const { uid, gid } = this.o.owner;
    ref.split("/").slice(0, -1).reduce((above, name) => {
      const path = join(above, name);
      if (!existsSync(path)) {
        mkdirSync(path);
        chownSync(path, uid, gid);
      }
      return path;
    }, git);
    writeFileSync(join(git, ref), `${text}\n`);
    chownSync(join(git, ref), uid, gid);
  }

  async #remove(l: Layer): Promise<void> {
    if (!(await gone(l.dir))) throw new Error(`the folder of ${l.agent} is still in use`);
    for (const name of ["up", "work"]) await rm(join(l.layer, name), { recursive: true, force: true });
    try {
      rmdirSync(l.dir);
    } catch {}
    rmSync(this.#at("layers", `${l.agent}.json`), { force: true });
    this.#layers.delete(l.agent);
  }

  // ---- The rest

  /** One after the other for the same `key`, whatever became of the one before. */
  #turn<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const mine = (this.#turns.get(key) ?? Promise.resolve()).then(fn, fn);
    this.#turns.set(key, mine);
    const over = () => {
      if (this.#turns.get(key) === mine) this.#turns.delete(key);
    };
    mine.then(over, over);
    return mine;
  }

  #disk(): { free: number; total: number } {
    const s = statfsSync(this.o.dir);
    const total = s.blocks * s.bsize;
    // A disk can run out of files before it runs out of bytes: it is as full as the fuller of the two.
    return { free: Math.min(s.bavail * s.bsize, s.files > 0 ? (s.ffree / s.files) * total : total), total };
  }

  #keep(): number {
    return this.#reserve() + (this.o.pending?.() ?? 0);
  }

  #reserve(): number {
    return this.o.keep ?? this.#disk().total / 10;
  }

  #note(copy: Copy): void {
    write(this.#at("copies", String(copy.n), "copy.json"), copy);
  }

  #at(...path: string[]): string {
    return join(this.o.dir, ...path);
  }

  #files(n: number): string {
    return this.#at("copies", String(n), "files");
  }
}

/** Only for the first fetch, with this agent's sign-in. Never follow a redirect with it. */
async function githubBytes({ repo, signIn }: Ask): Promise<number | undefined> {
  const name = githubRepoOfKey(repo);
  if (!name) return;
  const token = signIn?.env.GH_TOKEN;
  try {
    const response = await fetch(`https://api.${HOSTS.github.key}/repos/${name}`, {
      headers: { "User-Agent": "fleetd", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (response.ok) return (await response.json() as { size: number }).size * 1024;
  } catch {} // Only a hint. Git itself says whether the repository is accessible.
}

function check(ask: Ask): void {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(ask.agent)) throw new Error("an agent's name that can't be a file's");
  if (repoOfKey(ask.repo) === undefined) throw new Error("not a repository's name");
  for (const id of [ask.commit, ask.into.commit]) if (!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(id)) throw new Error("not a full commit id");
  // The host's branch has any name git takes (git-check-ref-format); one of ours is a path too, and narrower.
  const no = /[\x00-\x20\x7f~^:?*[\\]|\.\.|\/\/|@\{|(^|\/)\.|\.lock(\/|$)|^\/|[/.]$|^$/;
  if (no.test(ask.into.branch) || (ask.branch !== undefined && (no.test(ask.branch) || !/^[A-Za-z0-9_][A-Za-z0-9_+=#@.\/-]{0,200}$/.test(ask.branch) || /\.\//.test(ask.branch)))) throw new Error("not a branch's name");
}

const read = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
};

/** The old one or the new one, whole. After a restart of Linux it may be neither: then what it is about is thrown away. */
function write(file: string, value: unknown): void {
  writeFileSync(`${file}.new`, JSON.stringify(value));
  renameSync(`${file}.new`, file);
}

/** What nobody waits for. If it fails a copy stays longer than it need, or goes sooner. */
const beside = (work: Promise<void>) => void work.catch((error) => console.warn(`repos: ${error}`));

/** Unmounts, waiting a moment for the last process that has a file there open. */
async function gone(at: string): Promise<boolean> {
  for (const until = Date.now() + LEAVE_MS; !unmount(at); await Bun.sleep(10)) if (Date.now() > until) return false;
  return true;
}

/** Ends what runs in a folder below `dir`, waiting a moment for it to be gone. */
async function stopIn(dir: string): Promise<void> {
  const inside = (pid: string) => {
    try {
      return /^\d+$/.test(pid) && readlinkSync(`/proc/${pid}/cwd`).startsWith(dir);
    } catch {
      return false; // It has ended.
    }
  };
  for (const until = Date.now() + LEAVE_MS; Date.now() < until; await Bun.sleep(10)) {
    const there = readdirSync("/proc").filter(inside);
    if (there.length === 0) return;
    for (const pid of there) {
      try {
        process.kill(Number(pid), "SIGKILL");
      } catch {}
    }
  }
}

const size = async (dir: string): Promise<number> => Number.parseInt(await new Response(Bun.spawn(["du", "-sk", dir], { stdout: "pipe", stderr: "ignore" }).stdout).text(), 10) * 1024;

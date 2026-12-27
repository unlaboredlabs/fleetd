// The agent's side of the agents' Mac (push.rs): an agent's `fleetd mac`
// comes to its node as the lead call `mac`, which this turns into sealed steps: `mac_where` names the Mac and its key,
// each step goes with `mac_send`, and only this node opens the answers. A push snapshots the worktree as git sees it
// (its own index, never the agent's) and sends only what the Mac lacks as a thin pack; a pull brings a file or a
// folder (as a tar.gz) back into the worktree. Its git and tar run off the event loop: a big worktree's snapshot never
// stalls the node's link.
//
// While the session holds a simulator, its `agent-device` is the forwarder (./shim.ts), which runs each command there.
//
// It runs where the worktree is: on the agent's node (./index.ts), or in a hosted box, where fleetd's computers keep
// it, as the box's own `fleetd mac` (cli/mac_tool.ts), its hub calls up the box's node.sock.
//
// On a Mac that runs agents, `mac_where` names that Mac itself (`here`): each step names the worktree, where its jobs
// run, and a push sends nothing. Every answer says which Mac it is (`mac`), for the line `fleetd mac` prints.
//
// TODO(bun): the action log of the session's runs, and following a background run to its end.
import { existsSync, statSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, open, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import type { ScreenControl } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { selfArgv } from "../util.ts";
import { discard, storageAt } from "../storage.ts";
import { type Done, type Envelope, openAnswer, PIECE, PULL_MAX, PUSH_MAX, sealStep, type Step } from "./protocol.ts";
import { installForwarder, removeForwarder } from "./shim.ts";

/** How long a step may take: a first push indexes a whole tree on the Mac. Past the hub's own wait. */
export const SEND_WAIT = 180_000;
/** Steps that do the same twice are sent again for this long while the hub or the Mac can't be reached. */
const RESEND_FOR = 300_000;

const refuse = (message: string, fix?: string) => new ToolError("invalid", message, fix);
const failed = (message: string, fix?: string) => new ToolError("failed", message, fix);

export type MacCall =
  | { op?: "mac"; step: "push" }
  | { step: "run"; args: string[]; env?: { name: string; value: string }[]; background?: boolean }
  | { step: "logs"; job: number; offset: number }
  | { step: "ps" }
  | { step: "kill"; job: number }
  | { step: "pull"; path: string; to?: string }
  | { step: "sim_start"; device?: string; wait?: boolean; again?: boolean }
  | { step: "sim_control"; control: ScreenControl; value?: string; to?: string }
  | { step: "sim_end" }
  | { step: "phone_start"; app?: string; wait?: boolean }
  | { step: "phone_end" };

/** The Mac the agent's steps go to; `here`: the machine the agent runs on, `name` as people know it. */
type Mac = { machineId: string; key: Uint8Array; here: boolean; name: string };

/** Where the client runs: the folder its scratch files and forwarders go in, and its session's lead call to the hub. */
export type MacSide = {
  home: string;
  call(op: string, args: Record<string, unknown>, opts: { threadId: string; cwd: string; waitMs: number }): Promise<Record<string, unknown>>;
};

const WHO = { GIT_AUTHOR_NAME: "fleetd mac", GIT_AUTHOR_EMAIL: "mac@fleetd.invalid", GIT_COMMITTER_NAME: "fleetd mac", GIT_COMMITTER_EMAIL: "mac@fleetd.invalid" };

/** `argv`, awaited: its exit code, stdout and stderr. */
async function run(argv: string[], opts: { env?: Record<string, string>; stdin?: Uint8Array; stdout?: Bun.BunFile } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(argv, {
    env: { ...process.env, ...opts.env },
    stdin: opts.stdin ?? "ignore",
    stdout: opts.stdout ?? "pipe",
    stderr: "pipe",
  });
  const out = child.stdout instanceof ReadableStream ? new Response(child.stdout).text() : Promise.resolve("");
  const [stdout, stderr, code] = await Promise.all([out, new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}

async function git(dir: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  const out = await run(["git", "-C", dir, ...args], { env });
  if (out.code !== 0) throw new Error(`git ${args[0]} failed: ${out.stderr.trim()}`);
  return out.stdout.trim();
}

/** The top of the git checkout `dir` is in. */
async function checkoutOf(dir: string): Promise<string | undefined> {
  const out = await run(["git", "-C", dir, "rev-parse", "--show-toplevel"]);
  return out.code === 0 ? out.stdout.trim() : undefined;
}

/**
 * The worktree a call comes from: the top of the git checkout its cwd is in, else of the folder the node started the
 * session in (`started`, its record's: a restarted task's is the worktree it took over), for a call from its scratch dir.
 */
export async function worktreeOf(cwd: string, started: string | undefined): Promise<string> {
  const top = (await checkoutOf(cwd)) ?? (started ? await checkoutOf(started) : undefined);
  if (top) return top;
  throw new ToolError("invalid", `${cwd} is in no git checkout, and this session has no worktree of its own`, "Run mac from inside a worktree.");
}

/** The worktree's files as one commit, on its own index: the snapshot the Mac checks out (push.rs `snapshot`). */
export async function snapshot(worktree: string, scratch: string, parent?: string): Promise<string> {
  const index = join(scratch, "mac-push.index");
  const real = await git(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  await rm(index, { force: true });
  await copyFile(real, index).catch((e: NodeJS.ErrnoException) => {
    // A checkout with nothing added yet has none.
    if (e.code !== "ENOENT") throw e;
  });
  const env = { GIT_INDEX_FILE: index };
  try {
    await git(worktree, ["add", "--all", "."], env);
    const tree = await git(worktree, ["write-tree"], env);
    if (parent) {
      try {
        if ((await git(worktree, ["rev-parse", `${parent}^{tree}`])) === tree) return parent;
      } catch {
        // Not a commit here.
      }
    }
    return await git(worktree, ["commit-tree", tree, "-m", "fleetd mac push", ...(parent ? ["-p", parent] : [])], WHO);
  } finally {
    await rm(index, { force: true });
  }
}

/** Of the snapshots the Mac holds, those this worktree has too: what a pack may leave out. */
export async function known(worktree: string, haves: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const h of haves) {
    if (!/^[0-9a-fA-F]{40,}$/.test(h)) continue;
    if (await git(worktree, ["cat-file", "-e", `${h}^{commit}`]).then(() => true, () => false)) out.push(h);
  }
  return out;
}

/** A thin pack of `snap` without what the Mac holds. */
export async function pack(worktree: string, scratch: string, snap: string, knownIds: string[]): Promise<string> {
  const path = join(scratch, "mac-push.pack");
  const revs = `${snap}\n${knownIds.map((k) => `^${k}\n`).join("")}`;
  const out = await run(["git", "-C", worktree, "pack-objects", "--revs", "--thin", "--stdout", "--quiet"], { stdin: new TextEncoder().encode(revs), stdout: Bun.file(path) });
  if (out.code !== 0) {
    await rm(path, { force: true });
    throw new Error(`git pack-objects failed: ${out.stderr.trim()}`);
  }
  return path;
}

/** Where a pull lands: inside the worktree only, never its `.git` or the worktree itself. */
export function destination(worktree: string, path: string, to: string | null | undefined): string {
  const leaf = path.split("/").filter(Boolean).at(-1);
  if (!leaf || leaf === "." || leaf === "..") throw refuse(`${path} names no file`);
  const named = to ?? leaf;
  const rel = isAbsolute(named) && (named === worktree || named.startsWith(`${worktree}/`)) ? relative(worktree, named) : named;
  if (isAbsolute(rel) || rel.split("/").some((p) => p === "..")) {
    throw refuse(`${named} is outside your worktree`, "name a path inside your worktree, relative to it");
  }
  let dest = join(worktree, normalize(rel));
  if (to != null && existsSync(dest) && statSync(dest).isDirectory()) dest = join(dest, leaf);
  const inner = relative(worktree, dest);
  if (inner === "" || inner === ".") throw refuse("a pull can't replace your worktree itself", "name a file or folder inside it, such as out/");
  if (inner.split(sep).includes(".git")) throw refuse(`${named} is inside .git`);
  return dest;
}

/** What is at `path`, following links: nothing, a folder, or anything else. */
const kindOf = (path: string) => stat(path).then((s) => (s.isDirectory() ? "folder" : "file"), () => undefined);

async function merge(from: string, to: string): Promise<void> {
  const there = await kindOf(to);
  if (!there) return rename(from, to);
  if (there !== "folder") throw new Error(`${to} is a file, and a folder came`);
  for (const name of await readdir(from)) {
    const [f, t] = [join(from, name), join(to, name)];
    if ((await kindOf(f)) === "folder") await merge(f, t);
    else if ((await kindOf(t)) === "folder") throw new Error(`${t} is a folder, and a file came`);
    else await rename(f, t);
  }
}

/** A pulled piece into place: a file as it is, a folder's tar.gz unpacked and merged, never with links or `..`. */
export async function place(part: string, dest: string, folder: boolean): Promise<void> {
  await mkdir(dirname(dest), { recursive: true });
  if (!folder) {
    if ((await kindOf(dest)) === "folder") throw new Error(`${dest} is a folder`);
    try {
      return await rename(part, dest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    }
    const stage = await mkdtemp(join(dirname(dest), ".mac-pull-"));
    try {
      const file = join(stage, "pull.part");
      await copyFile(part, file);
      return await rename(file, dest);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  const listed = await run(["tar", "-tvzf", part]);
  if (listed.code !== 0) throw new Error("the folder's archive doesn't read");
  const names = (await run(["tar", "-tzf", part])).stdout.split("\n").filter(Boolean);
  const linked = listed.stdout.split("\n").some((l) => l.startsWith("l") || l.startsWith("h"));
  const climbs = names.some((n) => n.startsWith("/") || n.split("/").includes(".."));
  if (linked || climbs) throw new Error("the folder's archive holds links or paths outside it");
  const unpack = await mkdtemp(join(dirname(dest), ".mac-pull-"));
  try {
    const out = await run(["tar", "-xzf", part, "-C", unpack, "--no-same-owner"]);
    if (out.code !== 0) throw new Error(`tar failed: ${out.stderr.trim()}`);
    const [top] = await readdir(unpack);
    if (!top) throw new Error("the folder came back empty");
    await merge(join(unpack, top), dest);
  } finally {
    await rm(unpack, { recursive: true, force: true });
  }
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

export class MacClient {
  constructor(
    private readonly side: MacSide,
    /** The `mac` the forwarder runs: on an agent's node, the file on its sessions' PATH (mac_tool/index.ts `client`). */
    private readonly mac: () => string[] = () => [...selfArgv(), "mac"],
  ) {}

  private async find(thread: string, cwd: string): Promise<Mac> {
    const r = await this.side.call("mac_where", {}, { threadId: thread, cwd, waitMs: SEND_WAIT });
    const key = Buffer.from(String(r.boxPubKey ?? ""), "base64");
    if (key.length !== 32) throw failed("the Mac's key is not 32 bytes");
    const machineId = String(r.machineId);
    return { machineId, key, here: r.here === true, name: typeof r.name === "string" ? r.name : machineId };
  }

  /** One step, sealed to the Mac, and its answer opened, with the raw bytes after it. */
  private async send(thread: string, cwd: string, mac: Mac, step: Step, raw: Uint8Array = new Uint8Array()): Promise<[Done, Uint8Array]> {
    const answerKey = crypto.getRandomValues(new Uint8Array(32));
    const envelope: Envelope = {
      thread,
      atMs: Date.now(),
      nonce: b64(crypto.getRandomValues(new Uint8Array(16))),
      answerKey: b64(answerKey),
      step,
      ...(mac.here ? { worktree: cwd } : {}),
    };
    const sealed = sealStep(mac.key, envelope, raw);
    // A simulator start goes with the screen the hub makes for it: the simulator it lends is the agent's screen. A lend
    // of the real iPhone too, marked as the phone's: the Phone tab shows it, not Screens.
    const sim = step.step === "sim_start" ? { sim: true } : step.step === "phone_start" ? { sim: true, phone: true } : {};
    const r = await this.side.call("mac_send", { machineId: mac.machineId, threadId: thread, sealed, ...sim }, { threadId: thread, cwd, waitMs: SEND_WAIT });
    const opened = openAnswer(answerKey, String(r.sealed ?? ""));
    answerKey.fill(0);
    if (!opened) throw failed("the Mac's answer did not open", "run the command again");
    const [answer, after] = opened;
    if (answer.error) throw new ToolError(answer.error.code, answer.error.message, answer.error.fix);
    if (!answer.done) throw failed("the Mac sent an empty answer");
    return [answer.done, after];
  }

  /** `send`, again while the hub or the Mac can't be reached: only for steps that do the same twice. */
  private async sendAgain(thread: string, cwd: string, mac: Mac, step: Step, raw?: Uint8Array): Promise<[Done, Uint8Array]> {
    const started = Date.now();
    let wait = 1000;
    for (;;) {
      try {
        return await this.send(thread, cwd, mac, step, raw);
      } catch (e) {
        if (!(e instanceof ToolError) || e.code !== "machine_offline" || Date.now() - started >= RESEND_FOR) throw e;
        await Bun.sleep(wait);
        wait = Math.min(wait * 2, 15_000);
      }
    }
  }

  /** Puts the forwarding agent-device first on the session's PATH, as the session now holds a simulator. */
  private async forward(thread: string): Promise<void> {
    try {
      await installForwarder(this.side.home, thread, this.mac());
    } catch (e) {
      throw failed(`agent-device wasn't put on your PATH: ${(e as Error).message}`);
    }
  }

  /** The agent's `fleetd mac` call, for its session `thread`, from its worktree `worktree`. */
  async call(thread: string, worktree: string, call: MacCall): Promise<Record<string, unknown>> {
    let mac: Mac;
    try {
      mac = await this.find(thread, worktree);
    } catch (e) {
      // Ending a simulator or iPhone frees this machine's agent-device even when the Mac can't be reached.
      if (call.step === "sim_end" || call.step === "phone_end") removeForwarder(this.side.home, thread);
      throw e;
    }
    const said = { mac: { name: mac.name, ...(mac.here ? { here: true } : {}) } };
    return { ...(await this.step(thread, worktree, mac, call)), ...said };
  }

  private async step(thread: string, worktree: string, mac: Mac, call: MacCall): Promise<Record<string, unknown>> {
    const one = async <S extends Done["step"]>(step: Step, want: S) => {
      const [done] = await this.send(thread, worktree, mac, step);
      if (done.step !== want) throw failed(`the Mac answered ${want} with another step's`);
      return done as Extract<Done, { step: S }>;
    };
    switch (call.step) {
      case "push":
        return this.push(thread, worktree, mac);
      case "run": {
        const done = await one({ step: "run", args: call.args, env: call.env ?? [], background: call.background ?? false }, "run");
        return { step: "run", job: done.job };
      }
      case "logs": {
        const { step: _, ...rest } = await one({ step: "logs", job: call.job, offset: call.offset }, "logs");
        return { step: "logs", ...rest };
      }
      case "ps":
        return { step: "ps", jobs: (await one({ step: "ps" }, "ps")).jobs };
      case "kill": {
        const done = await one({ step: "kill", job: call.job }, "kill");
        return { step: "kill", job: done.job, killed: done.killed };
      }
      case "pull":
        return this.pull(thread, worktree, mac, call.path, call.to);
      case "sim_start": {
        const [done] = await this.send(thread, worktree, mac, {
          step: "sim_start",
          ...(call.device ? { device: call.device } : {}),
          ...(call.wait ? { wait: true } : {}),
          ...(call.again ? { again: true } : {}),
        });
        if (done.step === "sim_start") {
          await this.forward(thread);
          return { step: "sim_start", udid: done.udid, device: done.device };
        }
        if (done.step === "sim_queued") return { step: "sim_queued", place: done.place, secs: done.secs ?? null, why: done.why, ...(done.reason ? { reason: done.reason } : {}) };
        throw failed("the Mac answered sim start with another step's");
      }
      case "sim_control": {
        const done = await one({ step: "sim_control", control: call.control, ...(call.value ? { value: call.value } : {}) }, "sim_control");
        if (done.path === undefined) return { step: "sim_control", control: call.control, device: done.device };
        // A screenshot: brought back at once, as `mac pull` would.
        const pulled = await this.pull(thread, worktree, mac, done.path, call.to);
        return { step: "sim_control", control: call.control, device: done.device, path: pulled.path, width: done.width, height: done.height };
      }
      case "sim_end": {
        const done = one({ step: "sim_end" }, "sim_end");
        // Whatever the Mac answers, agent-device is this machine's own again, unless the agent still holds the iPhone.
        const kept = await done.then((d) => d.phone === true, () => false);
        if (!kept) removeForwarder(this.side.home, thread);
        return { step: "sim_end", ended: (await done).ended };
      }
      case "phone_start": {
        const [done] = await this.send(thread, worktree, mac, {
          step: "phone_start",
          ...(call.app ? { app: call.app } : {}),
          ...(call.wait ? { wait: true } : {}),
        });
        if (done.step === "phone_start") {
          await this.forward(thread);
          return { step: "phone_start", udid: done.udid, device: done.device, ...(done.app ? { app: done.app } : {}) };
        }
        if (done.step === "phone_queued") return { step: "phone_queued", place: done.place, why: done.why };
        throw failed("the Mac answered phone start with another step's");
      }
      case "phone_end": {
        const done = one({ step: "phone_end" }, "phone_end");
        // agent-device is this machine's own again, unless the agent still holds a simulator there.
        const kept = await done.then((d) => d.sim === true, () => false);
        if (!kept) removeForwarder(this.side.home, thread);
        return { step: "phone_end", ended: (await done).ended };
      }
      default:
        throw refuse(`fleetd mac doesn't know ${(call as { step?: string }).step}`);
    }
  }

  private async scratch(thread: string) {
    const root = join(this.side.home, "tmp");
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(join(root, "mac-"));
    storageAt(dir)?.claim(dir, "transfer", `transfer:${thread}`);
    return { dir, [Symbol.dispose]: () => void discard(dir) };
  }

  private async push(thread: string, worktree: string, mac: Mac): Promise<Record<string, unknown>> {
    // The agent's own Mac runs its jobs in the worktree itself: nothing to copy.
    if (mac.here) return { step: "push", folder: worktree, sentBytes: 0 };
    using transfer = await this.scratch(thread);
    const scratch = transfer.dir;
    const [have] = await this.sendAgain(thread, worktree, mac, { step: "have" });
    if (have.step !== "have") throw failed("the Mac answered have with another step's");
    let snap: string;
    let knownIds: string[];
    try {
      knownIds = await known(worktree, have.snapshots);
      snap = await snapshot(worktree, scratch, knownIds[0]);
    } catch (e) {
      throw failed(`the worktree's snapshot wasn't made: ${(e as Error).message}`);
    }
    let sent = 0;
    let packName: string | undefined;
    if (!knownIds.includes(snap)) {
      let path: string;
      try {
        path = await pack(worktree, scratch, snap, knownIds);
      } catch (e) {
        throw failed(`the push's pack wasn't made: ${(e as Error).message}`);
      }
      try {
        sent = await this.put(thread, worktree, mac, path, have.raw);
      } finally {
        await rm(path, { force: true });
      }
      packName = "push.pack";
    }
    const [done] = await this.sendAgain(thread, worktree, mac, { step: "checkout", snapshot: snap, ...(packName ? { pack: packName } : {}) });
    if (done.step !== "checkout") throw failed("the Mac answered checkout with another step's");
    return { step: "push", folder: done.folder, sentBytes: sent };
  }

  private async put(thread: string, worktree: string, mac: Mac, path: string, raw: boolean): Promise<number> {
    const total = (await stat(path)).size;
    if (total > PUSH_MAX) {
      throw refuse(
        `the push is ${total >> 20} MB, more than the Mac takes (${PUSH_MAX >> 20} MB)`,
        "add what doesn't belong (build output, downloads) to .gitignore and push again",
      );
    }
    const file = await open(path, "r");
    try {
      let offset = 0;
      for (;;) {
        const piece = Buffer.alloc(Math.min(PIECE, total - offset));
        if (piece.length > 0) await file.read(piece, 0, piece.length, offset);
        const last = piece.length === 0 || offset + piece.length >= total;
        const step: Step = { step: "put", name: "push.pack", offset, dataB64: raw ? "" : piece.toString("base64") };
        const [done] = await this.sendAgain(thread, worktree, mac, step, raw ? piece : undefined);
        if (done.step !== "put") throw failed("the Mac answered put with another step's");
        offset = done.bytes;
        if (last) return offset;
      }
    } finally {
      await file.close();
    }
  }

  private async pull(thread: string, worktree: string, mac: Mac, path: string, to: string | undefined): Promise<Record<string, unknown>> {
    const dest = destination(worktree, path, to);
    using transfer = await this.scratch(thread);
    const part = join(transfer.dir, "pull.part");
    const file = await open(part, "w");
    let offset = 0;
    let folder = false;
    let restarted = false;
    try {
      for (;;) {
        let done: Done;
        let raw: Uint8Array;
        try {
          [done, raw] = await this.sendAgain(thread, worktree, mac, { step: "get", path, offset, raw: true });
        } catch (e) {
          // A folder's last piece asked for again: the Mac let its tar.gz go once it sent it, so it comes again, once.
          if (e instanceof ToolError && e.code !== "machine_offline" && folder && offset > 0 && !restarted) {
            restarted = true;
            offset = 0;
            continue;
          }
          throw e;
        }
        if (done.step !== "get") throw failed("the Mac answered get with another step's");
        folder = done.folder;
        const data = done.dataB64 === "" ? raw : Buffer.from(done.dataB64, "base64");
        if (done.total > PULL_MAX || offset + data.length > PULL_MAX) throw refuse("the pull is larger than the node takes");
        for (let at = 0; at < data.length; ) at += (await file.write(data, at, data.length - at, offset + at)).bytesWritten;
        offset += data.length;
        if (offset >= done.total || data.length === 0) break;
      }
    } finally {
      await file.close();
    }
    try {
      await place(part, dest, folder);
    } catch (e) {
      throw failed(`the pull wasn't placed: ${(e as Error).message}`);
    } finally {
      await rm(part, { force: true });
    }
    return { step: "pull", path: dest, bytes: offset };
  }
}

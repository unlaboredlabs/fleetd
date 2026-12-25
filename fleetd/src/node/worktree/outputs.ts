import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, lstat, readFile, unlink } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { storageAt } from "../storage.ts";
import { exec } from "../util.ts";
import { proves, remade } from "./remade.ts";

type Receipt = Map<string, string>;

async function ignored(root: string): Promise<string[]> {
  const result = await exec(["git", "-C", root, "ls-files", "--others", "--ignored", "--exclude-standard", "-z"], 30_000);
  if (result.error || result.stdout.includes("\ufffd")) throw new Error(`Could not verify ignored files in ${root}`);
  return result.stdout.split("\0").filter(Boolean);
}

async function stamp(path: string, digest: boolean): Promise<string> {
  const info = await lstat(path, { bigint: true });
  if (digest && info.isFile()) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return `sha256:${info.dev}:${info.ino}:${info.mode}:${hash.digest("hex")}`;
  }
  return `${info.dev}:${info.ino}:${info.ctimeNs}:${info.size}`;
}

// A worktree with its packages has a hundred thousand files: neither is done on the node's own thread.
const pack = promisify(gzip);
const unpack = promisify(gunzip);

async function receipts(root: string): Promise<Receipt> {
  const files = await storageAt(root)?.db.outputs(root);
  return new Map(files ? JSON.parse((await unpack(files)).toString()) : []);
}

async function batches(paths: string[], visit: (path: string) => Promise<void>, size = 64): Promise<void> {
  for (let offset = 0; offset < paths.length; offset += size) await Promise.all(paths.slice(offset, offset + size).map(visit));
}

/** Setup's files still being fingerprinted behind their agent's start, by worktree. */
const recording = new Map<string, Promise<void>>();
/** Files fingerprinted at once behind an agent's start: few, as the agent starts meanwhile. */
const BEHIND = 8;

export async function beforeSetup(root: string): Promise<Set<string> | undefined> {
  if (storageAt(root)?.entry(root)?.kind !== "worktree") return;
  const result = await exec(["/usr/bin/find", ".", "-name", ".git", "-prune", "-o", "-print0"], 30_000, { cwd: root });
  if (result.error || result.stdout.includes("\ufffd")) throw new Error(`Could not inventory files in ${root}`);
  return new Set(result.stdout.split("\0").map((path) => path.slice(2)));
}

/** Records a warm target's files as fleetd's own. */
export async function recordOutputs(root: string): Promise<void> {
  const storage = storageAt(root);
  if (!storage) return;
  await recording.get(root);
  const files = await receipts(root);
  await batches((await ignored(root)).filter((path) => path.startsWith("target/")), async (path) => { files.set(path, await stamp(join(root, path), false)); });
  storage.db.keepOutputs(root, await packed(files));
}

const packed = async (files: Receipt) => new Uint8Array(await pack(JSON.stringify([...files])));

/**
 * Records the files setup made as fleetd's own: those not there `before` it. Returns once they are listed; reading them
 * all takes seconds, so that goes on behind the agent's start, and whoever checks the worktree's files waits for it. A
 * file changed after setup ended is not recorded, as the agent may have changed it.
 */
export async function recordSetup(root: string, before: Set<string>): Promise<void> {
  const storage = storageAt(root);
  if (!storage) return;
  await recording.get(root);
  // Setup's end on the filesystem's own clock: a chmod to the same mode sets only the folder's ctime.
  await chmod(root, Number((await lstat(root)).mode) & 0o7777);
  const ended = (await lstat(root, { bigint: true })).ctimeNs;
  const created = (await ignored(root)).filter((path) => !before.has(path));
  const identity = storage.entry(root)?.identity;
  const done = fingerprint(root, created, ended).then(async (made) => {
    const files = await packed(new Map([...await receipts(root), ...made]));
    // The worktree went meanwhile, or another was made at its path.
    if (storage.entry(root)?.identity === identity) storage.db.keepOutputs(root, files);
  }).catch(console.warn).finally(() => {
    if (recording.get(root) === done) recording.delete(root);
  });
  recording.set(root, done);
}

/** The stamps of those of `paths` that nothing changed after `ended`. */
async function fingerprint(root: string, paths: string[], ended: bigint): Promise<Receipt> {
  const look = (path: string) => lstat(join(root, path), { bigint: true }).catch(() => undefined);
  const made = new Map<string, NonNullable<Awaited<ReturnType<typeof look>>>>();
  await batches(paths, async (path) => {
    const info = await look(path);
    if (info && info.ctimeNs <= ended) made.set(path, info);
  });
  const files: Receipt = new Map();
  await batches([...made.keys()], async (path) => {
    const digest = await stamp(join(root, path), true).catch(() => undefined);
    const was = made.get(path)!;
    const now = await look(path);
    // Any change shows in the ctime. So does another worktree linking a package's file, which can't be told from an edit.
    if (digest && now && now.dev === was.dev && now.ino === was.ino && now.ctimeNs === was.ctimeNs) files.set(path, digest);
  }, BEHIND);
  return files;
}

async function localPackageCopy(root: string, path: string): Promise<boolean> {
  const match = /^(.*?)(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\/(.+)$/.exec(path);
  if (!match) return false;
  const dir = join(root, match[1]!);
  const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  const dependency = pkg.dependencies?.[match[2]!] ?? pkg.devDependencies?.[match[2]!];
  if (typeof dependency !== "string" || !dependency.startsWith("file:")) return false;
  const source = resolve(dir, dependency.slice(5), match[3]!);
  if (!source.startsWith(`${root}/`) || relative(root, source).split("/").includes("node_modules")) return false;
  if ((await exec(["git", "-C", root, "--literal-pathspecs", "ls-files", "--error-unmatch", "--", relative(root, source)], 30_000)).error) return false;
  const installed = join(root, path);
  if (!(await lstat(installed)).isFile() || !(await lstat(source)).isFile()) return false;
  return (await readFile(installed)).equals(await readFile(source));
}

/**
 * Whether the ignored files of the worktree at `root` hold it back, and those deleted from it when something does. Work
 * is what neither setup's receipts nor, once its agent has `ended`, `remade` accounts for. `woken`: aborted once the
 * worktree's agent goes on again. Nothing more is deleted from then, and it throws.
 */
export async function checkOutputs(root: string, ownerPath = root, retained = false, invalidate?: () => void, woken?: AbortSignal, ended = true): Promise<{ held: boolean; warm: boolean; paths: string[] }> {
  await recording.get(root);
  const paths = await ignored(root);
  const storage = storageAt(ownerPath);
  const entry = storage?.entry(ownerPath);
  const files = await receipts(root);
  // First, as it reads no file whole: hashing every package against its receipt takes seconds of disk.
  const made = ended ? await remade(root, paths) : new Set<string>();
  const known = new Set<string>();
  // A target goes on to the next reader only as fleetd left it, so its receipts are read either way.
  await batches(paths.filter((path) => !made.has(path) || path.startsWith("target/")), async (path) => {
    const receipt = files.get(path);
    if (receipt && receipt === await stamp(join(root, path), receipt.startsWith("sha256:"))) known.add(path);
  });
  const warm = paths.every((path) => !path.startsWith("target/") || known.has(path));
  for (const path of made) known.add(path);
  const packages = paths.filter((path) => !known.has(path) && path.split("/").includes("node_modules"));
  for (const path of packages) {
    if (!await localPackageCopy(root, path).catch(() => false)) break;
    known.add(path);
  }
  const unknown = paths.filter((path) => !known.has(path));
  const held = unknown.length > 0 && (retained || !(entry && storage?.releaseIgnored(entry.owner)));
  const disposable = held ? [...known] : paths;
  if ((held || retained) && disposable.length && root === ownerPath && entry?.kind === "worktree" && storage && !storage.held(entry.owner)) {
    woken?.throwIfAborted();
    invalidate?.();
    // A repository of its own goes only with the whole worktree.
    const files = disposable.filter((path) => !path.endsWith("/")).map((path) => join(root, path));
    const groups = [files.filter((file) => !proves(file)), files.filter(proves)];
    let first = true;
    for (const batch of groups.flatMap((group) => Array.from({ length: Math.ceil(group.length / 64) }, (_, index) => group.slice(index * 64, (index + 1) * 64)))) {
      const results = await Promise.allSettled(batch.map((file) => unlink(file)));
      if (first) storage.freed(entry, batch.filter((_, index) => results[index]?.status === "fulfilled"));
      first = false;
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
      woken?.throwIfAborted();
    }
  }
  return { held, warm, paths: paths.map((path) => join(root, path)) };
}

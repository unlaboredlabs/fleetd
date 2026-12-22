import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

export type BenchRevision = {
  head: string;
  tree: string;
  treeDigest: string;
  metadataSha256: string;
};

export type BenchBase = { base: string; baseTree: string };

export function requireBench(ok: unknown): asserts ok {
  if (!ok) throw new Error("Offline Bench: unverified trial revision or assignment");
}

export const oid = (value: string) => typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
export const trialSlug = (slug: string) => /^unlabored-bench\/bench-(?:fixture|dev)-[0-9a-z]+-[0-9a-f]{6}$/.test(slug);
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function git(cwd: string, signal: AbortSignal, args: string[], input?: Uint8Array, token?: string): Promise<Buffer> {
  signal.throwIfAborted();
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_ALLOW_PROTOCOL: "https",
  };
  if (token) {
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraHeader";
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  }
  const proc = Bun.spawn(["/usr/bin/git", "-c", "core.hooksPath=/dev/null", "-c", "http.followRedirects=false", ...args], {
    cwd, signal, env, stdin: input ?? "ignore", stdout: "pipe", stderr: "ignore",
  });
  const [output, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
  requireBench(code === 0);
  return Buffer.from(output);
}

/** What a publish may not change: the submodule links and the check fleetd runs before a push. */
export function links(entries: Buffer, workflows = false): string[] {
  const result: string[] = [];
  for (const entry of entries.toString("latin1").split("\0")) {
    const path = entry.slice(entry.indexOf("\t") + 1);
    requireBench(workflows || !/^\.github\/workflows(?:\/|$)/i.test(path));
    if (entry.startsWith("160000 ") || path === ".fleetd/pre-push.json") result.push(entry);
  }
  return result;
}

export type BenchPush = (store: string, signal: AbortSignal, slug: string, branch: string, head: string, old: string | null,
  revision: BenchRevision) => Promise<void>;

export const packRevision = (store: string, signal: AbortSignal, head: string) =>
  git(store, signal, ["pack-objects", "--stdout", "--revs"], Buffer.from(`${head}\n`));

export function benchPush(token: () => Promise<string>): BenchPush {
  return async (store, signal, slug, branch, head, old) => {
    requireBench(trialSlug(slug) && /^fleetd\/T[1-9][0-9]*-bench$/.test(branch) && oid(head) && (old === null || oid(old)));
    const ref = `refs/heads/${branch}`;
    const credential = await token();
    requireBench(credential);
    await git(store, signal, ["push", "--no-follow-tags", "--recurse-submodules=no", `--force-with-lease=${ref}:${old ?? ""}`,
      `https://github.com/${slug}.git`, `${head}:${ref}`], undefined, credential);
  };
}

export type ReadGit = (...args: string[]) => Promise<Buffer>;

export async function withBenchPack<T>(scratch: string, signal: AbortSignal, pack: Uint8Array,
  use: (read: ReadGit, store: string) => Promise<T>): Promise<T> {
  const store = await mkdtemp(join(scratch, "bench-revision-"));
  try {
    const read = (...args: string[]) => git(store, signal, args);
    await read("init", "--bare", "--template=", ".");
    await git(store, signal, ["index-pack", "--strict", "--stdin"], pack);
    return await use(read, store);
  } finally {
    await rm(store, { recursive: true, force: true });
  }
}

/** On GitHub a workflow file would run, so only a trial with a Git server of its own may have `workflows`. */
export async function withBenchStore<T>(scratch: string, signal: AbortSignal, pack: Uint8Array, base: BenchBase,
  parent: string, revision: BenchRevision, workflows: boolean, publish: (store: string) => Promise<T>): Promise<T> {
  requireBench([base.base, base.baseTree, parent, revision.head, revision.tree].every(oid));
  return withBenchPack(scratch, signal, pack, async (read, store) => {
    requireBench((await read("cat-file", "-t", revision.head)).toString() === "commit\n");
    const root = await read("cat-file", "commit", base.base);
    requireBench(root.toString("latin1").startsWith(`tree ${base.baseTree}\nauthor `));
    const commit = await read("cat-file", "commit", revision.head);
    const prefix = Buffer.from(`tree ${revision.tree}\nparent ${parent}\n`);
    requireBench(commit.subarray(0, prefix.length).equals(prefix));
    const metadata = commit.subarray(prefix.length);
    requireBench(metadata.toString("latin1").startsWith("author ") && digest(metadata) === revision.metadataSha256);
    const [initial, entries] = await Promise.all([read("ls-tree", "-rz", base.base), read("ls-tree", "-rz", revision.head)]);
    requireBench(digest(entries) === revision.treeDigest && JSON.stringify(links(initial)) === JSON.stringify(links(entries, workflows)));
    return await publish(store);
  });
}

import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { PrivateAssignment } from "../bench_git/index.ts";
import type { BenchSeal } from "../hub/train/bench.ts";
import { BODY, TITLE } from "../hub/train/bench_mirror.ts";
import { oid, requireBench } from "../hub/train/bench_store.ts";
import { sha256 } from "./store.ts";

export type Submission = { merged: string; seals: BenchSeal[] };

function links(tree: Buffer, protectedFile = false) {
  const entries = tree.toString("latin1").split("\0");
  requireBench(!entries.some(entry => /^[^\t]+\t\.github\/workflows(?:\/|$)/i.test(entry)));
  return Buffer.from(entries.filter(entry => protectedFile ? entry.endsWith("\t.fleetd/pre-push.json") : entry.startsWith("160000 "))
    .map(entry => entry + "\0").join(""), "latin1");
}

export async function inspectLanding(scratch: string, pack: Uint8Array, identity: PrivateAssignment,
  submissions: Submission[], signal: AbortSignal) {
  const cwd = await mkdtemp(join(scratch, "readback-"));
  async function git(args: string[], input?: Uint8Array) {
    signal.throwIfAborted();
    const proc = Bun.spawn(["/usr/bin/git", "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", ...args], {
      cwd, signal, stdin: input ?? "ignore", stdout: "pipe", stderr: "ignore",
      env: { PATH: "/usr/bin:/bin", HOME: join(cwd, "empty"), XDG_CONFIG_HOME: join(cwd, "empty"),
        LC_ALL: "C", LANG: "C", TZ: "UTC", GIT_ATTR_NOSYSTEM: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_NO_REPLACE_OBJECTS: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0" },
    });
    const [bytes, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
    requireBench(code === 0);
    return Buffer.from(bytes);
  }
  async function commit(head: string, tree: string, parent?: string) {
    requireBench(oid(head) && oid(tree) && (await git(["cat-file", "-t", head])).toString() === "commit\n");
    const raw = await git(["cat-file", "commit", head]);
    const prefix = Buffer.from(`tree ${tree}\n${parent ? `parent ${parent}\n` : ""}`);
    requireBench(raw.subarray(0, prefix.length).equals(prefix) && raw.subarray(prefix.length, prefix.length + 7).toString() === "author ");
    return sha256(raw.subarray(prefix.length));
  }
  try {
    await git(["init", "--bare", "--template=", "."]);
    await git(["index-pack", "--strict", "--stdin"], pack);
    const { base, baseTree } = identity;
    await commit(base, baseTree);
    const root = await git(["ls-tree", "-rz", base]);
    const gitlinks = links(root);
    const actor = "Offline Bench <bench@example.invalid> 946684800 +0000";
    const metadata = `author ${actor}\ncommitter ${actor}\n\n${TITLE}\n\n${BODY}\n`;
    let main = base;
    for (const { seals, merged } of submissions) {
      let previous: string | null = null;
      for (const [index, seal] of seals.entries()) {
        requireBench(seal.revision === index + 1 && seal.previous === previous &&
          await commit(seal.head, seal.tree, previous ?? main) === seal.metadataSha256);
        const tree = await git(["ls-tree", "-rz", seal.head]);
        requireBench(sha256(tree) === seal.treeDigest && links(tree).equals(gitlinks) && links(tree, true).equals(links(root, true)));
        previous = seal.head;
      }
      const last = seals.at(-1);
      requireBench(last && merged !== main && !seals.some(seal => seal.head === merged));
      const body = `tree ${last.tree}\nparent ${main}\n${metadata}`;
      requireBench(merged === createHash("sha1").update(`commit ${body.length}\0${body}`).digest("hex") &&
        await commit(merged, last.tree, main) === sha256(Buffer.from(metadata)));
      const landed = await git(["ls-tree", "-rz", merged]);
      requireBench(sha256(landed) === last.treeDigest && links(landed).equals(gitlinks));
      main = merged;
    }
    const diff = (tip: string) => git(["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames", base, tip, "--"]);
    const change = await diff(main);
    const current = submissions.at(-1)?.seals.at(-1);
    requireBench(current && change.equals(await diff(current.head)));
    return { gitlinksSha256: sha256(gitlinks), changeSha256: sha256(change) };
  } finally { await rm(cwd, { force: true, recursive: true }); }
}

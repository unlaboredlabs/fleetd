import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BODY, TITLE } from "../hub/train/bench_mirror.ts";
import { oid, type BenchRevision } from "../hub/train/bench_store.ts";
import { check, privateHash, sha256, type PrivateAssignment, type PrivateRefs } from "./contract.ts";

export const main = "refs/heads/main";
export const pull = (number: number) => `refs/pull/${number}/head`;
const config = "[core]\n\tbare = true\n\trepositoryformatversion = 0\n\tlogAllRefUpdates = false\n";
const author = { NAME: "Offline Bench", EMAIL: "bench@example.invalid", DATE: "2000-01-01T00:00:00Z" };
const env = {
  PATH: "/usr/bin:/bin", LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1",
  GIT_NO_REPLACE_OBJECTS: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: author.NAME, GIT_AUTHOR_EMAIL: author.EMAIL, GIT_AUTHOR_DATE: author.DATE,
  GIT_COMMITTER_NAME: author.NAME, GIT_COMMITTER_EMAIL: author.EMAIL, GIT_COMMITTER_DATE: author.DATE,
};

function protectedEntries(entries: Buffer) {
  return entries.toString("latin1").split("\0").filter(entry => {
    const path = entry.slice(entry.indexOf("\t") + 1);
    check(!/^\.github\/workflows(?:\/|$)/i.test(path));
    return entry.startsWith("160000 ") || path === ".fleetd/pre-push.json";
  }).join("\0");
}

export class Repository {
  readonly writer: string;
  private readonly path: string;

  constructor(directory: string, private readonly identity: PrivateAssignment) {
    this.path = join(directory, "repo.git");
    this.writer = `refs/heads/${identity.branch}`;
  }

  private measure() {
    const files = readdirSync(this.path, { withFileTypes: true });
    check(lstatSync(this.path).isDirectory() && files.every(file =>
      file.isDirectory() ? ["refs", "objects"].includes(file.name) : file.isFile() && ["HEAD", "config"].includes(file.name)));
    check(readFileSync(join(this.path, "config"), "utf8") === config && readFileSync(join(this.path, "HEAD"), "utf8") === `ref: ${main}\n`);
    check(readdirSync(join(this.path, "objects/info")).length === 0);
  }

  private async git(args: string[], input?: Uint8Array) {
    this.measure();
    const proc = Bun.spawn(["/usr/bin/git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsync=all", "-c", "pack.threads=2", ...args], {
      cwd: this.path, env, stdin: input ?? "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [out, errors, code] = await Promise.all([new Response(proc.stdout).bytes(), new Response(proc.stderr).bytes(), proc.exited]);
    check(code === 0 && !errors.length);
    return Buffer.from(out);
  }

  async init(pack: Uint8Array) {
    const { base, baseTree, snapshotTags } = this.identity;
    const result = Bun.spawnSync(["/usr/bin/git", "init", "--bare", "--initial-branch=main", "--object-format=sha1", "--template=", this.path], { env });
    check(result.exitCode === 0);
    writeFileSync(join(this.path, "config"), config, { flush: true });
    await this.import(pack, base, {});
    const root = await this.git(["cat-file", "commit", base]);
    check(root.toString("latin1").startsWith(`tree ${baseTree}\nauthor `));
    protectedEntries(await this.git(["ls-tree", "-rz", base]));
    return Object.fromEntries([main, ...snapshotTags].map(ref => [ref, base]));
  }

  private async import(pack: Uint8Array, head: string, refs: PrivateRefs) {
    check(pack.length > 20 && createHash("sha1").update(pack.subarray(0, -20)).digest().equals(pack.subarray(-20)));
    await this.git(["index-pack", "--strict", "--stdin", "--threads=2"], pack);
    check((await this.git(["cat-file", "-t", head])).toString() === "commit\n");
    check(!(await this.git(["fsck", "--strict", "--unreachable", "--no-progress", head, ...new Set(Object.values(refs))])).length);
  }

  async revision(pack: Uint8Array, revision: BenchRevision, parent: string, refs: PrivateRefs) {
    const { head, tree, metadataSha256, treeDigest } = revision;
    check(oid(head) && oid(tree));
    await this.import(pack, head, refs);
    const commit = await this.git(["cat-file", "commit", head]);
    const prefix = `tree ${tree}\nparent ${parent}\n`;
    check(commit.toString("latin1").startsWith(prefix + "author ") && sha256(commit.subarray(prefix.length)) === metadataSha256);
    const entries = await this.git(["ls-tree", "-rz", head]);
    check(sha256(entries) === treeDigest && protectedEntries(entries) === protectedEntries(await this.git(["ls-tree", "-rz", this.identity.base])));
  }

  async squash(base: string, head: string, tree: string) {
    check(oid(tree));
    await this.git(["merge-base", "--is-ancestor", base, head]);
    check((await this.git(["merge-tree", "--write-tree", base, head])).toString() === `${tree}\n`);
    const merged = (await this.git(["commit-tree", tree, "-p", base, "-m", TITLE, "-m", BODY])).toString().trim();
    check(oid(merged) && merged !== head && merged !== base);
    return merged;
  }

  async verifyLanding(merged: string, base: string, tree: string) {
    const commit = await this.git(["cat-file", "commit", merged]);
    check(commit.toString().startsWith(`tree ${tree}\nparent ${base}\nauthor `));
  }

  async refs() {
    const raw = await this.git(["for-each-ref", "--format=%(refname) %(objectname) %(objecttype) %(symref)"]);
    const refs: PrivateRefs = {};
    for (const line of raw.toString().split("\n").filter(Boolean)) {
      const [ref, sha, type, symref] = line.split(" ");
      check(ref && sha && oid(sha) && type === "commit" && symref === "");
      refs[ref] = sha;
    }
    for (const file of readdirSync(join(this.path, "refs"), { recursive: true, withFileTypes: true })) {
      const path = join(file.parentPath, file.name);
      check(file.isDirectory() || (file.isFile() && refs[path.slice(this.path.length + 1)]));
    }
    return refs;
  }

  async update(old: PrivateRefs, next: PrivateRefs, live: () => void) {
    check(privateHash(await this.refs()) === privateHash(old));
    const commands = Object.entries(next).map(([ref, sha]) => {
      if (!old[ref]) return `create ${ref} ${sha}`;
      return old[ref] === sha ? `verify ${ref} ${sha}` : `update ${ref} ${sha} ${old[ref]}`;
    });
    live();
    await this.git(["update-ref", "--no-deref", "--stdin"], Buffer.from(commands.join("\n") + "\n"));
    const casAtMs = Date.now();
    const refs = await this.refs();
    check(privateHash(refs) === privateHash(next));
    return { refs, casAtMs };
  }

  pack(refs: PrivateRefs) {
    return this.git(["pack-objects", "--stdout", "--revs"], Buffer.from(Object.values(refs).join("\n") + "\n"));
  }
}

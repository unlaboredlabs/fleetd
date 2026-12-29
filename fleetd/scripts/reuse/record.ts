// What a passed test holds for, and whether it still does: each input's name with its content in one tree, hashed.
//
// A tree is a commit's (or the worktree's, written as one): the same names give the same hash in another tree only when
// every file read is the same byte for byte, every folder listed has the same names and what was missing still is.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import type { Reads } from "./trace.ts";

/** An input: a path as it is, `<folder>/` for its list of names, `~<module>` for the names a search for that module could
 * have found instead, `*` for the whole tree. */
export type Inputs = string[];

/** What changes how a module is found or read from any folder above it, and what Bun reads where it starts. Bun looks for them in
 * its folder lists, so the trace shows only those that are there. */
const ABOVE = ["package.json", "tsconfig.json", "jsconfig.json"];
const START = ["bunfig.toml", ".env", ".env.test", ".env.local", ".env.test.local"];

const MODULE = /\.(?:[cm]?[jt]sx?|json)$/;

/** What finds a file by name and may leave no sign of it: Bun answers from the folder's list, and what the run had loaded can be
 * dropped before the look at the end (preload.ts). */
const BY_NAME = /resolveSync|\bBun\s*\.\s*resolve|\bmeta\s*\.\s*resolve|\brequire\s*(?:\??\.\s*(?:resolve|cache)\b|(?:\?\.\s*)?\[)|[=(,:]\s*require\s*[;,)\n]|\bcreateRequire\b|_resolveFilename|\bLoader\s*\.\s*registry/;
const byName = new Map<string, boolean>();
/** Whether the module at `path` finds files so. */
function findsByName(path: string): boolean {
  let finds = byName.get(path);
  if (finds === undefined) {
    // The look at the end names what it looks through itself.
    finds = !path.startsWith(`${import.meta.dir}/`) && existsSync(path) && BY_NAME.test(readFileSync(path, "utf8"));
    byName.set(path, finds);
  }
  return finds;
}

const LOCKFILES = ["bun.lock", "pnpm-lock.yaml", "package-lock.json"];

export class Tree {
  private readonly files = new Map<string, string>();
  /** Each folder's own names, with what each is. */
  private readonly folders = new Map<string, Map<string, "file" | "folder">>([["", new Map()]]);
  private readonly names = new Map<string, string>();

  /** `listing`: `git ls-tree -r -z <tree>`. `id`: the tree's own hash. */
  constructor(
    readonly id: string,
    listing: string,
  ) {
    for (const line of listing.split("\0")) {
      if (line === "") continue;
      const tab = line.indexOf("\t");
      const [mode, , sha] = line.slice(0, tab).split(" ");
      const path = line.slice(tab + 1);
      this.files.set(path, `${mode} ${sha}`);
      let kind: "file" | "folder" = "file";
      for (let at = path; at !== ""; kind = "folder") {
        const up = at.includes("/") ? posix.dirname(at) : "";
        let names = this.folders.get(up);
        const known = names?.has(posix.basename(at));
        if (!names) this.folders.set(up, (names = new Map()));
        names.set(posix.basename(at), kind);
        if (known) break;
        at = up;
      }
    }
  }

  static async read(repo: string, ref = "HEAD"): Promise<Tree> {
    const git = (...args: string[]) => {
      const run = Bun.spawnSync(["git", "-C", repo, ...args]);
      if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
      return run.stdout.toString();
    };
    const id = git("rev-parse", `${ref}^{tree}`).trim();
    return new Tree(id, git("ls-tree", "-r", "-z", id));
  }

  has(path: string): boolean {
    return this.files.has(path) || this.folders.has(path);
  }

  isFolder(path: string): boolean {
    return this.folders.has(path);
  }

  paths(): Iterable<string> {
    return this.files.keys();
  }

  /** What `input` is here, in one word. */
  is(input: string): string {
    if (input === "*") return this.id;
    if (input.startsWith("~")) return this.twins(input.slice(1));
    if (!input.endsWith("/")) return this.files.get(input) ?? (this.folders.has(input) ? "folder" : "none");
    let hash = this.names.get(input);
    if (hash === undefined) {
      const names = this.folders.get(input === "/" ? "" : input.slice(0, -1));
      hash = names ? sha([...names].map(([name, kind]) => `${kind} ${name}`).sort()) : "none";
      this.names.set(input, hash);
    }
    return hash;
  }

  /** One hash for all of `inputs` here, in any order. */
  hash(inputs: Inputs): string {
    return sha(inputs.map((input) => `${input}\0${this.is(input)}`).sort());
  }

  /** The names beside `path` that differ from its only after the first dot: `x.tsx` for `x.ts`. */
  private twins(path: string): string {
    const at = path.lastIndexOf("/") + 1;
    const stem = `${path.slice(at).split(".")[0]!}.`;
    const key = `~${path.slice(0, at)}${stem}`;
    let names = this.names.get(key);
    if (names === undefined) {
      names = [...(this.folders.get(path.slice(0, Math.max(0, at - 1)))?.keys() ?? [])].filter((name) => name.startsWith(stem)).sort().join(" ");
      this.names.set(key, names);
    }
    return names;
  }
}

const sha = (parts: string[]): string => createHash("sha256").update(parts.join("\0\0")).digest("hex").slice(0, 40);

/** The lockfile and package.json that decide what is in the node_modules `path` is under, where the tree has them. */
function packages(tree: Tree, path: string): string[] | undefined {
  const at = `/${path}/`.indexOf("/node_modules/");
  for (let dir = path.slice(0, Math.max(0, at - 1)); ; dir = dir.includes("/") ? posix.dirname(dir) : "") {
    const lock = LOCKFILES.map((name) => posix.join(dir, name)).find((name) => tree.has(name));
    if (lock) return [lock, posix.join(dir, "package.json"), posix.join(dir, ".npmrc")];
    if (dir === "") return undefined;
  }
}

/**
 * The inputs behind `reads` in `tree`, or why the result can't be kept. `disk`: the checkout, where a file the tree doesn't
 * have and the test didn't make was left by something else. `suite`: the folder Bun started in. `scratch`: folders only the run itself fills.
 */
export function inputs(reads: Reads, tree: Tree, disk: string, suite: string, scratch: readonly string[] = []): { inputs: Inputs } | { why: string } {
  if (reads.unknown.size > 0) return { why: [...reads.unknown][0]! };
  if (reads.net.size > 0) return { why: `it reached outside this computer: ${[...reads.net].join(" ")}` };
  // Under its other name every file in it could be read, with nothing here to show for it.
  for (const path of reads.moved) if (tree.isFolder(path)) return { why: `a folder of the repository was moved: ${path}` };
  if (reads.git) return { inputs: ["*"] };
  const found = new Set(START.map((name) => posix.join(suite, name)));
  const above = new Set<string>();
  const skip = (path: string) => scratch.some((dir) => path === dir || path.startsWith(`${dir}/`));
  for (const path of reads.paths) {
    if (skip(path)) continue;
    if (/(?:^|\/)node_modules(?:\/|$)/.test(path)) {
      const from = packages(tree, path);
      if (!from) return { why: `packages with no lockfile: ${path}` };
      for (const file of from) found.add(file);
      continue;
    }
    if (!tree.has(path) && !reads.made.has(path) && existsSync(posix.join(disk, path))) return { why: `a file git doesn't have: ${path}` };
    found.add(path);
    if (!tree.has(path)) continue;
    // What finding this module by name would have met: one of the same name with another ending, and settings of any
    // folder above it.
    if (MODULE.test(path)) found.add(`~${path}`);
    // An index module may have been found by its folder's name, and a module of that name goes before it.
    if (/(?:^|\/)index\.[^/]+$/.test(path) && path.includes("/")) found.add(`~${posix.dirname(path)}`);
    for (let up = path; up !== ""; ) {
      up = up.includes("/") ? posix.dirname(up) : "";
      if (above.has(up)) break;
      above.add(up);
      for (const name of ABOVE) found.add(posix.join(up, name));
      // A package here may have been found by its folder's name.
      if (up !== "" && tree.has(posix.join(up, "package.json"))) found.add(`~${up}`);
    }
  }
  const names = [...reads.paths].some((path) => MODULE.test(path) && !path.endsWith(".json") && tree.has(path) && !tree.isFolder(path) && !/(?:^|\/)node_modules\//.test(path) && findsByName(posix.join(disk, path)));
  for (const dir of names ? [...reads.lists, ...reads.searched] : reads.lists) {
    if (skip(dir) || /(?:^|\/)node_modules(?:\/|$)/.test(dir)) continue;
    found.add(`${dir}/`);
  }
  return { inputs: [...found] };
}

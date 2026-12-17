import type { PrivateSnapshot } from "../../bench_git/index.ts";
import { oid, type ReadGit, requireBench } from "./bench_store.ts";
import { parse } from "./settings.ts";

const text = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
const diffArgs = ["--no-ext-diff", "--no-textconv", "--find-renames"];

async function difference(read: ReadGit, base: string, head: string) {
  const range = `${base}...${head}`;
  const diff = text(await read("diff", ...diffArgs, range));
  const patches = diff ? diff.split(/(?=^diff --git )/m) : [];
  const raw = text(await read("diff", ...diffArgs, "--raw", "--no-abbrev", "-z", range)).split("\0");
  const statuses: Record<string, string> = { A: "added", D: "removed", M: "modified", T: "changed", R: "renamed" };
  const files = [];
  let section = 0;
  for (let index = 0; index < raw.length - 1;) {
    const [, , , sha, code] = raw[index++]!.split(" ");
    const status = code && statuses[code[0]!];
    const previous = status === "renamed" ? raw[index++] : undefined;
    const filename = raw[index++];
    requireBench(status && filename && sha && oid(sha));
    let patch = "";
    for (let remaining = code === "T" ? 2 : 1; remaining; remaining--) {
      const part = patches[section++];
      requireBench(part && part.startsWith("diff --git "));
      const at = part.indexOf("\n@@ ");
      if (at >= 0) patch += part.slice(at + 1);
    }
    files.push({ status, filename, sha, ...(previous ? { previous_filename: previous } : {}),
      ...(patch ? { patch } : {}) });
  }
  requireBench(section === patches.length);
  return { files, diff };
}

async function tree(read: ReadGit, sha: string) {
  const entries = new Map<string, string>();
  for (const row of text(await read("ls-tree", "-rz", sha)).split("\0")) {
    if (!row) continue;
    const split = row.indexOf("\t");
    const path = row.slice(split + 1);
    const blob = row.slice(split - 40, split);
    requireBench(oid(blob) && !/^\.github\/workflows(?:\/|$)/i.test(path));
    if (path === ".fleetd/train.json" || path === ".fleetd/regenerate.json") requireBench(row.startsWith("100644 blob "));
    entries.set(path, blob);
  }
  return entries;
}

export type Objects = Awaited<ReturnType<typeof privateObjects>>;

export async function privateObjects(read: ReadGit, { identity, refs }: PrivateSnapshot) {
  const main = refs["refs/heads/main"]!;
  const head = refs[`refs/heads/${identity.branch}`];
  const commits = new Map<string, { sha: string; parents: { sha: string }[]; tree: { sha: string };
    commit: { committer: { date: string }; message: string } }>();
  const log = text(await read("log", "-z", "--format=%H%x00%T%x00%P%x00%ct%x00%B", ...new Set(Object.values(refs)))).split("\0");
  for (let index = 0; index < log.length - 1; index += 5) {
    const [sha, treeId, parent, seconds, message] = log.slice(index, index + 5);
    requireBench(sha && oid(sha) && treeId && oid(treeId) && message !== undefined &&
      (sha === identity.base ? parent === "" && treeId === identity.baseTree : parent && oid(parent)));
    commits.set(sha, { sha, tree: { sha: treeId }, parents: parent ? [{ sha: parent }] : [],
      commit: { message, committer: { date: new Date(Number(seconds) * 1000).toISOString() } } });
  }
  function history(tip: string) {
    const rows = [];
    for (let sha: string | undefined = tip; sha;) {
      const commit = commits.get(sha);
      requireBench(commit);
      rows.push(commit);
      sha = commit.parents[0]?.sha;
    }
    return rows;
  }
  const bases = history(main);
  const trees = new Map<string, Map<string, string>>();
  const changes = new Map<string, Awaited<ReturnType<typeof difference>>>();
  for (const commit of bases) {
    trees.set(commit.sha, await tree(read, commit.sha));
    if (commit.parents.length) changes.set(commit.sha, await difference(read, commit.parents[0]!.sha, commit.sha));
  }
  const settings = new Map<string, string>();
  for (const sha of new Set([main, ...(head ? [head] : [])])) {
    const files = trees.get(sha) ?? await tree(read, sha);
    requireBench(!files.has(".fleetd/regenerate.json"));
    const config = files.get(".fleetd/train.json");
    if (config) {
      const contents = text(await read("cat-file", "blob", config));
      const checks = parse(contents);
      requireBench(!checks.fastChecks.length && !checks.afterMerge.length);
      settings.set(sha, contents);
    }
  }
  const compare = head ? await difference(read, main, head) : undefined;
  return { commits, history, trees, settings, changes, compare, main, head };
}

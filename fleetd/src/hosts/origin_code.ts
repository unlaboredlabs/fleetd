import { GhError, isSha } from "../hub/train/github.ts";
import type { ChangedFile, HostChecks, HostCode } from "../hub/train/host_api.ts";
import { DEPTH, type Version } from "../hub/train/reverts.ts";
import { short } from "../hub/train/rules.ts";
import { type Api, count, date, ensure, list, missing, repoPath, type Row, row, segment, sha, string, text } from "./origin_api.ts";

export function change(f: Row) {
  const status = text(f.status);
  ensure(["added", "removed", "modified", "renamed", "copied"].includes(status));
  return { path: text(f.filename), status, previous: f.previousFilename ? text(f.previousFilename) : undefined };
}

const parents = (v: Row) => list(v.parents).map(p => sha(row(p).sha));
export function landed(v: Row) {
  const c = row(v.commit), committer = row(c.committer);
  return { sha: sha(v.sha), firstParent: parents(v)[0], title: string(c.message).split("\n")[0]!,
    atMs: Date.parse(date(committer.date)), bot: string(committer.name).endsWith("[bot]") };
}

export async function* commits(api: Api, repo: string, branch: string, path?: string) {
  const url = repoPath(repo) + "/commits?sha=" + segment(branch) + (path ? "&path=" + segment(path) : "");
  for await (const page of api.pages(url, "commits")) {
    for (const c of page) yield landed(c);
  }
}

export const refPath = (branch: string) => "heads/" + branch.split("/").map(segment).join("/");
export function refSha(data: Row, branch: string) {
  const target = row(data.object);
  ensure(data.ref === "refs/heads/" + branch && target.type === "commit");
  return sha(target.sha);
}

export async function branchSha(api: Api, repo: string, branch: string) {
  return refSha(await api.get(repoPath(repo) + "/git/ref/" + refPath(branch)), branch);
}

// Origin returns per-file patches with omissions for binary and large files. A review must never carry
// across a change on the strength of a partial diff. The train needs a git checkout for these reads.
async function fullDiff(): Promise<never> {
  throw GhError.failed("Origin has no full diff API. Read the diff and patch id from git.");
}

export function originCode(api: Api, checks: HostChecks["checkRuns"]): HostCode {
  const tip = (repo: string, branch: string) => branchSha(api, repo, branch);
  // Get Contents rejects files over 1 MiB. Walk only the directories we need, sharing each
  // listing within this read and avoiding the truncation limit on recursive tree walks.
  function blobs(repo: string) {
    const trees = new Map<string, Map<string, Row>>();
    return async (commit: string, path: string) => {
      let at = sha(commit);
      const parts = path.split("/");
      for (const [i, part] of parts.entries()) {
        let entries = trees.get(at);
        if (!entries) {
          const tree = await api.get(repoPath(repo) + "/git/trees/" + at);
          ensure(!tree.truncated, "Origin returned an incomplete tree");
          entries = new Map(list(tree.tree).map(row).map(e => [text(e.path), e]));
          trees.set(at, entries);
        }
        const entry = entries.get(part);
        if (!entry) return undefined;
        at = sha(entry.sha);
        if (i === parts.length - 1) return entry.type === "tree" ? undefined : at;
        if (entry.type !== "tree") return undefined;
      }
    };
  }
  async function contents(repo: string, path: string, ref: string) {
    try {
      const c = await api.get(repoPath(repo) + "/contents?path=" + encodeURIComponent(path) + "&ref=" + segment(ref));
      ensure(c.path === path && (c.type === "file" || c.type === "dir"));
      return c;
    } catch (e) {
      if (!missing(e)) throw e;
    }
  }
  async function file(repo: string, path: string, ref: string) {
    const c = await contents(repo, path, ref);
    if (!c) return undefined;
    ensure(c.type === "file" && c.encoding === "base64");
    const bytes = Buffer.from(string(c.content), "base64");
    ensure(bytes.toString("base64") === c.content && String(bytes.length) === c.size);
    return bytes.toString("utf8");
  }
  const comparison = (repo: string, from: string, head: string) => `${repoPath(repo)}/compare/${sha(from)}...${sha(head)}`;
  async function summary(repo: string, from: string, head: string) {
    const c = await api.get(comparison(repo, from, head));
    ensure(row(c.baseCommit).sha === from && row(c.headCommit).sha === head);
    const base = row(c.mergeBaseCommit);
    return { base: sha(base.sha), at: Date.parse(date(row(row(base.commit).committer).date)) / 1000, ahead: count(c.aheadBy) };
  }
  async function changes(repo: string, from: string, head: string) {
    return (await api.all(comparison(repo, from, head) + "/files?excludePatch=true", "files")).map(change);
  }
  // The comparison has a count but no commits. A linear walk ending at its merge base is exact.
  async function walk(repo: string, from: string, head: string) {
    const { base, ahead } = await summary(repo, from, head);
    const entries: [string, string][] = [];
    let next = head;
    while (next !== base) {
      if (entries.length >= ahead) return undefined;
      const c = await api.get(repoPath(repo) + "/git/commits/" + next);
      ensure(c.sha === next);
      entries.push([next, string(c.message).split("\n")[0]!]);
      const p = parents(c);
      if (p.length !== 1) return undefined;
      next = p[0]!;
    }
    return entries.length === ahead ? { base, entries: entries.reverse() } : undefined;
  }
  return {
    branchSha: tip,
    async branchTip(repo, branch) {
      try { return await tip(repo, branch); } catch (e) { if (!missing(e)) throw e; }
    },
    async matchingBranches(repo, prefix) {
      return (await api.all(repoPath(repo) + "/branches", "branches")).map(b => text(b.name)).filter(n => n.startsWith(prefix));
    },
    async defaultBranch(repo) { return (await api.meta(repo)).defaultBranch; },
    async baseState(repo, base) {
      const branch = base ?? await this.defaultBranch(repo);
      const head = await tip(repo, branch);
      const c = landed(await api.get(repoPath(repo) + "/commits/" + head));
      ensure(c.sha === head);
      return { branch, head: { sha: head, message: c.title, at: new Date(c.atMs).toISOString() }, statuses: [],
        checks: (await checks(repo, head, branch)).map(r => ({ name: r.name, status: r.status, conclusion: r.conclusion,
          startedAt: r.started_at, completedAt: r.completed_at, url: r.html_url })) };
    },
    async commit(repo, head) {
      const c = await api.get(repoPath(repo) + "/git/commits/" + sha(head));
      ensure(c.sha === head);
      return { tree: sha(row(c.tree).sha), parents: parents(c) };
    },
    async contains(repo, ancestor, head) { return (await summary(repo, ancestor, head)).base === ancestor; },
    async recentCommits(repo, branch, n) {
      const result: string[] = [];
      for await (const c of commits(api, repo, branch)) {
        result.push(c.sha);
        if (result.length >= n) break;
      }
      return result;
    },
    async commitsSince(repo, from, head) {
      const range = await walk(repo, from, head);
      ensure(range, "Origin cannot list this commit range completely");
      return { total: range.entries.length, commits: range.entries.map(([id, title]) => [short(id), title]) };
    },
    async range(repo, from, head) {
      const range = await walk(repo, from, head);
      return range && { base: range.base, commits: range.entries.map(([id]) => id) };
    },
    diff: fullDiff, patchId: fullDiff, patchIdFrom: fullDiff, commitPatchId: fullDiff,
    async compare(repo, base, head) {
      const from = isSha(base) ? base : await tip(repo, base);
      const { at } = await summary(repo, from, head);
      const files: ChangedFile[] = await changes(repo, from, head);
      const blob = blobs(repo);
      for (const f of files) {
        if (f.status !== "removed") f.blob = sha(await blob(head, f.path));
      }
      return { base: from, mergeBaseAt: at, files };
    },
    async commitFiles(repo, head) {
      return (await api.all(repoPath(repo) + "/commits/" + sha(head) + "/files?excludePatch=true", "files")).map(change);
    },
    async history(repo, at, paths) {
      const result: Version[][] = [];
      const blob = blobs(repo);
      for (const path of paths) {
        const versions: Version[] = [];
        for await (const c of commits(api, repo, sha(at), path)) {
          versions.push({ commit: c.sha, at: c.atMs / 1000, subject: c.title, blob: await blob(c.sha, path) });
          if (versions.length > DEPTH) break;
        }
        result.push(versions);
      }
      return result;
    },
    async headPush() { return undefined; }, // Only push events carry this.
    async pushedFiles(repo, base, head, before) {
      const from = before ?? (isSha(base) ? base : await tip(repo, base));
      const range = await walk(repo, from, head);
      if (!range || (before && range.base !== before)) return undefined;
      const files = await changes(repo, range.base, head);
      return files.flatMap(f => f.previous ? [f.previous, f.path] : [f.path]);
    },
    file,
    async reviewFile(repo, path, head) {
      const value = await file(repo, path, sha(head));
      if (value !== undefined) return value;
      try { await this.commit(repo, head); } catch (e) { if (missing(e)) return null; throw e; }
      return undefined;
    },
    async fileNames(repo, dir, branch) {
      const c = await contents(repo, dir.replace(/\/+$/, ""), branch);
      if (!c) return [];
      ensure(c.type === "dir");
      return list(c.entries).map(row).filter(e => e.type === "file").map(e => text(e.name));
    },
    async workflowFiles(repo, branch) {
      const body = await file(repo, "origin.ci.ts", branch);
      return body === undefined ? [] : [["origin.ci.ts", body]];
    },
  };
}

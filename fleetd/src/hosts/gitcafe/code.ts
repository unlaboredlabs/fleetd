import { GhError } from "../../hub/train/github.ts";
import type { ChangedFile, HostChecks, HostCode, HostPulls } from "../../hub/train/host_api.ts";
import type { GhFile } from "../../hub/prs/shapes.ts";
import { DEPTH, type Version } from "../../hub/train/reverts.ts";
import { type Api, type Row, bool, ensure, list, missing, name, number, oid, one, pr, query, root, row, rows, string } from "./api.ts";
import { detail } from "./pulls.ts";

function commit(c: Row) {
  const parents = list(c.parents).map(oid);
  ensure(parents.length === c.parentCount);
  return {
    sha: oid(c.oid),
    tree: oid(c.tree),
    parents,
    at: number(c.time, 0),
    subject: string(c.summary),
    bot: string(row(c.author).name).endsWith("[bot]"),
  };
}
function revision(ref: string): Record<string, string> {
  if (/^[0-9a-f]{40}$/.test(ref)) return { oid: ref };
  return { ref: ref === "HEAD" || ref.startsWith("refs/") ? ref : "refs/heads/" + name(ref) };
}
export async function resolve(api: Api, repo: string, ref: string) {
  const params = revision(ref);
  const c = commit(await api.get(query(root(repo) + "/commit", params)));
  ensure(!params.oid || ref === c.sha);
  return c;
}

export async function* commits(api: Api, repo: string, sha: string) {
  let first = true;
  for await (const page of api.pages(query(root(repo) + "/commits", { oid: oid(sha), limit: "200" }))) {
    for (const raw of rows(page.items)) {
      const c = commit(raw);
      ensure(!first || c.sha === sha);
      first = false;
      yield c;
    }
  }
  ensure(!first);
}

// /compare has no ancestry information. Walk immutable commit pages; never infer
// reachability from the absence of a diff, commit dates, or a truncated page.
async function range(api: Api, repo: string, from: string, head: string) {
  const base = (await resolve(api, repo, from)).sha;
  type Commit = ReturnType<typeof commit>;
  const left = new Map<string, Commit>(),
    right = new Map<string, Commit>();
  for await (const c of commits(api, repo, head)) {
    right.set(c.sha, c);
    if (c.sha === base && [...right.values()].every((r) => r === c || (r.parents.length === 1 && right.has(r.parents[0]!)))) {
      right.delete(base);
      return { base, ancestor: c, changes: [...right.values()].reverse() };
    }
  }
  for await (const c of commits(api, repo, base)) left.set(c.sha, c);
  const common = new Set<string>();
  const older = new Set<string>();
  for (const c of right.values()) {
    ensure(c.parents.every((p) => right.has(p)));
    if (left.has(c.sha)) {
      common.add(c.sha);
      for (const p of c.parents) older.add(p);
    }
  }
  for (const c of left.values()) ensure(c.parents.every((p) => left.has(p)));
  const bases = [...common].filter((sha) => !older.has(sha));
  ensure(bases.length === 1, "no unique merge base");
  return { base, ancestor: left.get(bases[0]!)!, changes: [...right.values()].filter((c) => !common.has(c.sha)).reverse() };
}

function changed(f: Row) {
  const status = one(f.status, "added", "deleted", "modified", "renamed", "copied", "typeChanged", "conflicted");
  return { path: name(f.path), previous: f.oldPath == null ? undefined : name(f.oldPath), status: status === "deleted" ? "removed" : status };
}

function patch(f: Row) {
  if (f.binary || f.tooLarge || f.hunksOmitted || f.hunks === undefined) return undefined;
  return rows(f.hunks)
    .map((h) => {
      const lines = rows(h.lines);
      const old = number(h.oldLines, 0),
        added = number(h.newLines, 0);
      ensure(lines.filter((l) => l.origin !== "+").length === old && lines.filter((l) => l.origin !== "-").length === added);
      return (
        `@@ -${number(h.oldStart, 0)},${old} +${number(h.newStart, 0)},${added} @@\n` +
        lines.map((l) => one(l.origin, " ", "+", "-") + string(l.content).replace(/\n$/, "") + "\n").join("")
      );
    })
    .join("");
}

async function files(api: Api, path: string, pins: Row, check: (d: Row) => void, items: Row[]) {
  const all: Row[] = [];
  for (let i = 0; i < items.length; i += 64) {
    const paths = items.slice(i, i + 64).map((f) => name(f.path));
    const page = await api.request("POST", path, { ...pins, paths });
    check(page);
    const found = rows(page.items);
    ensure(found.length === paths.length);
    for (const path of paths) {
      const item = found.find((f) => f.path === path);
      ensure(item, "partial file diff");
      all.push(item);
    }
  }
  return all;
}

export async function pullFiles(api: Api, repo: string, n: number, head?: string, page?: number): Promise<GhFile[]> {
  const d = await detail(api, repo, n);
  ensure(head === undefined || d.pull.head.sha === head, "PR head changed");
  const check = (v: Row) => ensure(v.id === d.id && v.version === d.version && v.headOid === d.pull.head.sha && v.baseOid === d.pull.base.sha);
  const path = pr(repo, n);
  const items = await api.items(query(path + "/changes", { expectedVersion: String(d.version) }), check);
  const chosen = page === undefined ? items : items.slice(page * 100, page * 100 + 100);
  const diffs = await files(api, path + "/diff-files", { expectedVersion: d.version }, check, chosen);
  return diffs.map((f) => {
    const { path, previous, status } = changed(f);
    return {
      filename: path,
      previous_filename: previous,
      status,
      patch: patch(f),
      additions: f.additions === undefined ? 0 : number(f.additions, 0),
      deletions: f.deletions === undefined ? 0 : number(f.deletions, 0),
    };
  });
}

async function compare(api: Api, repo: string, base: string, head: string) {
  const path = root(repo) + "/compare";
  // GitCafe requires ref names even when both OIDs are pinned.
  const pins = { base: "HEAD", head: "HEAD", baseOid: oid(base), headOid: oid(head) };
  const check = (d: Row) => ensure(d.base === base && d.head === head, "comparison changed");
  return api.items(query(path, pins), check);
}

// The API only returns per-file hunks. Reconstructing a git diff from them
// would silently drop modes, binary changes and omitted hunks. The train
// reads the complete patch (and patch IDs) from its checkout instead.
async function needsGit(): Promise<never> {
  throw GhError.failed("GitCafe has no complete git diff. Read it from the checkout.");
}

async function blob(api: Api, repo: string, path: string, sha: string) {
  const b = await api.get(query(root(repo) + "/blob", { oid: oid(sha), path }));
  ensure(b.commit === sha && b.path === path);
  return b;
}

async function changedFiles(api: Api, repo: string, base: string, head: string) {
  const result: ChangedFile[] = [];
  for (const f of await compare(api, repo, base, head)) {
    const file = changed(f);
    const hash = file.status === "removed" ? undefined : oid((await blob(api, repo, file.path, head)).oid);
    result.push({ ...file, blob: hash });
  }
  return result;
}

export function codeApi(api: Api, checks: HostChecks): HostCode & Pick<HostPulls, "pullFiles" | "addedFiles"> {
  const refs = (repo: string, prefix: string) => api.items(query(root(repo) + "/refs", { kind: "branches", search: prefix }));
  return {
    async pullFiles(repo, n) {
      return (await pullFiles(api, repo, n)).map((f) => ({
        path: f.filename,
        previousPath: f.previous_filename ?? undefined,
        status: f.status,
        patch: f.patch ?? undefined,
      }));
    },
    async addedFiles(repo, n) {
      return (await pullFiles(api, repo, n)).filter((f) => f.status === "added").map((f) => f.filename);
    },
    async defaultBranch(repo) {
      return name((await api.get(root(repo) + "/")).defaultBranch);
    },
    async branchTip(repo, branch) {
      const ref = (await refs(repo, branch)).find((r) => name(r.name) === branch);
      return ref && oid(ref.oid);
    },
    async branchSha(repo, branch) {
      return oid(await this.branchTip(repo, branch));
    },
    async matchingBranches(repo, prefix) {
      return (await refs(repo, prefix)).map((r) => name(r.name)).filter((s) => s.startsWith(prefix));
    },
    async baseState(repo, base) {
      const branch = base ?? (await this.defaultBranch(repo));
      const c = await resolve(api, repo, await this.branchSha(repo, branch));
      const runs = await checks.checkRuns(repo, c.sha, branch);
      return {
        branch,
        head: { sha: c.sha, at: new Date(c.at * 1000).toISOString(), message: c.subject },
        checks: runs.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion, url: r.html_url })),
        statuses: [],
      };
    },
    async commit(repo, sha) {
      const { tree, parents } = await resolve(api, repo, oid(sha));
      return { tree, parents };
    },
    async recentCommits(repo, branch, n) {
      const result: string[] = [];
      for await (const c of commits(api, repo, (await resolve(api, repo, branch)).sha)) {
        result.push(c.sha);
        if (result.length >= n) break;
      }
      return result;
    },
    async contains(repo, ancestor, sha) {
      for await (const c of commits(api, repo, sha)) if (c.sha === ancestor) return true;
      return false;
    },
    async range(repo, from, sha) {
      const { ancestor, changes } = await range(api, repo, from, sha);
      return { base: ancestor.sha, commits: changes.map((c) => c.sha) };
    },
    async commitsSince(repo, from, sha) {
      const { changes } = await range(api, repo, from, sha);
      return { commits: changes.map((c) => [c.sha.slice(0, 12), c.subject]), total: changes.length };
    },
    diff: needsGit,
    patchId: needsGit,
    patchIdFrom: needsGit,
    commitPatchId: needsGit,
    async compare(repo, ref, sha) {
      const { base, ancestor } = await range(api, repo, ref, sha);
      return { base, mergeBaseAt: ancestor.at, files: await changedFiles(api, repo, ancestor.sha, sha) };
    },
    async commitFiles(repo, sha) {
      const parent = (await this.commit(repo, sha)).parents[0];
      return changedFiles(api, repo, oid(parent), sha);
    },
    async history(repo, at, paths) {
      const out: Version[][] = paths.map(() => []);
      let next: string | undefined = at;
      for await (const c of commits(api, repo, at)) {
        if (c.sha !== next) continue;
        next = c.parents[0];
        const changedPaths = next ? (await compare(api, repo, next, c.sha)).map(changed) : undefined;
        for (const [i, path] of paths.entries()) {
          if (changedPaths && !changedPaths.some((f) => f.path === path || f.previous === path)) continue;
          let hash;
          try {
            hash = oid((await blob(api, repo, path, c.sha)).oid);
          } catch (e) {
            if (!missing(e)) throw e;
          }
          if (hash || next) out[i]!.push({ commit: c.sha, subject: c.subject, at: c.at, blob: hash });
        }
        if (!next || out.every((v) => v.length > DEPTH)) break;
      }
      ensure(!next || out.every((v) => v.length > DEPTH), "incomplete path history");
      return out;
    },
    // Push attribution exists only in webhook deliveries.
    async headPush() {
      return undefined;
    },
    async pushedFiles(repo, base, sha, before) {
      const from = before ?? (await range(api, repo, base, sha)).ancestor.sha;
      const paths = new Set<string>();
      for (const f of await compare(api, repo, from, sha)) {
        const { path, previous } = changed(f);
        paths.add(path);
        if (previous) paths.add(previous);
      }
      return [...paths];
    },
    async file(repo, path, branch) {
      const sha = (await resolve(api, repo, branch)).sha;
      try {
        const b = await blob(api, repo, path, sha);
        ensure(!bool(b.binary));
        return string(b.content);
      } catch (e) {
        if (!missing(e)) throw e;
      }
    },
    async reviewFile(repo, path, sha) {
      try {
        return await this.file(repo, path, oid(sha));
      } catch (e) {
        if (missing(e)) return null;
        throw e;
      }
    },
    async fileNames(repo, dir, branch) {
      const sha = (await resolve(api, repo, branch)).sha;
      const items = await api.items(query(root(repo) + "/tree", { oid: sha, path: dir }), (p) => ensure(p.oid === sha));
      return items.filter((f) => one(f.kind, "blob", "tree", "symlink", "commit") === "blob").map((f) => name(f.name));
    },
    async workflowFiles(repo, branch) {
      const dir = ".github/workflows";
      const sha = (await resolve(api, repo, branch)).sha;
      const out: [string, string][] = [];
      let names;
      try {
        names = await this.fileNames(repo, dir, sha);
      } catch (e) {
        if (!missing(e)) throw e;
        // A 404 can hide an inaccessible repo. Only a readable parent
        // directory without workflows proves there are no workflow files.
        const items = await api.items(query(root(repo) + "/tree", { oid: sha }), (p) => ensure(p.oid === sha));
        if (items.some((f) => name(f.name) === ".github")) {
          const github = await api.items(query(root(repo) + "/tree", { oid: sha, path: ".github" }), (p) => ensure(p.oid === sha));
          ensure(!github.some((f) => name(f.name) === "workflows"), "workflow directory is unreadable");
        }
        return [];
      }
      for (const f of names.filter((n) => /\.ya?ml$/.test(n))) {
        const path = dir + "/" + f;
        out.push([path, string(await this.file(repo, path, sha))]);
      }
      return out;
    },
  };
}
